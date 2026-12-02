// ===================== 导入 3D 地图（六分街）=====================
// 把外部 glb 街区当作游戏地图。
//
// 【为什么只做"平移对齐"就够了】
//   游戏里所有东西的高度都来自 terrain.heightAt()。导入 3D 地图时把 terrain 关掉，
//   heightAt() 恒返回 0，于是：
//     · 玩家/月城柳站在 y = 0
//     · 障碍物坐在 y = 0
//     · 蜜瓜、落雷预警圈、闪电底部都在 y = 0
//   所以只要把**地图的街面平移到 y = 0**、XZ 居中到原点，
//   整套玩法就自动"长"在这条街上了 —— 不需要改任何一个玩法模块。
//
// 【模型里的天空球】
//   六分街这个 glb 里带了一个巨大的天空球（跨度 650 米），它会把包围盒撑得很大，
//   也会挡住游戏自己的天空和雾。所以把"跨度超过阈值的网格"隐藏掉。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { CONFIG } from './config.js';
import { convertMapMaterials } from './materials/convert.js';
import { createStyleMaterial } from './materials/style-mat.js';
import { renderer } from './world.js';

const M = CONFIG.map3d;

let root = null;
let info = null;
/** 兜底地面（"地图没铺到的地方"那块公路色平面）。纯视觉，不参与碰撞 */
let groundPlaneMesh = null;

/** 兜底地面的 mesh（调试用；没建出来就是 null） */
export function getGroundPlaneMesh() {
  return groundPlaneMesh;
}

/** 加载进度回调：加载 154MB 需要时间，必须给玩家反馈 */

/**
 * 从模型的顶点分布里估计"街面"高度。 * 做法：把非天空网格的顶点按 1 米分档统计，取**顶点最密集**的那一档 ——
 * 街区里最大的一片水平面就是街面，它的顶点密度通常最高。
 */
function estimateStreetY(meshes) {
  const hist = new Map();
  let total = 0;
  const v = new THREE.Vector3();

  for (const m of meshes) {
    const pos = m.geometry.attributes.position;
    // 大网格抽样即可，不必全遍历
    const step = Math.max(1, Math.floor(pos.count / 6000));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
      const b = Math.round(v.y);
      hist.set(b, (hist.get(b) || 0) + 1);
      total++;
    }
  }

  if (!total) return { y: 0, confidence: 0, top: [] };

  const sorted = [...hist.entries()].sort((a, b) => b[1] - a[1]);
  return {
    y: sorted[0][0],
    confidence: sorted[0][1] / total,
    top: sorted.slice(0, 5).map(([y, c]) => ({ y, pct: +(c / total * 100).toFixed(1) }))
  };
}

/**
 * 在街区里找一处**真正的空地**当出生点。
 *
 * 为什么不能直接用包围盒中心：街区的包围盒中心经常落在楼里或者楼边上，
 * 玩家一出生相机就顶着一面墙（画面里全是砖），什么都看不到。
 *
 * 做法：在 XZ 上撒一张粗网格，从高空垂直向下打射线，
 * 只保留"第一个命中点的 Y 就在街面高度附近"的那些格子（屋顶/树冠会高很多，自然被排除），
 * 再从中挑离街区中心最近的。粗网格够用 —— 只要找到一个能站人的点就够。
 */
function findStreetSpawn(streetMeshes, bbox, floorY, center) {
  const meshes = streetMeshes.map((s) => s.mesh);
  if (!meshes.length) return null;

  const rc = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  const size = new THREE.Vector3();
  bbox.getSize(size);
  const topY = bbox.max.y + 20;
  const N = M.spawnSearchGrid;

  const candidates = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const x = bbox.min.x + ((i + 0.5) / N) * size.x;
      const z = bbox.min.z + ((j + 0.5) / N) * size.z;

      origin.set(x, topY, z);
      rc.set(origin, down);
      const hits = rc.intersectObjects(meshes, false);
      if (!hits.length) continue;

      const y = hits[0].point.y;
      // 只看落在街面附近的：比街面高很多的命中是屋顶、雨棚、树冠，不能当出生点
      if (Math.abs(y - floorY) > M.spawnGroundTolerance) continue;

      candidates.push({ x, z, y, dist: Math.hypot(x - center.x, z - center.z) });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.dist - b.dist);
  return { ...candidates[0], candidateCount: candidates.length, probed: N * N };
}

