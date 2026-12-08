// ===================== 障碍物系统 =====================
// 规则：
//   · 位置**绝对固定**，星见雅碰它不会让它动一分一毫
//   · 星见雅会被侧面挡住；跳上去可以**踩在顶面**上，走出边缘就会掉下来
//   · 月城柳碰到即撞毁（并因此减速）
//   · 冲刺途中碰到也撞毁
//   · 粉碎后 4 秒在同一位置重生
//   · 位置来源看 config.obstacle.fixedSpots：
//       配了 → 严格按那份坐标表放，**每局都一样**（当前就是这个模式）
//       留空 → 每局重新随机生成

import * as THREE from 'three';
import { createStyleMaterial } from './materials/style-mat.js';
import { CONFIG, MAP_LIMIT } from './config.js';
import { heightAt } from './terrain.js';
import { burstDebris } from './fx.js';

const [W, H, L] = CONFIG.obstacle.size;
const HALF_X = W / 2;
const HALF_Z = L / 2;

// 站在顶面上时允许的判定余量（脚底略低于顶面一点点也算踩住了）
const SUPPORT_EPS = 0.05;

// ---------- 程序化纹理：像素风表情（不依赖任何图片文件）----------
//
// 【图案】一张黄底的脸：两只会眨的眼睛 + 一张微笑的嘴 + 两块腮红。
//   ⚠️ 一律用**整数像素**坐标画。半像素会被抗锯齿抹成灰边，像素风就破了。
//   ⚠️ 左右成对的东西（眼 / 嘴两端 / 腮红）**只算左边**，右边一律用
//      `w - 左 - 宽` 反推。各写一个"看着差不多"的比例会差一格，脸就歪了
//      —— 这个坑上一版真踩过，是靠把贴图打成字符画才看出来的。
//
// 【为什么是两张贴图】长边 3.6 米铺 3 张脸（每张 1.2 米宽）、短边 1.8 米铺 1 张（1.8 米宽）。
//   两张脸宽度不同 → 共用一张图必然有一边被拉伸变形。所以各画一张，
//   每张的分辨率按"自己那张脸的物理尺寸 × pixelsPerMeter"算
//   → 两张脸上的**像素大小和器官尺寸完全一致**，只是短边那张两边留白更多。
//
// 【为什么五官用"米"定义】见 config.obstacle 那段注释。

// 每张贴图竖着排 2 帧：canvas 下半 = 睁眼、上半 = 闭眼，靠 offset.y 选帧（见 updateBlink）
const BLINK_OPEN_V = 0;
const BLINK_SHUT_V = 0.5;

let texLong = null;          // 长边（±Z 面，3.6 米）用
let texShort = null;         // 短边（±X 面，1.8 米）用
let blinkTimer = 0;
let eyesShut = false;

/** 0xRRGGBB → '#rrggbb'（canvas 的 fillStyle 只认字符串） */
function hexColor(v) {
  return '#' + v.toString(16).padStart(6, '0');
}

/**
 * 画一张脸。
 * @param g    canvas 2d 上下文
 * @param w    这一帧的宽（像素，**偶数**）
 * @param h    这一帧的高（像素）
 * @param oy   这一帧在 canvas 里的顶部 y（像素）
 * @param shut true = 闭眼
 */
