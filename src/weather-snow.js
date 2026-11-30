// ===================== 天气「暴雪」=====================
// 四件事：
//   ① 天上飘落大量雪花
//   ② 地上 0.2 米积雪，可踩踏、会自己长回来
//   ③ 障碍物顶面的积雪
//   ④ 给"在积雪上放技能冲刺减半"提供判定
//
// ⚠️ 能见度**和暴雨一样** —— 也就是**不改雾**。暴雨本来就没动雾（只微调了环境光），
//    所以暴雪也不动，两者能见度天然一致。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { heightAt } from './terrain.js';
import { getObstacleSnapshot, OBSTACLE_SIZE } from './obstacles.js';

const S = () => CONFIG.weather.snow;

/**
 * 由整数生成 [0,1) 的**确定性**伪随机。
 * 破碎飞散用它 —— **不能用 Math.random()**：每个顶点的偏移量必须逐帧稳定，
 * 否则每帧重新摇一次，雪看起来就是一团乱抖的噪点，而不是在往外撒。
 */
function hash01(n) {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

// ---------- 雪花 ----------
let flakePoints = null;
let flakePos = null;        // Float32Array，每片 4 个值：x, y, z, 相位
let flakeCount = 0;
let elapsed = 0;

// ---------- 雪地高度场 ----------
let field = null;           // 见 buildField
let dirty = false;

// ---------- 屋顶积雪 ----------
// [改] 屋顶雪不再是 InstancedMesh 的方块阵列 —— 方块之间**不共享顶点**，
//   相邻两块只能各降各的高度，边界必然是硬折角（分块再细也只是把棱角变密，
//   不可能变没）。现在每个障碍物顶面是**一整片共享顶点的网格**，
//   所有几何体与高度场都挂在 roofState.slabs 里。详见 buildRoofSnow 顶部注释。
let mapRoofSnow = null;     // InstancedMesh：导入模型的建筑屋顶（静态，建一次就行）
let mapRoofMesh = null;
// ⚠️ 这一行必须存在！buildRoofSnow 里是直接 `roofState = {...}` 赋值的，
//    而 ES module 是严格模式 —— 对**未声明**的变量赋值会抛
//    `ReferenceError: roofState is not defined`（不是静默创建全局）。
//    后果：initSnow 的 try/catch 吞掉第一次 → ready=true 但只建了一半；
//    紧接着 activate('snow') 里的 clearSnow() 又读到 roofState → **这次在 try/catch 外**
//    → 异常冒到「开始」按钮回调 → 回调在关掉开始界面之前中断
//    → 现象就是"点了开始没反应，还停在开始界面"。已修。
let roofState = null;       // { KX, KZ, nvx, nvz, verts, obsCount, slabs[], W, L, H, thickness }

let ready = false;

/** 生成一张圆形雪花贴图（Points 默认是方块，很难看） */
function makeFlakeTexture() {
  const SZ = 32;
  const cv = document.createElement('canvas');
  cv.width = SZ;
  cv.height = SZ;
  const g = cv.getContext('2d');
  const gr = g.createRadialGradient(SZ / 2, SZ / 2, 0, SZ / 2, SZ / 2, SZ / 2);
  gr.addColorStop(0.0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.55, 'rgba(255,255,255,0.85)');
  gr.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, SZ, SZ);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 建雪花 */
function buildFlakes(scene) {
  const c = S();
  flakeCount = c.flakeCount;
  const half = c.areaXZ / 2;

  const data = new Float32Array(flakeCount * 4);
  for (let i = 0; i < flakeCount; i++) {
    data[i * 4 + 0] = (Math.random() * 2 - 1) * half;
    data[i * 4 + 1] = Math.random() * c.areaY;
    data[i * 4 + 2] = (Math.random() * 2 - 1) * half;
    data[i * 4 + 3] = Math.random() * Math.PI * 2;    // 飘摆相位
  }
  flakePos = data;

  const geo = new THREE.BufferGeometry();
  const arr = new Float32Array(flakeCount * 3);
  const attr = new THREE.BufferAttribute(arr, 3);
  attr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', attr);

  const mat = new THREE.PointsMaterial({
    color: c.color,
    size: c.size,
    sizeAttenuation: true,      // 近大远小
    map: makeFlakeTexture(),
    transparent: true,
    opacity: c.opacity,
    depthWrite: false,
    fog: true
  });

  flakePoints = new THREE.Points(geo, mat);
  flakePoints.frustumCulled = false;   // 顶点每帧都动，关掉剔除
  flakePoints.renderOrder = 2;
  flakePoints.userData.posAttr = attr;
  scene.add(flakePoints);
}

/**
 * 建雪地高度场。
 *
 * 【为什么用网格而不是一整块平板】需求要"踩掉一段、之后自己长回来"，
 *   还要"高度略有起伏" —— 这本质上是一个**高度场**，用一块带顶点网格的平面正好。
 *
 * 每个顶点存三个量：
 *   base[i]    该点的原始厚度（含起伏，0 ~ maxThickness）
 *   trample[i] 踩踏系数 1=踩平了、0=完好
 *   since[i]   距上次被踩过了多久（秒），-1 表示没在被踩状态
 *
 * 实际高度 = 地形高度 + 极小偏移(防 z-fighting) + base × (1 - trample)
 */
function buildField(scene) {
  const c = S();
  const size = CONFIG.scene.mapSize;
  const step = c.gridStep;
  const n = Math.round(size / step);          // 格子数
  const nv = n + 1;                            // 每边顶点数
  const origin = -size / 2;
  const count = nv * nv;

  const base = new Float32Array(count);
  const trample = new Float32Array(count);
  // [新] peak：这一格被踩到过的**最深**程度。恢复时按 peak 成比例长回来，
  //   这样"只被边缘蹭到"的格恢复得快、被踩实的格恢复得慢，痕迹更自然。
  const peak = new Float32Array(count);
  const since = new Float32Array(count).fill(-1);

  // 起伏：两个不同频率的正弦叠加 —— 比随机噪声更像"风吹出来的雪面"，
  // 而且完全确定（同一局每次都一样），方便复现问题。
  const amp = c.undulateAmp;
  const k = c.undulateScale;
  const maxH = c.maxThickness;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nv; i++) {
      const x = origin + i * step;
      const z = origin + j * step;
      const w = 0.5 + 0.5 * Math.sin(x * k * Math.PI * 2) * Math.cos(z * k * Math.PI * 2 * 0.83);
      const h = Math.min(maxH, maxH - amp + w * amp * 2);   // 落在 [maxH-amp, maxH+amp] 再夹到 maxH
      base[j * nv + i] = Math.max(0, h);
    }
  }

  const geo = new THREE.PlaneGeometry(size, size, n, n);
  geo.rotateX(-Math.PI / 2);                   // 平躺。转完顶点顺序是 (x, 0, z)，z 从 -size/2 开始

  const pos = geo.attributes.position;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nv; i++) {
      const idx = j * nv + i;
      const x = origin + i * step;
      const z = origin + j * step;
      pos.setY(idx, heightAt(x, z) + 0.004 + base[idx]);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    color: c.color,
    transparent: c.opacity < 1,
    opacity: c.opacity,
    side: THREE.DoubleSide,     // 从下面看也别露空
    depthWrite: true
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'weather-snowfield';
  mesh.renderOrder = 1;
  // [新] 让雪地**接收**阴影 —— 否则角色/敌人/障碍物的影子只会落在被雪盖住的原始地面上，
  //   看上去就是"影子不在雪上"（雪面这个 mesh 默认 receiveShadow = false）。
  //   ⚠️ 只 receive 不 cast：雪地自己投影没意义，白费一遍阴影绘制。
  mesh.receiveShadow = true;
  scene.add(mesh);

  field = { n, nv, step, origin, base, trample, peak, since, geo, pos, mesh, dirtyCells: new Set() };
}

