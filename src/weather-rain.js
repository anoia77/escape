// ===================== 天气「暴雨」的视觉部分 =====================
// 包含四样东西：雨丝、地面积水、雨滴落地水波、地面湿反光。
//
// ⚠️ 这个文件里**没有任何玩法判定**，纯表现。
//    暴雨唯一改玩法的东西（转向惯性）在 player.js 里，两者互不依赖 ——
//    这样以后做"雨停了但地还滑"之类的变体时，可以只开一半。
//
// 【冰雹也复用这套】冰雹的雨/涟漪/积水 = 暴雨的打折版（1/4、1/4、1/3）。
//   做法：initRain(scene, overrides) 的第 2 个参数覆盖 CONFIG.weather.rain 的对应项。
//   ⚠️ 模块级单例 —— 同一时刻只有"一套雨"。参数和上次不同时会**拆除重建**，
//      所以暴雨(11200) ↔ 冰雹(2800) 来回切时数值不会串（这是设计，不是巧合）。
//
// ⚠️ 注意：这个文件**不 import world.js**（那边顶层就 new WebGLRenderer，
//    一 import 就必须有显卡）—— 保持能在 Node 里被 import 出来做离线验证。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { heightAt } from './terrain.js';
import { isWalkableAt } from './collision.js';

// 当前生效的参数块（默认暴雨的）。冰雹通过 overrides 派生一份打到 activeCfg 上。
let activeCfg = CONFIG.weather.rain;
let activeKey = 'default';
const R = () => activeCfg;

// ---------- 雨丝 ----------
let rainLines = null;
let rainPosAttr = null;      // 位置缓冲（每根雨丝 2 个顶点）
let drops = null;            // Float32Array：每根雨丝 5 个值 [x, y, z, 长度系数, 速度系数]
let dropCount = 0;

// ---------- 积水 ----------
let puddleGroup = null;
// 积水的位置清单 [{x, z, r}]，给"雨滴落在水里 → 涟漪更大"做命中判定用。
// 存的是**数据**不是 mesh —— 命中判定用圆近似就够了，不必去查贴图的 alpha。
let puddleSpots = [];

// ---------- 水波 ----------
let rippleGroup = null;
let ripples = [];            // 池化：{ mesh, mat, life, maxLife, x, z }
let rippleCursor = 0;

// ---------- 湿反光 ----------
let sheen = null;

let elapsed = 0;
let ready = false;

/** 建雨丝：用 LineSegments 画短线段（Points 是圆点，不像雨） */
function buildRain(scene) {
  const c = R();
  dropCount = c.streakCount;
  const areaY = c.areaY;
  const halfXZ = c.areaXZ / 2;

  drops = new Float32Array(dropCount * 5);
  for (let i = 0; i < dropCount; i++) {
    drops[i * 5 + 0] = (Math.random() * 2 - 1) * halfXZ;             // 相对镜头的 x
    drops[i * 5 + 1] = Math.random() * areaY;                        // y（相对地面）
    drops[i * 5 + 2] = (Math.random() * 2 - 1) * halfXZ;             // 相对镜头的 z
    drops[i * 5 + 3] = 0.75 + Math.random() * 0.5;                   // 长度系数（长短不一才自然）
    drops[i * 5 + 4] = 0.85 + Math.random() * 0.3;                   // 速度系数
  }

  const geo = new THREE.BufferGeometry();
  const arr = new Float32Array(dropCount * 2 * 3);
  rainPosAttr = new THREE.BufferAttribute(arr, 3);
  rainPosAttr.setUsage(THREE.DynamicDrawUsage);                      // 每帧都会改
  geo.setAttribute('position', rainPosAttr);

  const mat = new THREE.LineBasicMaterial({
    color: c.color,
    transparent: true,
    opacity: c.opacity,
    depthWrite: false,        // 半透明雨丝不写深度，避免互相遮挡出黑边
    fog: true                 // 远处的雨要被雾吃掉，不然远处一片白
  });

  rainLines = new THREE.LineSegments(geo, mat);
  rainLines.frustumCulled = false;   // 顶点每帧都在变，包围盒会失效，索性关掉剔除
  rainLines.renderOrder = 2;
  scene.add(rainLines);
}