function drawFace(g, w, h, oy, shut) {
  const O = CONFIG.obstacle;
  const P = O.pixelsPerMeter;
  /** 米 → 像素（至少 1 像素，否则小尺寸下器官会整个消失） */
  const m2px = (v) => Math.max(1, Math.round(v * P));

  /** 照"左边缘 + 上边缘"落一块整数像素 */
  const put = (x, y, ww, hh, color) => {
    if (color == null) return;
    g.fillStyle = hexColor(color);
    g.fillRect(x, oy + y, ww, hh);
  };

  put(0, 0, w, h, O.faceColor);                 // 脸的底色铺满

  // ---- 眼睛 ----
  // w 是偶数 → 中轴落在"两个像素之间"，Math.round(w/2) 就是靠右那一格，
  // 用它当基准再减半宽，左右两份才能严格镜像。
  const axis = Math.round(w / 2);
  const eyeSize = m2px(O.eyeSizeM);
  const eyeDx = Math.round(O.eyeOffsetXM * P);
  const eyeCy = Math.round(O.eyeOffsetYM * P);
  const eyeX = axis - eyeDx - (eyeSize >> 1);                 // 左眼左边缘
  // 闭眼 = 压成 1 像素高的横线，位置仍在眼睛的垂直中心
  const eyeY = shut ? eyeCy : eyeCy - (eyeSize >> 1);
  const eyeH = shut ? 1 : eyeSize;
  put(eyeX, eyeY, eyeSize, eyeH, O.featureColor);                       // 左眼
  put(w - eyeX - eyeSize, eyeY, eyeSize, eyeH, O.featureColor);         // 右眼（镜像）

  // ---- 嘴：两端各一格 + 中间一条 → 合起来是个 ⌣ ----
  const mouthW = m2px(O.mouthWidthM);
  const dot = Math.max(1, Math.round(mouthW * 0.18));         // 端点方块边长
  const mouthY = Math.round(O.mouthYM * P);
  const endX = axis - (mouthW >> 1);                          // 左端点的左边缘
  put(endX, mouthY - dot, dot, dot, O.featureColor);                    // 左端（抬高）
  put(w - endX - dot, mouthY - dot, dot, dot, O.featureColor);          // 右端（镜像）
  put(endX + dot, mouthY, mouthW - 2 * dot, dot, O.featureColor);       // 中段横线

  // ---- 腮红（可选）----
  const blushSize = m2px(O.blushSizeM);
  const blushDx = Math.round(O.blushOffsetXM * P);
  const blushX = axis - blushDx - (blushSize >> 1);
  const blushY = Math.round(O.blushYM * P) - (blushSize >> 1);
  put(blushX, blushY, blushSize, blushSize, O.blushColor);              // 左腮红
  put(w - blushX - blushSize, blushY, blushSize, blushSize, O.blushColor); // 右腮红（镜像）
}

/**
 * 建一张脸的贴图：竖着排 2 帧（canvas 下半 = 睁眼 / 上半 = 闭眼）。
 * @param faceW 这张脸在**世界里**的宽度（米）—— 长边脸 1.2 米、短边脸 1.8 米
 */
function buildFaceTexture(faceW) {
  const O = CONFIG.obstacle;
  const P = O.pixelsPerMeter;
  // ⚠️ 宽取偶数：中轴落在两像素之间，左右镜像关系才干净（见 drawFace 里的 axis）
  const w = Math.max(2, Math.round((faceW * P) / 2) * 2);
  const h = Math.max(2, Math.round(H * P));        // 一帧的高度 = 障碍物高度（1 米）

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h * 2;                           // 上半闭眼 + 下半睁眼
  const g = canvas.getContext('2d');

  // ⚠️ CanvasTexture 默认 flipY = true → canvas 的"上"对应 v = 1。
  //   所以画在上半（oy = 0）的那帧，采样区间是 v ∈ [0.5, 1]。
  drawFace(g, w, h, 0, true);                      // canvas 上半 → v 0.5~1 → 闭眼帧
  drawFace(g, w, h, h, false);                     // canvas 下半 → v 0..0.5 → 睁眼帧

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  // u 方向要平铺（长边 3 张脸）；v 方向**绝对不能平铺** —— 它只取半张图（一帧）
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  // ⚠️ 这三个就是"像素风"的开关，缺一个都会糊：
  tex.magFilter = THREE.NearestFilter;                 // 放大不插值 → 硬像素块
  tex.minFilter = THREE.NearestMipmapNearestFilter;    // 缩小走 mipmap 压闪烁，层间也不插值
  tex.generateMipmaps = true;
  tex.anisotropy = 1;                                  // 各向异性会把斜看的像素糊掉，必须关
  tex.offset.y = BLINK_OPEN_V;                         // 默认睁眼
  return tex;
}

function buildTextures() {
  if (texLong) return;
  const O = CONFIG.obstacle;
  // ±Z（长边）面宽 W，铺 facesLong 张 → 每张脸 W / facesLong 米
  texLong = buildFaceTexture(W / (O.facesLong || 1));
  // ±X（短边）面宽 L，铺 facesShort 张 → 每张脸 L / facesShort 米
  texShort = buildFaceTexture(L / (O.facesShort || 1));
}