/**
 * 建屋顶积雪。
 *
 * 【为什么不用 InstancedMesh 方块了】原来是把每个障碍物顶面切成一堆独立的小 Box。
 *   Box 之间**不共享顶点**，相邻两块只能"各降各的高度" → 边界上必然出现硬折面，
 *   分块再细也只是把棱角变密、变碎，不可能变没（用户反馈：踩下去有棱角）。
 *
 *   现在改成：**每个障碍物一整片 PlaneGeometry 网格**，顶点共享、高度场连续，
 *   踩出来就是一个光滑的碗形，任何位置都没有折面。
 *   代价是 18 个障碍物 = 18 次 draw call —— 完全可以忽略（原来省这一次是省的错地方）。
 */
function buildRoofSnow(scene) {
  const c = S();
  // ⚠️ OBSTACLE_SIZE 是**对象** {W, H, L}，不是数组！
  //    这里原来写成 `const [W, H, L] = OBSTACLE_SIZE` → 三个全是 undefined
  //    → BoxGeometry(NaN, NaN, NaN) → initSnow 抛异常 → 暴雪那局根本进不去 ✗
  const W = OBSTACLE_SIZE.W;
  const H = OBSTACLE_SIZE.H;
  const L = OBSTACLE_SIZE.L;

  // 由**目标格边长**反算两个方向的格数（障碍物是 3.6×1.8 的长方形，
  // 固定格数会让两个方向疏密差一倍）。见 config.js 的 roofTileSize 注释。
  const tileSize = c.roofTileSize || 0.15;
  const KX = Math.max(2, Math.round(W / tileSize));
  const KZ = Math.max(2, Math.round(L / tileSize));
  const nvx = KX + 1;              // 每边**顶点**数比格数多 1
  const nvz = KZ + 1;
  const verts = nvx * nvz;         // 每片网格的顶点数（24×12 格 → 25×13 = 325 个顶点）

  const snap = getObstacleSnapshot();
  // [新] 预留空槽：技能障碍物（增益 10）是**运行时**才生成的，
  //   如果只按当前数量建网格，后加的障碍物就永远没有积雪。
  //   多建 EXTRA_ROOF_SLOTS 个空槽，运行时按索引复用（空槽 mesh 隐藏）。
  const EXTRA_ROOF_SLOTS = 16;
  const obsCount = Math.max(1, snap.length) + EXTRA_ROOF_SLOTS;
  const thickness = c.roofThickness;

  // 边缘收口系数（所有障碍物共用一份 —— 尺寸都一样）
  //   0 = 在网格边缘（雪厚归 0，正好贴到障碍物顶面）
  //   1 = 内部（满厚）
  //   用 smoothstep，所以边缘是一段**圆角收口**而不是折角。
  //   ⚠️ 没有这一步的话，雪层就是一片**悬在顶面上方 0.15 米的纸** ——
  //      它只有一个顶面、四周是敞开的边界，侧看能看到雪下面是空的（用户反馈："中空"）。
  const rimW = c.roofRimWidth || 0;
  const rim = new Float32Array(verts);
  for (let j = 0; j < nvz; j++) {
    for (let ii = 0; ii < nvx; ii++) {
      // 到"四条边里最近那条"的距离
      const ex = Math.min(ii, KX - ii) * (W / KX);
      const ez = Math.min(j, KZ - j) * (L / KZ);
      const e = Math.min(ex, ez);
      const t = rimW > 0 ? Math.min(1, e / rimW) : 1;
      rim[j * nvx + ii] = t * t * (3 - 2 * t);      // smoothstep
    }
  }

  // 材质共享（颜色/光照一致）；几何体必须各自独立 —— 每片要独立变形
  const mat = new THREE.MeshLambertMaterial({ color: c.roofColor, side: THREE.DoubleSide });

  const slabs = [];
  for (let i = 0; i < obsCount; i++) {
    const geo = new THREE.PlaneGeometry(W, L, KX, KZ);
    // 平躺。旋转后顶点 (i,j) 落在局部 (x, 0, z)，x 从 -W/2 起、z 从 -L/2 起
    // （和地面雪 buildField 里同一个约定）
    geo.rotateX(-Math.PI / 2);

    const pos = geo.attributes.position;
    // 基准 XZ：踩踏判定和"破碎飞散后复位"都要用它
    const baseX = new Float32Array(verts);
    const baseZ = new Float32Array(verts);
    // 破碎飞散的随机系数：**预生成**。不能每帧 Math.random()，
    // 否则每个顶点的偏移量逐帧乱跳，看起来是抖动的噪点而不是飞散。
    const jit = new Float32Array(verts);
    for (let j = 0; j < nvz; j++) {
      for (let ii = 0; ii < nvx; ii++) {
        const idx = j * nvx + ii;
        baseX[idx] = -W / 2 + (ii * W) / KX;
        baseZ[idx] = -L / 2 + (j * L) / KZ;
        jit[idx] = 0.55 + hash01(ii * 37 + j * 91) * 0.9;
      }
    }
    // 初始高度 = 满厚 × 边缘收口系数（边缘为 0，正好落到顶面上）
    for (let idx = 0; idx < verts; idx++) pos.setY(idx, thickness * rim[idx]);
    pos.needsUpdate = true;
    geo.computeVertexNormals();     // 有法线才看得出凹凸（都朝上的话坑是看不见的）

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'weather-roofsnow';
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;     // 顶点每帧都动，包围盒不准，关掉剔除
    mesh.receiveShadow = true;      // [新] 同上：积雪面要能接收影子
    scene.add(mesh);

    // 每个顶点一份状态，含义和地面雪一致：
    //   trample 逻辑踩踏深度（1=踩平） / peak 踩到过的最深值 / since 恢复计时
    //   disp    **显示**深度（朝 trample 缓动，做出"压下去"的过程）
    slabs.push({
      mesh, geo, pos, baseX, baseZ, jit,
      trample: new Float32Array(verts),
      peak: new Float32Array(verts),
      since: new Float32Array(verts).fill(-1),
      disp: new Float32Array(verts),
      breakT: 0,                    // 这一片雪的破碎飞散进度（0 = 没碎）
      // [新] "堆积"进度：0 = 还没长出来（贴着顶面），1 = 满厚。
      //   刚建出来时是 0 —— 所以本局开场能看到顶上的雪**堆起来**，
      //   而不是"啪"一下整片满厚出现。见 updateRoofSnow 里的 roofGrowSec。
      growT: 0,
      wasDead: false
    });
  }

  roofState = { KX, KZ, nvx, nvz, verts, obsCount, slabs, W, L, H, thickness, rim };

  updateRoofSnow(0, null);
}