/**
 * 生成一张"接近圆形但不规则"的积水贴图（一张小 canvas）。
 *
 * 【三个需求一次解决】
 *   ① "过渡自然" —— alpha 从中心渐到边缘 0，不是硬边圆片
 *   ② "细微反光" —— 中心偏天空色（水面映着天），外圈一道水边高光
 *   ③ "接近圆形的不规则形状" —— 这才是关键手法：
 *      先把**颜色**铺满整个画布，再用 `destination-in` 拿一堆
 *      **随机偏移、随机大小的圆**当遮罩去裁它。
 *      裁完之后外轮廓就是几个圆融并出来的有机形状，而不是数学上的正圆。
 *
 * 用 seed 控制随机：同一个 seed 出同一个形状（方便复现/调试）。
 * 所有积水共用几张（见 buildPuddles 的变体数量），不是每个积水一张。
 */
function makePuddleTexture(seed) {
  const S = R().puddleTexSize || 160;
  const cv = document.createElement('canvas');
  cv.width = S;
  cv.height = S;
  const g = cv.getContext('2d');

  const hex = (n) => [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const base = hex(R().puddleColor);
  const sky = hex(R().puddleSkyTint);
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // 可复现的伪随机（线性同余）
  let s = (seed + 1) * 9301 + 49297;
  const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };

  const cx = S / 2;
  const cy = S / 2;
  const R0 = S * 0.5;

  // ---- 第 1 步：把"颜色"铺满整张画布 ----
  // ⚠️ 色标方向很关键，之前搞反过一次：
  //    中心用**浅色**（skyTint）→ 水中间是亮的 → 铺在浅灰地砖上对比度接近 0 ✗
  //    真实水洼是**中间暗、边缘亮**（边缘那圈是掠射角的天空反光）✓
  //    所以：中心/中间都用**深色底**（base），只在靠外一圈点上浅色高光。
  const col = g.createRadialGradient(cx, cy, 0, cx, cy, R0);
  col.addColorStop(0.00, rgba(base, 1));        // 中心：水体本身的暗色
  col.addColorStop(0.55, rgba(base, 0.98));
  col.addColorStop(0.82, rgba(base, 0.9));      // 一直是暗的
  col.addColorStop(0.92, rgba(sky, 0.75));      // 靠外一圈：水边高光（映着天）
  col.addColorStop(1.00, rgba(base, 0.5));
  g.fillStyle = col;
  g.fillRect(0, 0, S, S);

  // ---- 第 2 步：在**另一个画布**上画遮罩 ----
  // ⚠️⚠️ 这里踩了个大坑：`destination-in` 是**求交集**的 ——
  //    如果直接在同一个画布上连着画好几个圆当遮罩，
  //    第一个圆会把圆外全删掉，第二个圆又把第一个圆外全删掉……
  //    9 个圆叠完只剩"所有圆的交集"（基本是空集）→ **整张贴图变成全透明** ✗
  //    表现就是：网格存在、位置正确、射线能打到，但**什么都渲染不出来** ✗
  //
  //    正确做法：遮罩先在独立画布上用普通的 source-over **求并集**，
  //    最后再一次性 destination-in 合成 ✓
  const mask = document.createElement('canvas');
  mask.width = S;
  mask.height = S;
  const mg = mask.getContext('2d');

  // 中心一个大圆打底（保证主体是圆形）
  const coreR = R0 * 0.78;
  const core = mg.createRadialGradient(cx, cy, 0, cx, cy, coreR);
  core.addColorStop(0.00, 'rgba(255,255,255,1)');
  core.addColorStop(0.72, 'rgba(255,255,255,0.95)');
  core.addColorStop(0.90, 'rgba(255,255,255,0.45)');
  core.addColorStop(1.00, 'rgba(255,255,255,0)');
  mg.fillStyle = core;
  mg.beginPath();
  mg.arc(cx, cy, coreR, 0, Math.PI * 2);
  mg.fill();

  // 再叠 9~13 个随机小圆，把圆形轮廓"咬"出不规则的边（并集）
  const blobs = 9 + Math.floor(rnd() * 5);
  for (let i = 0; i < blobs; i++) {
    const a = rnd() * Math.PI * 2;
    const d = R0 * (0.36 + rnd() * 0.5);                       // 离中心多远
    const bx = cx + Math.cos(a) * d;
    const by = cy + Math.sin(a) * d;
    const br = R0 * (0.22 + rnd() * 0.34);                     // 每个圆多大
    const gr = mg.createRadialGradient(bx, by, 0, bx, by, br);
    gr.addColorStop(0.00, 'rgba(255,255,255,1)');
    gr.addColorStop(0.70, 'rgba(255,255,255,0.9)');
    gr.addColorStop(1.00, 'rgba(255,255,255,0)');
    mg.fillStyle = gr;
    mg.beginPath();
    mg.arc(bx, by, br, 0, Math.PI * 2);
    mg.fill();
  }

  // ---- 第 3 步：用并集好的遮罩，**一次性**裁出形状 ----
  g.globalCompositeOperation = 'destination-in';
  g.drawImage(mask, 0, 0);
  g.globalCompositeOperation = 'source-over';   // 还原，别影响别处

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 给一块新积水找个位置：**以出生点为圆心**、半径 0~spawnRadius 内随机，
 * 并且和已经放好的积水**保持间距**（两块水不连成一片）。
 *
 * 【为什么要放这么近】原来是在整张 160×160 米上乱撒，覆盖率只有 3.5% ——
 *   玩家跑一圈脚下常年是干的，看不出"积水"这件事。
 *   现在集中在出生点周围，同样的数量，覆盖率成倍上升。
 *
 * 【为什么要判间距】两个半径 5 米的圆挨在一起就变成一滩 10 米的湖，
 *   看起来像贴图错误而不是积水。所以要求：
 *      两圆心距离 ≥ r1 + r2 + gap
 *
 * @returns {x, z, r} 或 null（试了很多次都放不下，这次就少放一块）
 */
function pickPuddleSpot(center, placed, tryCount = 260) {
  const c = R();
  const spawnR = c.puddleSpawnRadius || 68;
  // [调] 重试次数 120 → 260：30% 覆盖率下要放 67 块，圆里已经很挤了，
  //      重试太少会有不少块放不进去、覆盖率不达标

  for (let i = 0; i < tryCount; i++) {
    // 半径在 0~spawnR 之间线性随机（按需求"x=0 到 x=68 之间的长度为半径"）。
    // 这样做会让靠近圆心的地方稍微密一点 —— 正好，出生点附近更容易看到水。
    const r = Math.random() * spawnR;
    const a = Math.random() * Math.PI * 2;
    const x = center.x + Math.cos(a) * r;
    const z = center.z + Math.sin(a) * r;

    // 不能落在墙里
    if (!isWalkableAt(x, z)) continue;

    const radius = c.puddleMinRadius + Math.random() * (c.puddleMaxRadius - c.puddleMinRadius);

    // 不能和已有的挨上
    let ok = true;
    for (let k = 0; k < placed.length; k++) {
      const p = placed[k];
      const need = p.r + radius + (c.puddleGap || 0);
      const dx = p.x - x;
      const dz = p.z - z;
      if (dx * dx + dz * dz < need * need) { ok = false; break; }
    }
    if (!ok) continue;

    return { x, z, r: radius };
  }
  return null;
}

/** 建积水：以出生点为圆心撒一圈不规则水渍 */
function buildPuddles(scene) {
  const c = R();
  puddleGroup = new THREE.Group();
  puddleGroup.name = 'weather-puddles';

  // 圆心 = 角色出生点（不是地图中心 —— 玩家开局站哪，水就该在附近）
  // ⚠️ 读 currentSpawn（**本局实际**出生点），不是 spawnPoints 候选表 ——
  //    候选表现在有 5 个点，随便取一个会和水洼该在的位置对不上。
  //    （只在"随机撒点"模式（puddleFixedPositions 为空）下才真正起作用；
  //      现在走固定坐标，center 只出现在日志里。）
  const cs = CONFIG.player.currentSpawn
    || (Array.isArray(CONFIG.player.spawnPoints) ? CONFIG.player.spawnPoints[0] : null)
    || [0, 0];
  const center = { x: cs[0], z: cs[1] };

  // 做几张不同的形状，每个积水随机挑一张 + 随机旋转 ——
  // 这样积水的轮廓各不相同，不会看出"同一张贴图复用了 30 次"。
  const variantCount = Math.max(1, c.puddleVariants || 5);
  const textures = [];
  for (let i = 0; i < variantCount; i++) textures.push(makePuddleTexture(i * 977));

  const mats = textures.map((tex) => new THREE.MeshLambertMaterial({
    color: 0xffffff,          // 颜色交给贴图，这里保持白，避免二次着色
    map: tex,
    transparent: true,
    opacity: c.puddleOpacity,
    depthWrite: false         // 半透明面片不写深度，避免互相裁切出硬边
  }));

  const placed = [];
  puddleSpots = [];              // 重建清单（每局重开都会重新摆）
  let failed = 0;

  // ---- 摆放：固定坐标优先 ----
  // config 里给了 puddleFixedPositions 就用它（按需求指定的点位），否则走随机配额。
  //
  // ⚠️ 固定坐标是**直接使用**的：落在墙里也只记录、**不挪位置** ——
  //    坐标是需求给的，代码擅自挪动会让"我给的坐标"和"实际效果"对不上。
  const fixed = c.puddleFixedPositions;
  if (Array.isArray(fixed) && fixed.length > 0) {
    const blocked = [];
    const rnd = () => c.puddleMinRadius + Math.random() * (c.puddleMaxRadius - c.puddleMinRadius);
    for (let i = 0; i < fixed.length; i++) {
      const x = fixed[i][0];
      const z = fixed[i][1];
      if (!isWalkableAt(x, z)) blocked.push(`#${i + 1}(${x}, ${z})`);
      placed.push({ x, z, r: rnd() });
    }
    if (blocked.length) {
      console.warn(`⚠️ 积水的固定坐标里有 ${blocked.length} 个落在墙里/地图外：${blocked.join('、')}（位置没动，可能会被墙挡住）`);
    }
  } else {
    // 随机撒点（配额制）—— 一边放一边累加面积，够了就停
    const circleArea = Math.PI * c.puddleSpawnRadius * c.puddleSpawnRadius;
    const targetArea = circleArea * (c.puddleTargetCoverage || 0.3);
    const maxCount = c.puddleMaxCount || 260;
    let area = 0;
    let tries = 0;
    while (area < targetArea && placed.length < maxCount && tries < maxCount * 6) {
      tries++;
      const s = pickPuddleSpot(center, placed);
      if (!s) { failed++; continue; }
      placed.push(s);
      area += Math.PI * s.r * s.r;
    }
  }

  // ---- 统一创建网格 ----
  for (const s of placed) {
    // 用 PlaneGeometry —— 形状完全由贴图的 alpha 决定，几何体是方的没关系
    const geo = new THREE.PlaneGeometry(s.r * 2, s.r * 2);
    const m = new THREE.Mesh(geo, mats[Math.floor(Math.random() * mats.length)]);
    m.rotation.x = -Math.PI / 2;
    m.rotation.z = Math.random() * Math.PI * 2;   // 随机转一圈，进一步打散重复感
    m.position.set(s.x, heightAt(s.x, s.z) + 0.015, s.z);
    m.renderOrder = 1;
    puddleGroup.add(m);
  }
  // 记下位置清单，给"雨滴落水里 → 涟漪更大"用
  puddleSpots = placed.map((s) => ({ x: s.x, z: s.z, r: s.r }));
  scene.add(puddleGroup);

  if (Array.isArray(fixed) && fixed.length > 0) {
    console.log(`✅ 积水：在 ${placed.length} 个指定坐标生成（半径 ${c.puddleMinRadius}~${c.puddleMaxRadius} 米）`);
  } else {
    const area = placed.reduce((sum, s) => sum + Math.PI * s.r * s.r, 0);
    const circleArea = Math.PI * c.puddleSpawnRadius * c.puddleSpawnRadius;
    const cov = (area / circleArea) * 100;
    const target = (c.puddleTargetCoverage || 0.3) * 100;
    console.log(`✅ 积水：${placed.length} 处，覆盖率 ${cov.toFixed(1)}%（目标 ${target.toFixed(0)}%`
      + `${cov >= target - 0.5 ? '，已达标' : '，**没放满**'}）`
      + ` / 以出生点 (${center.x}, ${center.z}) 为圆心、半径 ${c.puddleSpawnRadius} 米内`
      + (failed ? ` / 有 ${failed} 次因太挤或落在墙里被跳过` : ''));
  }
}

/** 建水波池：预先建好 N 个环，反复复用（运行期不 new 对象） */
function buildRipples(scene) {
  const c = R();
  rippleGroup = new THREE.Group();
  rippleGroup.name = 'weather-ripples';
  ripples = [];

  // 单位半径的圆，用 **LineLoop** 画，不用 RingGeometry。
  //   ⭐ 这是实现"涟漪随扩散减小半径（变细）"的关键：
  //      线的宽度固定在 1 像素，圆越扩越大时线**相对**就越来越细 ——
  //      正是真实涟漪该有的样子。
  //      用 RingGeometry + 均匀 scale 做不到：线宽会跟着半径按比例一起变粗。
  const SEG = 28;
  const pts = [];
  for (let i = 0; i < SEG; i++) {
    const a = (i / SEG) * Math.PI * 2;
    pts.push(Math.cos(a), 0, Math.sin(a));    // 直接建在 XZ 平面上，不用再转
  }
  const sharedGeo = new THREE.BufferGeometry();
  sharedGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

  for (let i = 0; i < c.ripplePool; i++) {
    // 每圈一个独立材质（透明度要各自控制，不能共用）
    const mat = new THREE.LineBasicMaterial({
      color: c.rippleColor,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: true
    });
    const mesh = new THREE.LineLoop(sharedGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 3;
    rippleGroup.add(mesh);
    ripples.push({ mesh, mat, life: 0, maxLife: c.rippleLifeSec, baseR: 1, pending: 0 });
  }
  scene.add(rippleGroup);
}

/** 取一个**已经结束**的槽位；没有空闲的返回 null（绝不抢正在扩散的） */
function takeFreeRipple() {
  const total = ripples.length;
  for (let i = 0; i < total; i++) {
    const idx = (rippleCursor + i) % total;
    if (ripples[idx].life <= 0) {
      rippleCursor = (idx + 1) % total;
      return ripples[idx];
    }
  }
  return null;
}

/** 建湿反光面片：盖在地面上方一层极淡的水光 */
function buildSheen(scene) {
  const c = R();
  const size = CONFIG.scene.mapSize * 1.6;
  const geo = new THREE.PlaneGeometry(size, size);
  const mat = new THREE.MeshBasicMaterial({
    color: c.sheenColor,
    transparent: true,
    opacity: c.sheenOpacity,
    depthWrite: false
  });
  sheen = new THREE.Mesh(geo, mat);
  sheen.rotation.x = -Math.PI / 2;
  sheen.position.y = c.sheenY;
  sheen.renderOrder = 0;
  scene.add(sheen);
}

/**
 * 拆除当前这一整套雨（换天气、且参数不同时调用）。
 *
 * ⚠️ 必须**从场景移除 + dispose 几何体/材质/贴图**，不然切换天气会叠加：
 *    旧雨丝还在场景里（虽然不可见也要遍历），Dispose 漏了就是显存泄漏。
 *    用 Set 去重 —— 涟漪共用一份单位圆几何体、积水共用几份材质/贴图，
 *    逐个 dispose 会重复释放同一个对象（three 里虽然不报错，但没必要）。
 */
function teardownRain(scene) {
  const nuke = (obj) => {
    if (!obj) return;
    scene.remove(obj);
    const geos = new Set();
    const mats = new Set();
    const texs = new Set();
    obj.traverse((o) => {
      if (o.geometry) geos.add(o.geometry);
      const ms = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
      for (const m of ms) {
        mats.add(m);
        if (m.map) texs.add(m.map);
        if (m.alphaMap) texs.add(m.alphaMap);
      }
    });
    geos.forEach((g) => g.dispose());
    texs.forEach((t) => t.dispose());
    mats.forEach((m) => m.dispose());
  };

  nuke(rainLines);   rainLines = null;   rainPosAttr = null;   drops = null;   dropCount = 0;
  nuke(puddleGroup); puddleGroup = null; puddleSpots = [];
  nuke(rippleGroup); rippleGroup = null; ripples = [];        rippleCursor = 0;
  nuke(sheen);       sheen = null;
  elapsed = 0;
  ready = false;
}

/**
 * 建雨系统（幂等）。
 *
 * @param scene
 * @param overrides 可选。要覆盖 CONFIG.weather.rain 的字段（冰雹传的就是它自己的
 *                  hail.rain 子块 —— 只写和暴雨不同的那几项）。
 *                  **不传 = 暴雨那套**。
 *
 * ⚠️ 判断"要不要重建"用的是 overrides 的 JSON 签名（不是对象引用）——
 *    因为每局都会传同一个对象、但值可能被改，JSON 比较最可靠、也最直观。
 */
export function initRain(scene, overrides) {
  const key = overrides ? 'ov:' + JSON.stringify(overrides) : 'default';
  if (ready && activeKey === key) return;

  // 参数变了 → 先拆旧的（暴雨 ↔ 冰雹来回切就是走这条路）
  if (ready) {
    console.log(`♻️ 雨系统：参数变了（${activeKey} → ${key}），拆除重建`);
    teardownRain(scene);
  }

  activeCfg = overrides ? { ...CONFIG.weather.rain, ...overrides } : CONFIG.weather.rain;
  activeKey = key;

  buildRain(scene);
  buildPuddles(scene);
  buildRipples(scene);
  buildSheen(scene);
  ready = true;
  console.log(`✅ 雨系统就绪：雨丝 ${dropCount} 条 / 水波池 ${ripples.length} 个`
    + ` / 积水 ${puddleSpots.length} 块（不透明度 ${activeCfg.puddleOpacity}）`);
}

/** 激活一个水波。
 *  ⚠️ 只在**确实有已结束的槽位**时才放 —— 池子满了就跳过这次。
 *     不能用"游标循环覆盖"的写法：那会把正在扩散的涟漪抢走，
 *     表现是涟漪扩散到一半突然消失（每帧放 4~7 个时尤其明显）。
 *  扫描代价 O(池子大小)=56 次比较，每帧最多扫 7 次，可忽略。 */
/**
 * 这个落点是不是在积水里？
 * 用**圆近似**判定就行 —— 贴图的轮廓虽然是不规则的，但判断"落哪儿"不需要那么精确，
 * 查贴图 alpha 反而是杀鸡用牛刀（每帧几十次采样会卡）。
 *
 * 导出是为了可调试/可验证：这个判定直接影响"水中涟漪放大 1.4 倍"，
 * 出问题时必须能单独验证它，而不是只能看涟漪大小反推。
 */
export function inPuddle(x, z) {
  const k = R().puddleEffectiveRatio || 0.85;
  for (let i = 0; i < puddleSpots.length; i++) {
    const p = puddleSpots[i];
    const dx = x - p.x;
    const dz = z - p.z;
    const rr = p.r * k;
    if (dx * dx + dz * dz <= rr * rr) return true;
  }
  return false;
}

/** 积水位置清单（调试用） */
export function getPuddleSpots() {
  return puddleSpots.slice();
}

/** 调试用：查询某个落点会拿到多大的涟漪倍数 */
export function getRippleScaleAt(x, z) {
  const c = R();
  return inPuddle(x, z) ? (c.rippleInPuddleScale || 1.4) : 1;
}

/**
 * 一次雨滴落地 → 释放**两圈**先后向外扩散的涟漪（第二圈更小、晚一点出现）。
 * 池子里全是正在扩散的圈时，这次就少放甚至不放。
 *
 * [新] 落点在**积水里**时整体放大 `rippleInPuddleScale` 倍（默认 1.4）——
 *      雨滴砸在水面上激起的水花本来就比砸在干地上大，两圈都放大。
 *
 * @returns 实际放出去的圈数（0 / 1 / 2）
 */
function spawnRipple(x, z) {
  const c = R();
  const y = heightAt(x, z) + 0.02;
  let placed = 0;

  const water = inPuddle(x, z);
  const kScale = water ? (c.rippleInPuddleScale || 1.4) : 1;

  const plan = [
    { delay: 0,                                  scale: 1.0 },                          // 第一圈：大
    { delay: c.rippleSecondDelaySec || 0.13,     scale: c.rippleSecondScale || 0.6 }    // 第二圈：小
  ];

  for (const p of plan) {
    const slot = takeFreeRipple();
    if (!slot) continue;
    slot.life = slot.maxLife;
    slot.pending = p.delay;
    slot.baseR = (0.75 + Math.random() * 0.5) * p.scale * kScale;   // 水里 → 乘 1.4
    slot.mesh.position.set(x, y, z);
    slot.mesh.scale.setScalar(0.01);
    slot.mesh.visible = p.delay <= 0;
    slot.mat.opacity = p.delay > 0 ? 0 : c.rippleOpacity;
    placed++;
  }
  return placed;
}

/**
 * 每帧更新。要把镜头位置传进来 —— 雨丝是"跟着镜头走的盒子"，
 * 这样无论玩家跑多远，头顶永远在下雨，而且只用固定数量的雨丝。
 */
export function updateRain(dt, camPos) {
  if (!ready) return;
  const c = R();
  elapsed += dt;

  // ---- 雨丝下落 ----
  const halfXZ = c.areaXZ / 2;
  const arr = rainPosAttr.array;
  let spawned = 0;
  const maxSpawn = c.rippleMaxPerFrame;
  const rippleR2 = c.rippleSpawnRadius * c.rippleSpawnRadius;

  for (let i = 0; i < dropCount; i++) {
    const o = i * 5;
    let y = drops[o + 1] - c.fallSpeed * drops[o + 4] * dt;

    // 世界坐标（相对镜头）
    const wx = camPos.x + drops[o + 0];
    const wz = camPos.z + drops[o + 2];

    if (y < 0) {
      // 落地 → 回收到头顶；顺便在镜头附近激起一个水波
      const dx = wx - camPos.x;
      const dz = wz - camPos.z;
      if (spawned < maxSpawn && dx * dx + dz * dz < rippleR2) {
        spawnRipple(wx, wz);
        spawned++;
      }
      y = c.areaY * (0.85 + Math.random() * 0.3);
      drops[o + 0] = (Math.random() * 2 - 1) * halfXZ;
      drops[o + 2] = (Math.random() * 2 - 1) * halfXZ;
    }
    drops[o + 1] = y;

    // 写两个顶点：上面一个、下面一个（长度 = streakLen × 长度系数）
    const len = c.streakLen * drops[o + 3];
    const v = i * 6;
    arr[v + 0] = camPos.x + drops[o + 0];
    arr[v + 1] = y + len;
    arr[v + 2] = camPos.z + drops[o + 2];

    arr[v + 3] = camPos.x + drops[o + 0];
    arr[v + 4] = y;
    arr[v + 5] = camPos.z + drops[o + 2];
  }
  rainPosAttr.needsUpdate = true;

  // ---- 水波扩散 ----
  for (let i = 0; i < ripples.length; i++) {
    const r = ripples[i];
    if (r.life <= 0) continue;

    // 第二圈有延迟：还没到点就先藏着，不消耗生命周期
    if (r.pending > 0) {
      r.pending -= dt;
      if (r.pending > 0) continue;
      r.mesh.visible = true;                          // 到点了，开始扩散
      r.mat.opacity = c.rippleOpacity;
    }

    r.life -= dt;
    if (r.life <= 0) {
      r.mesh.visible = false;
      r.mat.opacity = 0;
      continue;
    }
    const t = 1 - r.life / r.maxLife;                        // 0 → 1
    // 半径从小到大扩散；线宽固定 1 像素 → 越扩越细（见 buildRipples 的说明）
    const radius = r.baseR * c.rippleRadius * (0.12 + 1.0 * t);
    r.mesh.scale.setScalar(radius);
    r.mat.opacity = c.rippleOpacity * (1 - t) * (1 - t);     // 二次淡出，尾巴干净
  }

  // ---- 湿反光的呼吸（很淡，不容易察觉，但地面会"活"起来） ----
  if (sheen) {
    sheen.material.opacity = c.sheenOpacity * (0.88 + 0.12 * Math.sin(elapsed * 1.7));
  }
}

/** 关闭（换天气 / 回菜单时调） */
export function clearRain() {
  if (!ready) return;
  if (rainLines) rainLines.visible = false;
  if (puddleGroup) puddleGroup.visible = false;
  if (rippleGroup) rippleGroup.visible = false;
  if (sheen) sheen.visible = false;
  for (const r of ripples) { r.life = 0; r.pending = 0; r.mesh.visible = false; r.mat.opacity = 0; }
}

export function setRainVisible(v) {
  if (!ready) return;
  if (rainLines) rainLines.visible = v;
  if (puddleGroup) puddleGroup.visible = v;
  if (rippleGroup) rippleGroup.visible = v;
  if (sheen) sheen.visible = v;
}

/** 调试用快照 */
export function getRainInfo() {
  if (!ready) return { ready: false };
  let alive = 0;
  for (const r of ripples) if (r.life > 0) alive++;
  return {
    ready: true,
    configKey: activeKey,                    // 'default' = 暴雨那套；'ov:...' = 覆盖参数
    streaks: dropCount,
    visible: !!(rainLines && rainLines.visible),
    puddles: puddleGroup ? puddleGroup.children.length : 0,
    ripplesAlive: alive,
    ripplePool: ripples.length,
    puddleOpacity: +activeCfg.puddleOpacity.toFixed(3),
    sheenOpacity: sheen ? +sheen.material.opacity.toFixed(3) : 0
  };
}