/**
 * 加载并摆放 3D 地图。
 * @param scene 场景
 * @param onProgress (loaded, total) => void，加载进度
 * @returns 信息对象（尺寸、街面高度、出生点、隐藏了几个天空网格…）
 */
export async function loadMap3D(scene, onProgress) {
  if (!M.enabled) return null;

  const gltf = await new Promise((resolve, reject) => {
    const loader = new GLTFLoader();

    // [新] 模型用 Draco 压缩过（164MB → 78MB，为了能放进 Gitee 仓库），
    //      必须挂上解码器才能读。解码器文件在 public/draco/ 下，随项目一起分发。
    //      ⚠️ 贴图同时转成了 WebP（EXT_texture_webp），three r150+ 原生支持，无需额外配置。
    const draco = new DRACOLoader();
    draco.setDecoderPath('/draco/');
    loader.setDRACOLoader(draco);
    loader.load(
      M.path,
      resolve,
      (e) => { if (onProgress && e.total) onProgress(e.loaded, e.total); },
      (err) => reject(new Error('地图加载失败：' + (err && err.message ? err.message : String(err))))
    );
  });

  root = gltf.scene;
  root.updateMatrixWorld(true);

  // ---- 1. 分类：超大网格 = 天空球/背景 → 隐藏 ----
  const sky = [];
  const street = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    const box = new THREE.Box3().setFromObject(o);
    const size = new THREE.Vector3();
    box.getSize(size);
    const span = Math.max(size.x, size.y, size.z);

    // ⚠️ 只看跨度会误判：模型里叫 sky / sky02 / yamafar 的三个真的是天空，
    //   但几栋建筑（Card_01/02）跨度也有 410~423 米，会被一起隐藏掉。
    //   所以先按**名字**判断，名字不像天空的再退回跨度规则。
    const n = (o.name || '') + '|' + ((o.parent && o.parent.name) || '');
    const isSkyByName = /(^|[\s|_])(sky|sky02|yamafar)([\s|_]|$)/i.test(n);

    const treatAsSky = M.hideSkyMeshes && (isSkyByName || span > M.skySpanThreshold);
    (treatAsSky ? sky : street).push({ mesh: o, span, box });
  });

  sky.forEach((s) => { s.mesh.visible = M.hideSkyMeshes; });

  // ---- 1.2 让地图接收阴影 ----
  // [新] 原来这里的 mesh 完全没设阴影标志（three 默认 receiveShadow = false），
  //   所以角色/敌人/障碍物走过时**地上一个影子都没有** —— 不是灯光没配好，
  //   光影系统在 world.js 里早就齐了（shadowMap + dirLight.castShadow + 跟随玩家的阴影相机）。
  //   ⚠️ 只开 receiveShadow，**不开 castShadow**：
  //     cast 要让这 253 个 mesh 再画进阴影贴图，代价大；建筑要不要自投影以后单独说。
  //   ⚠️ 阴影范围 = 玩家周围 CONFIG.scene.shadowRange（20 米），远处没有 —— 设计如此。
  //   ⚠️ 天空球不处理（它已经被隐藏了，而且跨度 400+ 米，收阴影毫无意义）。
  if (M.receiveShadow !== false) {
    let n = 0;
    street.forEach((s) => { s.mesh.receiveShadow = true; n++; });
    console.log(`✅ 地图接收阴影：${n} 个街面网格（castShadow 保持关闭）`);
  }

  // ---- 1.3 让"建筑"自己投影 ----
  // [新] 楼影落在街面上 —— 这是"光影立体感"的主要来源。
  //   ⚠️ 只有**建筑**开 castShadow，不是全部：cast 意味着这些三角形要**再画一遍**到阴影贴图，
  //      而这个地图有 98 万面。按高度筛，只放楼房进去（阈值说明见 config.map3d）。
  //   ⚠️ 阈值按**世界空间**的包围盒高度算（模型若有缩放/旋转也准确）。
  //   ⚠️ 阴影相机只覆盖玩家周围 20 米（CONFIG.scene.shadowRange），所以只有附近的楼会投影。
  if (M.buildingCastShadow !== false) {
    const minH = M.buildingMinHeight ?? 4;
    let n = 0, tris = 0;
    for (const s of street) {
      if (s.box.max.y - s.box.min.y < minH) continue;
      s.mesh.castShadow = true;
      n++;
      const g = s.mesh.geometry;
      tris += g.index ? g.index.count / 3 : g.attributes.position.count / 3;
    }
    console.log(`✅ 建筑投影：${n} 个 mesh（高度 ≥ ${minH} 米，约 ${Math.round(tris / 1000)}k 三角形进阴影贴图）`);
  }

  // ---- 1.4 [阶段 1] PBR 材质 → 自研材质 ----
  // 把 289 个 MeshStandardMaterial 换成 StyleMaterial（三光照 + 硬光 + 边缘光）。
  // ⚠️ 必须在挂 envMap 之前：转换后材质没有 envMap 字段，下面那段会自然跳过。
  // 想回退：config.map3d.styleMaterial = false 即可，材质保持原样。
  const conv = convertMapMaterials(root, { enabled: M.styleMaterial !== false });

  // ---- 1.5 给地图材质挂环境贴图 ----
  // 这个模型用的是 PBR 材质（用了 KHR_materials_specular / KHR_materials_ior），
  // 没有环境贴图会发白、发灰、金属面变黑。
  // 注意：**只挂在地图的材质上**，不设 scene.environment ——
  // 否则游戏自己的材质（落雷的 MeshBasicMaterial 等）也会被影响到，把调好的观感冲掉。
  // [阶段 1] 只有当"还有材质没转换成功"时才需要这一步 —— 自研材质不用 envMap。
  if (M.addEnvironmentMap && conv.failed.length > 0) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    const seen = new Set();
    let patched = 0;
    root.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (seen.has(m.uuid)) continue;
        seen.add(m.uuid);
        if ('envMap' in m && !m.envMap) {
          m.envMap = envTex;
          m.envMapIntensity = M.envMapIntensity;
          m.needsUpdate = true;
          patched++;
        }
      }
    });
    pmrem.dispose();
    console.log(`已给 ${patched} 个地图材质挂上环境贴图（强度 ${M.envMapIntensity}）`);
  }

  // ---- 2. 街区包围盒 ----
  const streetBox = new THREE.Box3();
  street.forEach((s) => streetBox.expandByObject(s.mesh));
  const streetSize = new THREE.Vector3();
  const streetCenter = new THREE.Vector3();
  streetBox.getSize(streetSize);
  streetBox.getCenter(streetCenter);

  // ---- 3. 街面高度 ----
  const est = estimateStreetY(street.map((s) => s.mesh));
  const floorY = M.floorY !== null ? M.floorY : est.y;   // 允许在 config 里手工覆盖

  // ---- 4. 找一处能站人的空地当锚点 ----
  //   注意：这里用的是"模型原始坐标"，等会儿再把锚点平移到原点。
  let spawn = null;
  if (M.spawn) {
    spawn = { x: M.spawn[0], z: M.spawn[1], y: floorY, source: 'config 手工指定' };
  } else {
    const found = findStreetSpawn(street, streetBox, floorY, streetCenter);
    spawn = found
      ? { x: found.x, z: found.z, y: found.y, source: `射线扫描（${found.probed} 格中 ${found.candidateCount} 格可站）` }
      : { x: streetCenter.x, z: streetCenter.z, y: floorY, source: '⚠️ 没扫到空地，退回包围盒中心（可能会顶着墙）' };
  }

  // ---- 5. 平移：把锚点摆到世界原点、街面归到 y = 0 ----
  root.position.set(-spawn.x * M.scale, -floorY * M.scale, -spawn.z * M.scale);
  if (M.scale !== 1) root.scale.setScalar(M.scale);
  root.updateMatrixWorld(true);

  // ---- 6. 平移【之后】重新量一次包围盒 ----
  // ⚠️ 这里踩过一个坑：原来直接用平移【之前】量的 streetBox 去减新的 root.position，
  //    但 streetBox 是在 root 的**原始位置 P0**（glTF 根节点自带的位移）下量的，
  //    里面已经含了 P0。减新位置就等于漏掉了 P0 → 算出来的本地包围盒整体偏了 P0
  //    → 碰撞线跟着偏 → 表现就是"碰撞线的形状是对的，但整体不在物体上"。
  //    现在改成平移后重新量，再用"世界坐标 − 当前 root.position"得到真正的本地包围盒，与 P0 无关。
  const boxAfter = new THREE.Box3();
  street.forEach((s) => boxAfter.expandByObject(s.mesh));

  scene.add(root);

  // ---- 雾：把"地图外面那圈"化掉 ----
  // 地图实际有 ±103 米，可活动范围只有 ±78 米，外面那圈走不到、也不好看。
  // 雾色用场景背景色，远处会直接融进天空 —— 看不出地图的边界在哪。
  //
  // ⚠️ 注意视野里**有两处**在设雾：
  //     · world.js:49  —— 程序化地形那套（55~150 米），initWorld 时先设上
  //     · 这里          —— 地图模式专用的一套（更紧），加载完地图后把它覆盖掉
  //    改雾的时候两处都看一眼，别只改一个。参数在 config 的 `scene.fogNear/fogFar`
  //    和 `map3dFog.near/far`。
  const F = CONFIG.map3dFog;
  if (F && F.far > F.near) {
    scene.fog = new THREE.Fog(CONFIG.scene.bgColor, F.near, F.far);
    console.log(`✅ 地图外雾化：${F.near} → ${F.far} 米（雾色 = 天空色，远处融进背景）`);
  }

  // ---- 兜底地面：地图模型没铺到的地方，铺一块"公路色"的大平面 ----
  // 3D 地图模式下没有程序化地形，地面完全靠地图模型自己 ——
  // 模型没铺到的地方就是空的，远处看过去是一片空白（就是本次要解决的问题）。
  //
  // 关键点：放在**街面高度略微偏下**（yOffset 默认 -0.05）。
  //   · 地图自己有地面的地方 → 地图盖在上面，这块平面完全看不见 ✓
  //   · 地图没铺到的地方     → 露出这块平面，不再是空白 ✓
  // 因为是纯视觉兜底，它**不参与碰撞**（可行走范围还是由碰撞表决定）。
  // 挂到 scene 而不是 root —— 免得被下面的 matrixAutoUpdate 优化连带影响。
  const GP = CONFIG.groundPlane || {};
  if (GP.enabled !== false) {
    const size = CONFIG.scene.mapSize * (GP.sizeMultiplier ?? 2);
    const color = GP.color ?? 0x45596e;
    const planeGeo = new THREE.PlaneGeometry(size, size);

    // [新] 兜底平面尽量复用**地图自己的地面贴图**。
    //   原因：地图街面是十几块 mesh 拼的（马路/砖地/水泥/红瓦…），
    //   玩家站在地块接缝或缺口附近时，脚下会露出这块兜底平面。
    //   纯色和周围带贴图的地面一比就是一条硬边；复用同一张贴图之后，
    //   缺口处看起来就是"同一片地面"。
    let groundTex = null;
    if (M.styleMaterial !== false) {
      root.traverse((o) => {
        if (groundTex || !o.isMesh || !o.material) return;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const mm of mats) {
          if (mm && mm.map && /Ground_Road|Ground_Concrete|Ground_Brick|Ground_Blank/i.test(mm.name || o.name || '')) {
            groundTex = mm.map;
            return;
          }
        }
      });
    }

    let planeMat;
    if (groundTex) {
      // ⚠️ 必须 clone：直接改原贴图的 repeat 会连带影响地图本身。
      //   clone 不复制像素数据（共用 image），内存开销可忽略。
      const t = groundTex.clone();
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(size / 6, size / 6);     // 每 6 米重复一次
      t.needsUpdate = true;
      planeMat = createStyleMaterial({ map: t });
      console.log('[兜底地面] 复用地图地面贴图：' + (groundTex.name || '(未命名)'));
    } else {
      planeMat = (M.styleMaterial !== false)
        ? createStyleMaterial({ color })
        : new THREE.MeshLambertMaterial({ color });
    }
    groundPlaneMesh = new THREE.Mesh(planeGeo, planeMat);
    groundPlaneMesh.rotation.x = -Math.PI / 2;          // 躺平
    groundPlaneMesh.position.y = GP.yOffset ?? -0.25;   // 略低于街面
    // [改] 原来是 false（理由是"地图本身不投影，收了也白收"—— 那句话当时成立，
    //   因为那时地图整个都没开接收阴影）。现在地图会接影子了，这块兜底地面**也要接**，
    //   否则"地图没铺到的地方"会和街道在阴影上割裂。
    groundPlaneMesh.receiveShadow = true;
    groundPlaneMesh.castShadow = false;                 // 它自己投影没意义，省一遍绘制
    scene.add(groundPlaneMesh);
    console.log(`✅ 兜底地面：${size}×${size} 米（覆盖倍数 ${GP.sizeMultiplier ?? 2}，街面下 ${Math.abs(GP.yOffset ?? -0.05)} 米），颜色 #${color.toString(16).padStart(6, '0')}`);
  }

  // ---- 静态优化：地图摆好之后一个顶点都不再动，关掉逐帧矩阵更新 ----
  // 这个模型有 253 个 mesh，而且 glTF 通常还带一堆嵌套 group。
  // three 每帧渲染前都会 scene.updateMatrixWorld() 遍历整棵场景树 ——
  // 对完全静止的地图来说这是纯浪费。先手动算一次世界矩阵，再关掉自动更新即可。
  // ⚠️ 副作用：以后如果**要移动/缩放这个地图**，得先把 matrixAutoUpdate 打开
  //    （或者重新 updateMatrixWorld(true)），否则改动不会生效。
  root.updateMatrixWorld(true);
  root.traverse((o) => { o.matrixAutoUpdate = false; });

  info = {
    path: M.path,
    meshes: street.length + sky.length,
    streetMeshes: street.length,
    skyMeshes: sky.length,
    streetSize: {
      x: +streetSize.x.toFixed(1),
      y: +streetSize.y.toFixed(1),
      z: +streetSize.z.toFixed(1)
    },
    // ⚠️ 模型在"本地空间"的真实包围盒（扣掉 root 的平移）。
    //   碰撞表需要它来换算 —— 因为 Blender 烘焙时的坐标系可能和游戏里不一样
    //   （实测 Blender 导入会把模型放大 9.4%），两边用包围盒做归一化映射才能对齐。
    //   注意必须用**平移之后重新量**的 boxAfter，不能用平移前的 streetBox（见上面第 6 步的说明）。
    // ⚠️ 优先用 config 里写死的值（M.modelBoxOverride）。
    //   原因见 config.map3d.modelBoxOverride 的注释：这个包围盒直接决定碰撞线的
    //   拉伸系数 sx/sz 和平移量 tx/tz。换地图后自动量出来的值会变 → 碰撞全线错位。
    modelBox: M.modelBoxOverride ? { ...M.modelBoxOverride } : {
      minX: boxAfter.min.x - root.position.x,
      maxX: boxAfter.max.x - root.position.x,
      minY: boxAfter.min.y - root.position.y,
      maxY: boxAfter.max.y - root.position.y,
      minZ: boxAfter.min.z - root.position.z,
      maxZ: boxAfter.max.z - root.position.z
    },
    streetCenter: { x: +streetCenter.x.toFixed(1), z: +streetCenter.z.toFixed(1) },
    floorY: +floorY.toFixed(2),
    floorSource: M.floorY !== null ? 'config 手工指定' : `顶点密度峰（占 ${(est.confidence * 100).toFixed(1)}%）`,
    densityTop: est.top,
    spawn: { x: +spawn.x.toFixed(2), y: +spawn.y.toFixed(2), z: +spawn.z.toFixed(2), source: spawn.source },
    scale: M.scale,
    appliedOffset: { x: +root.position.x.toFixed(2), y: +root.position.y.toFixed(2), z: +root.position.z.toFixed(2) }
  };

  console.log('✅ 3D 地图就位：', info);
  return info;
}

export function getMap3DInfo() {
  return info;
}

export function isMap3DEnabled() {
  return M.enabled;
}