/**
 * 每帧更新障碍物顶面的雪。
 * @param dt     帧时长（下沉缓动 / 恢复 / 破碎动画都用它）
 * @param movers 会踩雪的 [{position}]（玩家 + 敌人）
 */
function updateRoofSnow(dt, movers, frozen = false) {
  if (!roofState) return;
  const c = S();
  const { KX, KZ, nvx, nvz, verts, obsCount, slabs, W, L, H, thickness, rim } = roofState;
  const stepX = W / KX;
  const stepZ = L / KZ;
  const fr = c.roofFootRadius || 0.4;
  const fr2 = fr * fr;
  const snap = getObstacleSnapshot();

  // 下沉缓动：每帧朝目标值移动固定步长，roofSinkSec 秒内**精确到位**且不过冲。
  //   用线性步长，而不是"乘一个衰减系数"—— 后者是指数趋近，永远差最后一点、有拖尾。
  const sinkSec = c.roofSinkSec || 0;
  const sinkStep = sinkSec > 0 ? dt / sinkSec : 1;

  // 恢复参数（屋顶走**连续**长回，不分档 —— 理由见下面）
  const wait = c.trampleWaitSec;
  // 时停期间：只踩陷、不回升。这里不能写 0 —— 后面有 (ns - wait) / rise，
  // 除 0 会得到 Infinity，进而让 t >= 1 立刻成立、坑瞬间被"长回去"。
  // 用一个足够大的数，等效于"这一秒内几乎不动"。
  const rise = frozen ? 1e6 : c.trampleRiseSec;

  const breakSec = c.roofBreakSec || 0.75;
  const spread = c.roofBreakSpread || 1.1;
  const drop = c.roofBreakDrop || 1.8;
  const growSec = c.roofGrowSec || 0;      // 堆积到满厚用几秒（0 = 瞬时满厚）

  for (let i = 0; i < obsCount; i++) {
    const o = snap[i];
    const slab = slabs[i];
    if (!slab) continue;

    // 空槽（没有障碍物）→ 隐藏，别在原点留一片雪
    if (!o) {
      if (slab.mesh.visible) slab.mesh.visible = false;
      continue;
    }
    if (!slab.mesh.visible) slab.mesh.visible = true;

    // 技能障碍物只有地图障碍物一半大 → 雪块按比例缩
    // ⚠️ 几何体在创建时已经 `geo.rotateX(-π/2)` **烘焙**过（不是 mesh.rotation），
    //   所以顶点已经躺在世界 XZ 平面上。缩放时：
    //     scale.x → 世界 X      scale.y → 垂直方向（雪厚，绝不能动）   scale.z → 世界 Z
    //   之前写成 (sw, sl, 1) 是把长度乘到了雪厚上、Z 方向反而没缩 ⇒ 雪块和障碍物对不上。
    const scaleW = o.halfW != null ? (o.halfW * 2) / W : 1;
    const scaleL = o.halfL != null ? (o.halfL * 2) / L : 1;
    if (slab._sw !== scaleW || slab._sl !== scaleL) {
      slab._sw = scaleW; slab._sl = scaleL;
      slab.mesh.scale.set(scaleW, 1, scaleL);
    }

    const ox = o.x;
    const oy = o.baseY;
    const oz = o.z;
    // 网格挂在障碍物顶面上。顶点 y 存的是"**相对顶面**的雪厚"，
    // 所以 position 一改就整体跟着走（地形每局会重新生成，baseY 每局都变）。
    // +6mm 是必要的：边缘顶点的高度为 0（正好落在顶面上），
    // 不留一点余量会和障碍物顶面 z-fighting（闪烁）。
    // ⚠️ 用**这个障碍物自己的高度**，不是全局 H ——
    //   技能障碍物只有地图障碍物的一半高（0.5 米），用 H(1.0) 会把雪浮在半空。
    slab.mesh.position.set(ox, oy + (o.h ?? H) + 0.006, oz);

    const alive = !!(o && o.alive);

    // ================= 障碍物被撞碎：整片雪飞散 + 下落 + 变薄消失 =================
    if (!alive) {
      if (!slab.wasDead) { slab.wasDead = true; slab.breakT = 0.0001; }
      if (slab.breakT <= 0) { slab.mesh.visible = false; continue; }

      slab.breakT = Math.min(1, slab.breakT + dt / breakSec);
      const t = slab.breakT;
      for (let j = 0; j < nvz; j++) {
        for (let ii = 0; ii < nvx; ii++) {
          const idx = j * nvx + ii;
          const bx = slab.baseX[idx];
          const bz = slab.baseZ[idx];
          const len = Math.sqrt(bx * bx + bz * bz) || 1;
          // 每个顶点沿"自己相对中心的方向"往外推，推多远再乘自己的随机系数 ——
          // 所以看起来是雪粉撒开，而不是整片雪像饼一样平移摊开
          const k = spread * t * slab.jit[idx];
          slab.pos.setX(idx, bx + (bx / len) * k);
          slab.pos.setZ(idx, bz + (bz / len) * k);
          // 厚度归零 = 自然消失。**不用透明材质**（那会让雪面混进透明队列，
          // 和雨丝/雪花的排序打架，还会破坏 depthWrite 的遮挡关系）
          slab.pos.setY(idx, thickness * rim[idx] * (1 - t) - drop * t * t);
        }
      }
      slab.pos.needsUpdate = true;
      slab.geo.computeVertexNormals();
      if (slab.breakT >= 1) slab.mesh.visible = false;
      continue;
    }

    // ---- 重生：障碍物 4 秒后又立起来了，雪要重新出现 ----
    let respawned = false;
    if (slab.wasDead) {
      slab.wasDead = false;
      slab.breakT = 0;
      slab.mesh.visible = true;
      // [新] 从 0 厚重新"堆积"起来（roofGrowSec 秒内长到满厚），不是瞬间满厚。
      slab.growT = 0;
      for (let j = 0; j < nvz; j++) {
        for (let ii = 0; ii < nvx; ii++) {
          const idx = j * nvx + ii;
          slab.pos.setX(idx, slab.baseX[idx]);
          slab.pos.setZ(idx, slab.baseZ[idx]);
        }
      }
      // ⚠️ 这一行不能省：上面把 X/Z 改回了基准位置，如果这一帧没别的东西让
      //    `changed` 变 true，pos.needsUpdate 就不会置位 → 改好的 X/Z **传不上显卡**，
      //    重生出来的还是上一步"炸开"的那团雪（而且 Y 也停在 -drop 的位置，直接看不见）。
      respawned = true;
    }

    let changed = respawned;

    // ================= 堆积：整层雪从 0 平滑长到满厚 =================
    //   触发点见 slab.growT 的说明（障碍物重生 / 每局 clearSnow 复位）。
    //   曲线用 smoothstep（t²(3-2t)）：起步和到位都平缓、中段最快 ——
    //   读起来是"雪一点点堆上去、快满时自然收住"，而不是匀速长高到某一刻硬停。
    let grow = 1;
    if (slab.growT < 1) {
      slab.growT = growSec > 0 ? Math.min(1, slab.growT + dt / growSec) : 1;
      const g = slab.growT;
      grow = g * g * (3 - 2 * g);
      changed = true;      // 进度在变 → 每帧都要把新的高度传上去
    }

    // ================= 踩踏 =================
    // ⚠️ 必须加**高度判断**！只比 XZ 距离的话，从障碍物旁边走过去
    //    也会把它顶上的雪踩掉 ✗✗（人在地下、雪在天上，隔着一整个箱子）
    // ⚠️ 用各自的高度；技能障碍物只有半高
    const topY = oy + (o.h ?? H);
    if (movers) {
      for (let mi = 0; mi < movers.length; mi++) {
        const mv = movers[mi];
        if (!mv || !mv.position) continue;
        if (Math.abs(mv.position.y - topY) > c.roofFootY) continue;   // 不在这层，跳过
        // ⚠️ mesh 被 scale 过（技能障碍物 0.5），而 baseX/baseZ 是**未缩放的局部坐标**，
        //   所以要把世界偏移除回去，否则踩踏位置会偏到雪块外面。
        const lx = (mv.position.x - ox) / (slab._sw || 1);
        const lz = (mv.position.z - oz) / (slab._sl || 1);

        // 只扫半径覆盖到的顶点行列（全扫也就 325 个，但没必要）
        let i0 = Math.floor((lx - fr + W / 2) / stepX);
        let i1 = Math.ceil((lx + fr + W / 2) / stepX);
        let j0 = Math.floor((lz - fr + L / 2) / stepZ);
        let j1 = Math.ceil((lz + fr + L / 2) / stepZ);
        // 整个踩踏圆都在网格外 → 这个角色碰不到这片雪，直接跳过。
        //   ⚠️ 这行不能省：不判的话下面的裁剪会把范围**拉成整片网格**（[0,KX]×[0,KZ]），
        //      每个顶点都被白算一遍再被距离过滤掉。虽然结果不会错，但纯属浪费。
        if (i1 < 0 || i0 > KX || j1 < 0 || j0 > KZ) continue;
        if (i0 < 0) i0 = 0;
        if (j0 < 0) j0 = 0;
        if (i1 > KX) i1 = KX;
        if (j1 > KZ) j1 = KZ;

        for (let j = j0; j <= j1; j++) {
          for (let ii = i0; ii <= i1; ii++) {
            const idx = j * nvx + ii;
            const dx = slab.baseX[idx] - lx;
            const dz = slab.baseZ[idx] - lz;
            const d2 = dx * dx + dz * dz;
            if (d2 > fr2) continue;
            // 按距离渐变（smoothstep）：中心踩实、边缘平滑收口。
            // ⚠️ 关键在于这些顶点是**共享**的 —— 一个顶点被相邻 4 个面片共用，
            //    所以这个平滑直接变成几何上的连续曲面，不会像方块那样
            //    "每块一个值、块边界一道硬折"。这就是"没有棱角"的根本原因。
            const d = Math.sqrt(d2);
            const tt = Math.min(1, d / fr);
            const w = 1 - tt * tt * (3 - 2 * tt);
            if (w <= 0.001) continue;
            if (w > slab.trample[idx]) { slab.trample[idx] = w; changed = true; }
            if (slab.trample[idx] > slab.peak[idx]) slab.peak[idx] = slab.trample[idx];
            slab.since[idx] = 0;
          }
        }
      }
    }

    // ================= 恢复 + 缓动 + 写高度 =================
    for (let idx = 0; idx < verts; idx++) {
      // ---- 恢复：屋顶走**连续线性**长回，不分档 ----
      //   地面积雪是"等 2 秒 → 2 秒分 5 档"（用户明确要求），那没问题：
      //   地面是 10 万个顶点的连续曲面，每一档只挪一点点，跳变被分摊开。
      //   屋顶的每一块是**独立的一个 Box**，同一次跳档会让成片方块齐刷刷
      //   抬升一截 —— 看起来一跳一跳 ✗（用户反馈：过渡不自然）
      //   所以这里按比例连续长回。
      const s = slab.since[idx];
      if (s >= 0) {
        const ns = s + dt;
        slab.since[idx] = ns;
        if (ns >= wait) {
          const rt = (ns - wait) / rise;
          if (rt >= 1) {
            if (slab.trample[idx] !== 0) { slab.trample[idx] = 0; changed = true; }
            slab.peak[idx] = 0;
            slab.since[idx] = -1;
          } else {
            // 套 min 兜住 —— 恢复过程**只能往上长，不能反向把雪踩深**。
            //   反例（原代码就有）：踩过一块 peak=1.0，恢复到 0.75 时角色又擦边
            //   踩回来（只踩 0.3，比 0.75 浅 → 深度不变）→ 计时重置 → 2 秒后
            //   peak*(1-0) = 1.0，比当前的 0.75 **深** → 雪面会毫无征兆地又凹下去 ✗
            const nt = Math.min(slab.trample[idx], slab.peak[idx] * (1 - rt));
            if (nt !== slab.trample[idx]) { slab.trample[idx] = nt; changed = true; }
          }
        }
      }

      // ---- 显示值：朝逻辑值缓动，做出"压下去 / 抬回来"的过程 ----
      //   逻辑值（trample）保持**即时**更新 —— 踩踏判定和恢复计时都按它走，不被拖慢；
      //   真正拿去画高度的是 disp。于是"脚一沾到就凭空少一块"变成 0.12 秒内
      //   被压实下去，凹陷出现得有重量感；抬回来也是渐进抬，不会突然弹起。
      //   ⚠️ disp **只影响画出来的高度**，不影响踩踏深度、也不影响恢复节奏。
      const target = slab.trample[idx];
      let dv = slab.disp[idx];
      const diff = target - dv;
      if (diff > sinkStep) dv += sinkStep;
      else if (diff < -sinkStep) dv -= sinkStep;
      else dv = target;                   // 差得比一步还小 → 直接到位，不过冲、不抖
      if (dv !== slab.disp[idx]) { slab.disp[idx] = dv; changed = true; }

      // 雪厚 = 满厚 × 边缘收口系数 ×(1-踩踏显示值) × **堆积进度**。
      //   边缘系数保证四周平滑落到障碍物顶面（收口），踩平就是 0 厚（和顶面重合，看不见）；
      //   堆积进度让"雪从无到有"这段是平滑长出来的（见上面的 grow）。
      //   ⚠️ rim 也照乘 → 堆积途中雪层四周依然贴着顶面收口，不会露出"悬空的一张纸"。
      const h = thickness * rim[idx] * (1 - dv) * grow;
      slab.pos.setY(idx, h > 0 ? h : 0);
    }

    // 只有真的变了才重传顶点 + 重算法线（都朝上的话坑是看不出来的，
    // 所以法线必须跟着高度走；没事的时候不重算，省开销）
    if (changed) {
      slab.pos.needsUpdate = true;
      slab.geo.computeVertexNormals();
    }
  }
}