/**
 * 眨眼。每隔 blinkIntervalSec 秒眨一次。
 *
 * 做法：每张贴图竖着排了 2 帧（下半睁眼 / 上半闭眼），
 *   只要把 tex.offset.y 在 0 / 0.5 之间切一下就能换帧 —— 改的只是一个浮点数，
 *   **不换贴图、不换材质**（换 material.map 会让 three 重走一遍 program 判断；
 *   而用 u 方向选帧更不行：u 是平铺方向，改 offset.x 会让相邻的脸显示不同的帧）。
 */
function updateBlink(dt) {
  if (!texLong || !texShort) return;
  const O = CONFIG.obstacle;
  const interval = O.blinkIntervalSec;
  if (!interval || interval <= 0) return;

  blinkTimer += dt;
  // 闭眼时长不许超过半个周期，否则一直闭着眼
  const close = Math.min(O.blinkCloseSec || 0, interval * 0.5);
  // 让"闭眼"落在每个周期的**末尾** → 相邻两次眨眼的间隔正好是 interval
  const shut = (blinkTimer % interval) >= interval - close;
  if (shut === eyesShut) return;      // 状态没变就别动，省掉无谓的赋值
  eyesShut = shut;
  const off = shut ? BLINK_SHUT_V : BLINK_OPEN_V;
  texLong.offset.y = off;
  texShort.offset.y = off;
}

/**
 * 按"几张脸"重排 UV。这一步保证：
 *   ① 长边正好 3 张脸、短边正好 1 张脸，**都不残缺**（UV 跨度是整数）
 *   ② 顶/底面跳过 —— 它们走纯色材质，根本不读 UV
 *   ③ v 方向只取贴图的**一半**（另一半是闭眼帧），眨眼就靠 offset.y 选帧
 *
 * ⚠️ BoxGeometry 的顶点/UV 顺序是固定的 6 组 × 4 个：
 *      [0] +X 右 ｜ [1] −X 左 ｜ [2] +Y 顶 ｜ [3] −Y 底 ｜ [4] +Z 前 ｜ [5] −Z 后
 *    每个面内的 4 个 uv 分别是 (0,1) (1,1) (0,0) (1,0)，取值范围都是 0..1，
 *    所以 u 直接乘"这个面铺几张脸"就是正确的平铺倍数。
 *
 * ⚠️ 哪个面是长边：±X 面的宽度是 Z 方向的 L（1.8 = 短边），
 *    ±Z 面的宽度是 X 方向的 W（3.6 = 长边）。
 */
function applyFaceUV(geo) {
  const O = CONFIG.obstacle;
  const nLong = O.facesLong || 1;
  const nShort = O.facesShort || 1;
  const nV = 0.5;                      // 一帧占贴图高度的一半
  const scaleU = [nShort, nShort, 0, 0, nLong, nLong];
  const uv = geo.attributes.uv;
  for (let f = 0; f < 6; f++) {
    if (scaleU[f] === 0) continue;     // 顶 / 底：交给纯色材质
    for (let k = 0; k < 4; k++) {
      const i = f * 4 + k;
      uv.setXY(i, uv.getX(i) * scaleU[f], uv.getY(i) * nV);
    }
  }
  uv.needsUpdate = true;
}

let GEO = null;
let MAT = null;

function getGeometryAndMaterial() {
  if (!GEO) {
    GEO = new THREE.BoxGeometry(W, H, L);
    applyFaceUV(GEO);
    buildTextures();

    // 两个侧面材质：贴图本身已经是目标色，材质颜色必须留白 ——
    //   勾了 map 之后 color 与贴图是**相乘**关系，再给一次同色会二次染色、整体发暗。
    // [阶段 3.5] 换成自研材质，和地图用同一套光照
    const longMat = createStyleMaterial({ color: 0xffffff, map: texLong });
    const shortMat = createStyleMaterial({ color: 0xffffff, map: texShort });
    // 顶 + 底：**只上色、不画图案**（需求）。底面坐在地上根本看不见，一起给它，
    //   省得再为"底面用哪个"写判断。
    const capMat = createStyleMaterial({ color: CONFIG.obstacle.topColor });

    // ⚠️ 顺序必须严格对应 BoxGeometry 的 6 个 group：[+X, −X, +Y 顶, −Y 底, +Z, −Z]
    //   ±X 面（0 / 1）宽度是 L=1.8 → **短边** → shortMat
    //   ±Z 面（4 / 5）宽度是 W=3.6 → **长边** → longMat
    //
    // ⚠️ 代价说明（换成数组不是免费的）：
    //   用**单材质**时，整个 Box 是 **1 次 draw call** —— three 一次画完 36 个索引。
    //   换成材质数组后，WebGLRenderer.projectObject 里走 `Array.isArray(material)` 那条分支，
    //   会**按 geometry.groups 逐个推入渲染列表** → **6 次**。
    //   18 个障碍物：18 → 108 次（方向光的阴影贴图那遍还会再来一次，合计约 216）。
    //   这个量级对现代 GPU 不算事，所以为了"长边/短边各一张脸 + 顶面纯色"付这个代价是划算的。
    MAT = [shortMat, shortMat, capMat, capMat, longMat, longMat];
  }
  return { GEO, MAT };
}