/**
 * 导入模型（地图）建筑的屋顶积雪。
 *
 * 【怎么找到"屋顶"】地图是个 GLB，节点名有规律：
 *   72 个节点带 `Building`（MainCity_Building_Coffee_01_01 这种），另有 5 个 `SkyScraper`。
 *   所以按**节点名过滤** + 取每个网格的**世界包围盒**，在包围盒顶面盖一块雪。
 *   比"全图射线扫描"便宜几个数量级（那个要几千次射线 × 每个网格，会卡死）。
 *
 * ⚠️ 局限：如果一个网格里其实含了好几栋楼（美术合并过），
 *    那它只会得到**一整块平雪顶**。所以这里对"脚印过大"的网格直接跳过 ——
 *    宁可不给它盖，也不要出现一块横跨好几栋楼的怪雪面。
 */
function buildMapRoofSnow(scene) {
  const c = S();
  if (!c.mapRoofEnabled) return;

  // 名字里带这些的才算"楼"
  const patterns = ['Building', 'SkyScraper'];
  const boxes = [];
  scene.updateMatrixWorld(true);

  scene.traverse((o) => {
    if (!o.isMesh && !o.isSkinnedMesh) return;
    const name = o.name || '';
    if (!patterns.some((p) => name.includes(p))) return;

    const box = new THREE.Box3().setFromObject(o);
    if (!isFinite(box.min.y) || !isFinite(box.max.y)) return;

    const w = box.max.x - box.min.x;
    const d = box.max.z - box.min.z;
    const h = box.max.y - box.min.y;
    if (h < c.mapRoofMinHeight) return;             // 太矮，不是楼
    if (w > c.mapRoofMaxFootprint || d > c.mapRoofMaxFootprint) return;   // 多半是好几栋合在一起，跳过

    boxes.push({
      cx: (box.min.x + box.max.x) / 2,
      cz: (box.min.z + box.max.z) / 2,
      w, d,
      topY: box.max.y
    });
  });

  if (!boxes.length) {
    console.warn('⚠️ 建筑屋顶积雪：没找到符合条件的建筑网格');
    return;
  }

  // 一块 1×1×1 的单位方块，靠 per-instance 矩阵缩放到每栋楼的尺寸
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshLambertMaterial({ color: c.roofColor });
  mapRoofSnow = new THREE.InstancedMesh(geo, mat, boxes.length);
  mapRoofSnow.name = 'weather-maproofsnow';
  mapRoofSnow.frustumCulled = false;
  mapRoofSnow.receiveShadow = true;    // [新] 屋顶积雪也接收影子（InstancedMesh 同样支持）

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    pos.set(b.cx, b.topY + c.roofThickness / 2, b.cz);
    scl.set(b.w, c.roofThickness, b.d);
    m.compose(pos, q, scl);
    mapRoofSnow.setMatrixAt(i, m);
  }
  mapRoofSnow.instanceMatrix.needsUpdate = true;
  scene.add(mapRoofSnow);
  mapRoofMesh = mapRoofSnow;

  console.log(`✅ 建筑屋顶积雪：${boxes.length} 栋（跳过了脚印超过 ${c.mapRoofMaxFootprint} 米的合并网格）`);
}

export function initSnow(scene) {
  if (ready) return;
  // ⚠️ 顺序很重要：**先建、成功之后才置 ready**。
  //    原来 ready 写在最后，一旦中间抛异常（比如上面那个解构 bug），
  //    ready 就一直是 false → setSnowVisible 开头直接 return → 已加进场景的雪花藏不掉 ✗
  //    现在改成 try/catch：失败也要保证 ready=true（这样至少能 hide），并打印原因。
  try {
    buildFlakes(scene);
    buildField(scene);
    buildRoofSnow(scene);
    buildMapRoofSnow(scene);      // [新] 导入模型的建筑屋顶
    ready = true;
    console.log(`✅ 暴雪：雪花 ${flakeCount} 片 / 雪地网格 ${field.n}×${field.n}（间距 ${S().gridStep} 米`
      + ` / 厚度 ${S().maxThickness} 米）`
      + ` / 障碍物顶雪 ${roofState.obsCount} 片（每片 ${roofState.KX}×${roofState.KZ} 格`
      + ` = ${roofState.verts} 顶点，格边长约 ${(roofState.W / roofState.KX).toFixed(2)} 米）`
      + ` / 建筑屋顶雪 ${mapRoofSnow ? mapRoofSnow.count : 0} 栋`);
  } catch (err) {
    // 半成品也要能关掉：下面 setSnowVisible 会按"哪些建出来了"逐个隐藏
    ready = true;
    console.error('❌ 暴雪初始化失败（部分表现可能不可用）：', err);
  }
}