// [联机] 障碍物被撞碎时通知外部（别人那边也要碎）
let onObstacleBreak = null;
export function setObstacleBreakHandler(fn) { onObstacleBreak = fn; }

/** @type {{ mesh: THREE.Mesh, x: number, z: number, respawn: number }[]} */
let obstacles = [];

// ---------- 几何工具 ----------

/** 圆（XZ 平面）与矩形的最近点距离平方。hw/hl 是矩形半宽/半长（支持半尺寸障碍物）*/
function distanceSqToBox(px, pz, cx, cz, hw = HALF_X, hl = HALF_Z) {
  const nx = Math.max(cx - hw, Math.min(px, cx + hw));
  const nz = Math.max(cz - hl, Math.min(pz, cz + hl));
  const dx = px - nx;
  const dz = pz - nz;
  return dx * dx + dz * dz;
}

/** 点是否落在矩形的 XZ 投影内 */
function pointInBox(px, pz, cx, cz, hw = HALF_X, hl = HALF_Z) {
  return px >= cx - hw && px <= cx + hw && pz >= cz - hl && pz <= cz + hl;
}

/**
 * 把圆推出矩形。返回是否发生了碰撞。
 * 圆心落在矩形内部的情况也处理了（沿穿透最浅的那一面推出去）。
 * 注意：这里只动 pos（角色的位置），**从不修改障碍物本身**。
 */
function pushOutOfBox(pos, radius, cx, cz, hw = HALF_X, hl = HALF_Z) {
  const nx = Math.max(cx - hw, Math.min(pos.x, cx + hw));
  const nz = Math.max(cz - hl, Math.min(pos.z, cz + hl));
  const dx = pos.x - nx;
  const dz = pos.z - nz;
  const distSq = dx * dx + dz * dz;

  if (distSq > 1e-8) {
    if (distSq >= radius * radius) return false;
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    pos.x += (dx / dist) * push;
    pos.z += (dz / dist) * push;
    return true;
  }

  // 圆心在矩形内部
  const overlapX = hw + radius - Math.abs(pos.x - cx);
  const overlapZ = hl + radius - Math.abs(pos.z - cz);
  if (overlapX < overlapZ) {
    pos.x += (pos.x >= cx ? 1 : -1) * overlapX;
  } else {
    pos.z += (pos.z >= cz ? 1 : -1) * overlapZ;
  }
  return true;
}

// ---------- 生成 ----------

function randomPosition(placed) {
  const O = CONFIG.obstacle;
  const limit = MAP_LIMIT - Math.max(HALF_X, HALF_Z);
  const minDist = Math.max(O.minSpacing, W, L);

  for (let attempt = 0; attempt < 80; attempt++) {
    const x = (Math.random() - 0.5) * limit * 2;
    const z = (Math.random() - 0.5) * limit * 2;

    if (Math.hypot(x, z) < O.keepClearRadius) continue;                  // 别堵出生点
    if (placed.some((p) => Math.hypot(p.x - x, p.z - z) < minDist)) continue;  // 别挤在一起
    return { x, z };
  }
  return null;   // 实在放不下就少放一个，不硬塞
}