/**
 * 把某个位置周围的积雪踩掉。
 * 玩家和敌人都会调 —— 需求要求"积雪的消除敌人也能生效"。
 */
export function trampleAt(x, z) {
  if (!field) return;
  const { nv, step, origin, trample, peak, since } = field;
  const r = S().footRadius;
  const i0 = Math.max(0, Math.floor((x - r - origin) / step));
  const i1 = Math.min(nv - 1, Math.ceil((x + r - origin) / step));
  const j0 = Math.max(0, Math.floor((z - r - origin) / step));
  const j1 = Math.min(nv - 1, Math.ceil((z + r - origin) / step));
  const r2 = r * r;
  let touched = false;

  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const vx = origin + i * step;
      const vz = origin + j * step;
      const dx = vx - x;
      const dz = vz - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;

      // [改] **按距离渐变**，不再是"碰到就整格踩平"。
      //   原来是非 0 即 1 的硬边 ✗ 踩出来是一格一格的方法块 ✗
      //   现在：正中心踩 1.0，越靠边越浅，到半径处为 0。
      //   曲线用 1-(d/r)^2：中心附近变化平缓、边缘收得快，脚印看起来更"实"。
      // [优化] 曲线从 1-t² 改成 smoothstep（1 - smoothstep(t)）：
      //   中心一片比较平（踩得"实"，像真的踩下去），边缘平滑收口、没有折点。
      //   原来 1-t² 在中心是尖的，踩出来中间一个深窟窿、四周迅速变浅。
      const d = Math.sqrt(d2);
      const t = Math.min(1, d / r);
      const sm = t * t * (3 - 2 * t);          // smoothstep
      const w = 1 - sm;
      if (w <= 0.001) continue;

      const idx = j * nv + i;
      // 取"踩得最深的那次"，而不是简单累加 —— 连续几帧经过同一格不会越踩越深
      if (w > trample[idx]) trample[idx] = w;
      if (trample[idx] > peak[idx]) peak[idx] = trample[idx];
      since[idx] = 0;                          // 重置恢复计时
      field.dirtyCells.add(idx);
      touched = true;
    }
  }
  if (touched) dirty = true;
}