export function initObstacles(scene) {
  obstacles.forEach((o) => scene.remove(o.mesh));
  obstacles = [];

  const { GEO: geo, MAT: mat } = getGeometryAndMaterial();

  // 放一个障碍物。baseY 缓存下来 —— 地面支撑查询和"跳过去"判定每帧都要用，
  // 不能每帧去查地形。
  const place = (x, z) => {
    const baseY = heightAt(x, z);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, baseY + H / 2, z);   // 只在这里设置一次，之后永不变动
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    obstacles.push({ mesh, x, z, baseY, respawn: 0, hw: HALF_X, hl: HALF_Z, h: H });
  };

  // ---- 固定位置优先 ----
  // config 里填了 fixedSpots 就严格按那套坐标放，**不再随机**；
  // 重开一局也还是这同一批位置（resetObstacles 会再走一遍这里）。
  const fixed = CONFIG.obstacle.fixedSpots;
  if (Array.isArray(fixed) && fixed.length > 0) {
    for (const spot of fixed) {
      const x = Array.isArray(spot) ? spot[0] : spot.x;
      const z = Array.isArray(spot) ? spot[1] : spot.z;
      if (typeof x === 'number' && typeof z === 'number') place(x, z);
    }
    console.log(`✅ 障碍物 ${obstacles.length} 个（固定位置，${W}×${H}×${L} 米，高 ${H} 米 < 跳跃高度 1.36 米，可站上去）`);
    return;
  }

  // ---- 没配固定位置 → 沿用随机生成 ----
  for (let i = 0; i < CONFIG.obstacle.count; i++) {
    const spot = randomPosition(obstacles);
    if (!spot) continue;
    place(spot.x, spot.z);
  }

  console.log(`✅ 障碍物 ${obstacles.length} 个（随机位置，${W}×${H}×${L} 米，高 ${H} 米 < 跳跃高度 1.36 米，可站上去）`);
}

/**
 * 【增益 10】在指定位置生成一个**临时**障碍物（地图自带障碍物的 1/2 大小）。
 *
 * 规则（按需求）：
 *   · 尺寸 = 地图障碍物的 1/2（长宽高都减半）
 *   · 效果和普通障碍物完全一样：能挡人、能被撞碎、能站上去
 *   · 敌人碰到 → 被破坏 + 短暂降低敌人移速（复用 breakObstacle + applySpeedPenalty）
 *   · lifeSec 内没被破坏就自己消失
 *   · **放的时候和已有障碍物重叠 → 把已存在的那个破坏掉**（而不是放弃生成）
 *
 * @param {THREE.Scene} scene
 * @param {number} x
 * @param {number} z
 * @param {number} lifeSec
 * @param {number} scale 相对地图障碍物的尺寸比例，默认 0.5
 * @returns {boolean}
 */
export function spawnTempObstacle(scene, x, z, lifeSec, scale = 0.5, rotY = 0) {
  if (!scene) return false;
  sceneForFx = scene;

  const sw = W * scale, sh = H * scale, sl = L * scale;
  const hw = sw / 2, hl = sl / 2;

  // ⭐ 重叠检查：和已有障碍物重叠就**破坏掉那个**（不是跳过生成）
  for (let i = obstacles.length - 1; i >= 0; i--) {
    const o = obstacles[i];
    if (o.respawn > 0) continue;
    const ohw = o.hw ?? HALF_X, ohl = o.hl ?? HALF_Z;
    // 两个矩形相交？
    if (Math.abs(o.x - x) < hw + ohw && Math.abs(o.z - z) < hl + ohl) {
      if (o.ttl != null) {
        // 临时障碍物：直接移除（带特效）
        removeTempObstacle(i);
      } else {
        breakObstacle(o);     // 地图自带：走正常的"撞碎"流程（会自己重生）
      }
      console.log('[障碍物] 和已有障碍物重叠 → 破坏旧的');
    }
  }

  const baseY = heightAt(x, z);
  const mesh = new THREE.Mesh(
    scale === 1 ? getGeometryAndMaterial().GEO : new THREE.BoxGeometry(sw, sh, sl),
    getGeometryAndMaterial().MAT
  );
  if (scale !== 1) applyFaceUV(mesh.geometry);
  mesh.position.set(x, baseY + sh / 2, z);
  // [新] 朝向：绕 Y 轴转 rotY。不转的话不管玩家朝哪儿，长边永远贴世界 X 轴。
  mesh.rotation.y = rotY;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  // 旋转接近 90°/270° 时，AABB 的半宽半长互换（重叠检查用的是轴对齐矩形）
  const c = Math.abs(Math.cos(rotY));
  const sn = Math.abs(Math.sin(rotY));
  const ehw = hw * c + hl * sn;
  const ehl = hw * sn + hl * c;

  obstacles.push({
    mesh, x, z, baseY, respawn: 0,
    ttl: lifeSec, scene,
    hw: ehw, hl: ehl, h: sh,
    temp: true
  });
  return true;
}