/**
 * 恢复：踩掉后 wait 秒保持凹陷，再用 rise 秒**分 5 档**逐步长回原高度。
 * 每档的厚度是 20% → 40% → 60% → 80% → 100%。
 */
function updateRecovery(dt) {
  const c = S();
  const { trample, peak, since } = field;
  const wait = c.trampleWaitSec;
  const rise = c.trampleRiseSec;
  const steps = c.trampleSteps;
  const count = trample.length;

  for (let idx = 0; idx < count; idx++) {
    const s = since[idx];
    if (s < 0) continue;                       // 没被踩过
    const ns = s + dt;
    since[idx] = ns;

    if (ns < wait) continue;                   // 前 2 秒：保持踩平

    const t = (ns - wait) / rise;              // 0 → 1
    if (t >= 1) {
      trample[idx] = 0;                        // 长回原高度，结束
      peak[idx] = 0;
      since[idx] = -1;
      field.dirtyCells.add(idx);
      dirty = true;
      continue;
    }
    // 分档：0~1 切成 5 段，厚度按档位跳变（"逐渐增加厚度至起始高度"）
    const stepIdx = Math.min(steps, Math.floor(t * steps));
    // 按这格被踩到的**最深程度**成比例恢复：被踩实的格恢复得慢，蹭到边的恢复得快
    const newTrample = peak[idx] * (1 - stepIdx / steps);
    if (Math.abs(newTrample - trample[idx]) > 1e-6) {
      trample[idx] = newTrample;
      field.dirtyCells.add(idx);
      dirty = true;
    }
  }
}

/** 把变动过的高度写回几何体 */
function flushField() {
  if (!dirty || !field) return;
  const { nv, step, origin, base, trample, pos } = field;
  const maxH = S().maxThickness;
  for (const idx of field.dirtyCells) {
    const i = idx % nv;
    const j = (idx - i) / nv;
    const x = origin + i * step;
    const z = origin + j * step;
    const h = base[idx] * (1 - trample[idx]);
    pos.setY(idx, heightAt(x, z) + 0.004 + Math.min(h, maxH));
  }
  pos.needsUpdate = true;
  field.dirtyCells.clear();
  dirty = false;
}

/**
 * 每帧更新。
 * @param dt      帧时长
 * @param camPos  镜头位置（雪花盒子跟着它走）
 * @param movers  会踩雪的东西 [{ position }]（玩家 + 敌人）
 */
/**
 * @param {number} dt
 * @param {THREE.Vector3} camPos
 * @param {Array} movers
 * @param {boolean} frozen 时停中：**雪花冻结、积雪不恢复**，但玩家踩上去仍然会压出坑
 */
export function updateSnow(dt, camPos, movers, frozen = false) {
  if (!ready) return;
  const c = S();
  if (!frozen) elapsed += dt;

  // ---- 雪花飘落（时停期间悬在空中）----
  // ⚠️ 逐段判空：initSnow 万一中途失败，ready 会是 true 但某些对象还是 null ✗
  //    不判空就会每帧抛异常，把整个主循环拖死。这是上一轮踩过的坑。
  if (!frozen && flakePoints && flakePos) {
    const half = c.areaXZ / 2;
    const attr = flakePoints.userData.posAttr;
    const arr = attr.array;
    for (let i = 0; i < flakeCount; i++) {
      const o = i * 4;
      let y = flakePos[o + 1] - c.fallSpeed * dt;
      if (y < 0) {
        y = c.areaY * (0.9 + Math.random() * 0.2);
        flakePos[o + 0] = (Math.random() * 2 - 1) * half;
        flakePos[o + 2] = (Math.random() * 2 - 1) * half;
      }
      flakePos[o + 1] = y;

      // 左右飘摆（每片相位不同，整体看起来才像"随风飘"）
      const phase = flakePos[o + 3] + elapsed * c.swayHz * Math.PI * 2;
      const sway = Math.sin(phase) * c.swayAmp;

      const v = i * 3;
      arr[v + 0] = camPos.x + flakePos[o + 0] + sway;
      arr[v + 1] = y;
      arr[v + 2] = camPos.z + flakePos[o + 2] + sway * 0.6;
    }
    attr.needsUpdate = true;
  }

  // ---- 踩雪（玩家 + 敌人，需求：敌人也生效）----
  if (field && movers) {
    for (const mv of movers) {
      if (mv && mv.position) trampleAt(mv.position.x, mv.position.z);
    }
  }

  // ---- 恢复（时停期间不恢复，坑保持原样）----
  if (field && !frozen) {
    updateRecovery(dt);
    flushField();
  } else if (field && frozen) {
    flushField();      // 只把踩踏的新值刷到 GPU，不做时间恢复
  }

  // ---- 障碍物顶面的雪：踩踏 / 恢复 / 破碎飞散（需求：障碍物上的雪也能被踩）----
  updateRoofSnow(dt, movers, frozen);
}