/**
 * 移除一个技能障碍物（带碎裂特效）。
 * 无论它是"7 秒到期"、"被地图障碍物重生挤掉"、还是"放的时候被别人顶掉"，
 * 都走这一个出口 —— 保证**一定有破坏特效**。
 */
function removeTempObstacle(idx) {
  const t = obstacles[idx];
  if (!t) return;
  // 特效位置：障碍物中心（y 用 mesh 的实际高度，半尺寸也对）
  burstDebris(t.scene ?? sceneForFx, t.x, t.mesh.position.y, t.z);
  if (t.scene) t.scene.remove(t.mesh);
  obstacles.splice(idx, 1);
}

/** 场景引用（spawnTempObstacle 时记下来，供 removeTempObstacle 用） */
let sceneForFx = null;

/** 重开一局：全部恢复可见，并**重新随机位置** */
/** [联机] 远端撞碎了某个障碍物 —— 按位置找出来碎掉（不广播） */
export function breakObstacleAt(x, z) {
  for (const o of obstacles) {
    if (o.respawn > 0) continue;
    if (Math.abs(o.x - x) > 0.5 || Math.abs(o.z - z) > 0.5) continue;
    breakObstacle(o, true);
    return true;
  }
  return false;
}

export function resetObstacles(scene) {
  initObstacles(scene);
}

/** 推进重生计时 + 眨眼动画 */
export function updateObstacles(dt) {
  updateBlink(dt);
  for (let i = obstacles.length - 1; i >= 0; i--) {
    const o = obstacles[i];

    // [新] 临时障碍物（增益 10）：到点消失，**播碎裂特效**
    if (o.ttl != null) {
      o.ttl -= dt;
      if (o.ttl <= 0) {
        removeTempObstacle(i);
        continue;
      }
    }

    if (o.respawn > 0) {
      o.respawn -= dt;
      if (o.respawn <= 0) {
        // [新] 地图障碍物重生前：如果它的范围内有**技能障碍物（临时）**，先把那些拆掉。
        //   否则两个障碍物会重叠在一起（视觉上穿模，碰撞也乱）。
        const ohw = o.hw ?? HALF_X, ohl = o.hl ?? HALF_Z;
        for (let j = obstacles.length - 1; j >= 0; j--) {
          const t = obstacles[j];
          if (t === o || t.ttl == null) continue;    // 只处理技能障碍物
          const thw = t.hw ?? HALF_X, thl = t.hl ?? HALF_Z;
          if (Math.abs(t.x - o.x) < ohw + thw && Math.abs(t.z - o.z) < ohl + thl) {
            removeTempObstacle(j);
            console.log('[障碍物] 地图障碍物重生，拆掉了重叠的技能障碍物');
          }
        }
        o.respawn = 0;
        o.mesh.visible = true;
      }
    }
  }
}

function breakObstacle(o, fromRemote = false) {
  o.mesh.visible = false;
  // 本地撞碎 → 广播；远端触发的不要再发回去（避免回环）
  if (!fromRemote && onObstacleBreak && o.ttl == null) {
    onObstacleBreak({ x: o.x, z: o.z });
  }
  if (o.ttl != null) {
    // ⚠️ 技能障碍物**不重生** —— 它有自己的 ttl（7 秒后彻底消失）。
    //   如果这里也设 respawn=4，它会在 6 秒时"活过来"一次，很违和。
    o.respawn = 0;
    o.ttl = Math.min(o.ttl, 0.01);   // 下一帧就被 removeTempObstacle 收走（带特效）
    return;
  }
  o.respawn = CONFIG.obstacle.respawnSec;
  // 注意：只改 visible 和计时，**x / z / mesh.position 一律不动**
}

// ---------- 查询 ----------

/**
 * 某个位置脚下的支撑面高度（**绝对高度**，米）。
 * 有地形之后不再只有"地面 0 / 障碍物顶面 H"两种可能：
 *   基础支撑面 = heightAt(x, z)（地形起伏）
 *   站在障碍物上时 = 该障碍物的 baseY + H
 * @param feetY 当前脚底高度 —— 只有"脚底附近或以下"的顶面才算支撑，
 *              否则从障碍物旁边经过时会被误判成站在它上面。
 */
export function getSupportHeight(x, z, feetY) {
  let best = heightAt(x, z);

  for (const o of obstacles) {
    if (o.respawn > 0) continue;
    if (!pointInBox(x, z, o.x, o.z, o.hw ?? HALF_X, o.hl ?? HALF_Z)) continue;
    const top = o.baseY + (o.h ?? H);
    if (top > best && top <= feetY + SUPPORT_EPS) best = top;
  }

  return best;
}

/**
 * 用于生成道具：这个圆形区域是否和障碍物重叠。
 * @param includeBroken 是否把"暂时碎掉、4 秒后会原地重生"的也算进去。
 *                      生成蜜瓜时要用 true —— 否则蜜瓜会正好长在重生点上，
 *                      4 秒后障碍物复原，蜜瓜就嵌进障碍物里了。
 */
export function isAreaBlocked(x, z, radius, includeBroken = false) {
  for (const o of obstacles) {
    if (!includeBroken && o.respawn > 0) continue;
    if (distanceSqToBox(x, z, o.x, o.z, o.hw ?? HALF_X, o.hl ?? HALF_Z) < radius * radius) return true;
  }
  return false;
}

// ---------- 碰撞 ----------

/**
 * 星见雅与障碍物的侧面碰撞。
 * @param feetY 脚底高度
 * 判据从"脚底 ≥ H"改成**"脚底 ≥ 这个障碍物自己的顶面(baseY + H)"** ——
 * 有地形起伏之后每个障碍物顶面高度都不一样，不能再用一个全局的 H 一刀切。
 * @returns 是否被挡住
 */
export function resolvePlayerObstacles(position, radius, feetY) {
  let hit = false;

  for (const o of obstacles) {
    if (o.respawn > 0) continue;
    if (feetY >= o.baseY + (o.h ?? H)) continue;   // 已经不低于它的顶面 → 跳上去了 / 正站在上面
    if (pushOutOfBox(position, radius, o.x, o.z, o.hw ?? HALF_X, o.hl ?? HALF_Z)) hit = true;
  }
  return hit;
}

/**
 * 把半径范围内立着的障碍物全部撞毁。
 * @returns 被撞毁的位置数组（调用方据此播碎裂特效）
 */
export function breakObstaclesAt(position, radius) {
  const broken = [];

  for (const o of obstacles) {
    if (o.respawn > 0) continue;
    if (distanceSqToBox(position.x, position.z, o.x, o.z, o.hw ?? HALF_X, o.hl ?? HALF_Z) < radius * radius) {
      const isTemp = o.ttl != null;
      breakObstacle(o);
      // [修] 原来写的是 y: H / 2 —— 那是**相对高度**，少了 baseY。
      //   3D 地图模式下 heightAt() 基本恒为 0，两个值凑巧一样，所以看不出来；
      //   但一旦换回程序化地形（有起伏），碎片就会浮空或埋进地里。
      // ⚠️ 技能障碍物的特效由 removeTempObstacle 播（用实际 mesh 高度），
      //   这里不再返回位置，否则会**双重特效**。
      //   但仍然返回一个占位（供调用方统计"撞碎几个"用于减速），只是 main.js 不播特效。
      broken.push({ x: o.x, y: o.baseY + (o.h ?? H) / 2, z: o.z, temp: isTemp });
    }
  }

  return broken;
}

/** 调试/测试用：当前还立着的数量 */
export function aliveObstacleCount() {
  return obstacles.filter((o) => o.respawn <= 0).length;
}

/** 调试/测试用：全部障碍物的位置与状态快照（只读副本） */
export function getObstacleSnapshot() {
  return obstacles.map((o) => {
    const h = o.h ?? H;                  // ⚠️ 技能障碍物是半高，不能用全局 H
    const hw = o.hw ?? HALF_X;
    const hl = o.hl ?? HALF_Z;
    return {
      x: o.x,
      z: o.z,
      baseY: o.baseY,                    // 所在位置的地形高度
      topY: o.baseY + h,                 // 顶面绝对高度（跳过去的判据）
      meshY: o.mesh.position.y,
      alive: o.respawn <= 0,
      respawn: o.respawn,
      // [新] 供积雪铺面用：技能障碍物比地图障碍物小一半，雪块也要跟着缩
      halfW: hw,
      halfL: hl,
      h,
      temp: o.ttl != null
    };
  });
}

/** 同步给碰撞判定的尺寸信息 */
export const OBSTACLE_SIZE = { W, H, L };