/**
 * 开关可见性（暂停 / 回菜单 / 换天气）。
 *
 * ⚠️ 这里**逐个判空**而不是开头统一 `if (!ready) return` ——
 *    万一初始化中途失败，某些对象已经加进场景了 ✗
 *    那时如果直接 return，那些半成品就永远藏不掉，会串到别的天气里 ✗✗
 *    （这就是"暴雪积雪出现在其他地图"的根因之一）
 */
export function setSnowVisible(v) {
  if (flakePoints) flakePoints.visible = v;
  if (field && field.mesh) field.mesh.visible = v;
  if (roofState) for (const slab of roofState.slabs) slab.mesh.visible = v;   // 障碍物顶雪
  if (mapRoofSnow) mapRoofSnow.visible = v;      // 建筑屋顶雪
}

export function clearSnow() {
  setSnowVisible(false);
  // 把踩踏状态清空，下一局是完整的雪面
  if (field) {
    field.trample.fill(0);
    field.peak.fill(0);
    field.since.fill(-1);
    for (let i = 0; i < field.base.length; i++) field.dirtyCells.add(i);
    dirty = true;
    flushField();
  }

  // 障碍物顶雪：逐片复位（高度场 + 顶点位置 + 破碎动画）。
  // ⚠️ 原来这段嵌在 `if (field)` 里面 —— 万一地面雪建失败（field 为 null），
  //    屋顶雪就永远清不掉，上一局的坑会带进下一局。现在拆出来独立处理。
  if (roofState) {
    // [新] 每局重开也要走一遍"堆积"：障碍物是按**新地形**重新落位的，顶上那片雪
    //   直接满厚出现会很生硬（用户要求：2 秒内流畅过渡堆积到设定状态）。
    //   growSec 为 0 时保持原来的"瞬时满厚"，所以关掉这个特性的行为和以前一模一样。
    const growSec = S().roofGrowSec || 0;
    for (const slab of roofState.slabs) {
      slab.trample.fill(0);
      slab.peak.fill(0);
      slab.since.fill(-1);
      // disp 是"画出来的那个值"，也必须清 —— 只清 trample 的话，
      // 上一局最后那一帧的凹陷会留在 disp 里，新一局开场会看到雪"再长回来一次"
      slab.disp.fill(0);
      slab.breakT = 0;
      slab.wasDead = false;
      slab.growT = growSec > 0 ? 0 : 1;
      // 破碎时改过顶点 XZ，这里一并复位回基准位置。
      // 高度：要堆积就**先归 0**（贴着顶面），否则新一局第一帧会闪一下满厚再掉到 0。
      for (let idx = 0; idx < roofState.verts; idx++) {
        slab.pos.setX(idx, slab.baseX[idx]);
        slab.pos.setZ(idx, slab.baseZ[idx]);
        slab.pos.setY(idx, growSec > 0 ? 0 : roofState.thickness * roofState.rim[idx]);
      }
      slab.pos.needsUpdate = true;
      slab.geo.computeVertexNormals();
      slab.mesh.visible = false;
    }
  }
}

/**
 * 某个位置是否"处于积雪覆盖范围内"（脚的高度还没超过雪面）。
 * 给"在积雪上放技能 → 冲刺减半"用。
 *
 * 判据只有一个：**脚相对地面的高度 < footAboveThreshold**。
 *   站着时脚就在地面上（高度 0）→ 在雪里 ✓
 *   跳起来超过阈值 → 脱离积雪 ✓
 *
 * ⚠️ 原来这里写成 `y <= snowTop || feetAboveGround < threshold`，
 *    那个 `||` 让整行等价于只看后半段 —— 前半段是废条件，
 *    留着会让读代码的人以为还有第二个判据。已删。
 *
 * ⚠️ 另外**不要在这里检查"当前是不是暴雪"** —— 调用方（tryCastSkill）
 *    已经用 isSnowActive() 挡过了。这里只管几何判定。
 */
export function isOnSnow(position) {
  if (!ready || !field) return false;
  const groundY = heightAt(position.x, position.z);
  const feetAboveGround = position.y - groundY;
  return feetAboveGround < S().footAboveThreshold;
}

/** 该点的积雪厚度（含踩踏影响） */
export function getSnowHeightAt(x, z) {
  if (!field) return 0;
  const { nv, step, origin, base, trample } = field;
  const i = Math.round((x - origin) / step);
  const j = Math.round((z - origin) / step);
  if (i < 0 || j < 0 || i >= nv || j >= nv) return 0;
  const idx = j * nv + i;
  return base[idx] * (1 - trample[idx]);
}

/**
 * 当前积雪是否生效。
 *
 * ⚠️ 双条件：**先看当前是不是暴雪**，再看可见性。
 *    单看可见性不够 —— 万一初始化中途失败、可见性状态卡住，
 *    冲刺减半就会串到别的天气里。天气判定是唯一真相源（和暴雨的惯性同一个做法）。
 */
export function isSnowActive() {
  if (CONFIG.weather.current !== 'snow') return false;
  return !!flakePoints && flakePoints.visible;
}

export function getSnowInfo() {
  if (!ready) return { ready: false };
  let trampled = 0;
  for (let i = 0; i < field.trample.length; i++) if (field.since[i] >= 0) trampled++;
  return {
    ready: true,
    flakes: flakeCount,
    visible: flakePoints.visible,
    grid: `${field.n}×${field.n}`,
    trampledVertices: trampled,
    maxThickness: S().maxThickness,
    roofSlabs: roofState.obsCount,
    roofGrid: `${roofState.KX}×${roofState.KZ} 格 / 每片 ${roofState.verts} 顶点`,
    mapRoofBuildings: mapRoofSnow ? mapRoofSnow.count : 0,
    onSnowSample: getSnowHeightAt(0, -9.3)   // 采一个点，方便看厚度
  };
}
