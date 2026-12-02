// ===================== 天空元素：云 / 太阳 / 月亮 / 星星 =====================
//
// **不用天空球**（模型自带的已隐藏，自建的也去掉）。
// 改为在"天上"直接摆放独立物体：
//   · 云：20 米高的一批水平平面，缓慢漂移
//   · 太阳：Sprite（200 米外，直径约 10 米 ≈ 3° 视角）
//   · 月亮：Sprite（直径约 6 米 ≈ 1.7°）
//   · 星星：Points（半径 200 的半球）
//
// 天空底色由天气系统管（scene.background），这里只加"天上的东西"。

import * as THREE from 'three';

const CLOUD_HEIGHT = 100;     // [改] 20 → 100：高度上升 5 倍
const CLOUD_DRIFT_SPEED = 1.2;  // 云整体漂移速度（米/秒）
const BODY_RADIUS = 200;      // 日月星的摆放半径（< camera.far 400）

let root = null;
let sunSprite = null;
let sunHalo = null;
let moonSprite = null;
let starPoints = null;
let clouds = [];
let cloudMesh = null;

// ---------------------------------------------------------------- Canvas 贴图

function makeGlowTexture(size, stops) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [pos, color] of stops) grad.addColorStop(pos, color);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 生成一朵云的贴图（每次调用形状都不同）。
 *
 * ⚠️ 不能用"一堆径向渐变圆叠起来"——那种画法边缘全是软的，看起来像雾。
 *    这里用**实心圆堆出硬边轮廓**，再整体上色：
 *
 *   ① 轮廓：底部一排大圆（云底）+ 上层逐渐变小变窄的凸起 + 边缘小絮
 *   ② 上色：source-in 用垂直渐变填充 —— 顶部纯白、底部灰蓝
 *   ③ 背光：右上到左下叠一层冷灰
 *   ④ 云底：额外压一道阴影（积云底部是平的且暗）
 */
function makeCloudTexture(size = 1536) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.clearRect(0, 0, size, size);

  const cx = size / 2;
  const baseY = size * 0.78;

  const blobs = [];

  // ①-1 云底：一排大圆
  const baseN = 6 + Math.floor(Math.random() * 3);
  for (let i = 0; i < baseN; i++) {
    const t = i / (baseN - 1) - 0.5;
    const r = size * (0.070 + Math.random() * 0.028);
    blobs.push({
      x: cx + t * size * 0.56 + (Math.random() - 0.5) * size * 0.02,
      y: baseY - r * 0.5,
      r
    });
  }

  // ①-2 上层凸起：越靠上越小
  const upN = 16 + Math.floor(Math.random() * 8);
  for (let i = 0; i < upN; i++) {
    const t = Math.random();
    const narrow = 1 - t * 0.34;
    const r = size * (0.030 + Math.random() * 0.055) * (1 - t * 0.22);
    blobs.push({
      x: cx + (Math.random() - 0.5) * size * 0.56 * narrow,
      y: baseY - size * 0.085 - t * size * 0.40,
      r
    });
  }

  // ①-3 边缘小絮：打碎轮廓
  const fuzzN = 26 + Math.floor(Math.random() * 14);
  for (let i = 0; i < fuzzN; i++) {
    const a = Math.random() * Math.PI;
    const d = size * (0.20 + Math.random() * 0.14);
    const r = size * (0.012 + Math.random() * 0.020);
    blobs.push({
      x: cx + Math.cos(a) * d,
      y: baseY - size * 0.14 - Math.sin(a) * d * 0.62,
      r
    });
  }

  // 画实心白轮廓
  g.fillStyle = '#ffffff';
  for (const b of blobs) {
    g.beginPath();
    g.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    g.fill();
  }

  // ② 上色
  const grad = g.createLinearGradient(0, baseY - size * 0.52, 0, baseY);
  grad.addColorStop(0.00, '#ffffff');
  grad.addColorStop(0.38, '#f8fbfe');
  grad.addColorStop(0.68, '#e6eef7');
  grad.addColorStop(0.88, '#cfdceb');
  grad.addColorStop(1.00, '#b9cade');
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);

  // ③ 背光面
  const shade = g.createLinearGradient(size * 0.22, size * 0.18, size * 0.82, size * 0.88);
  shade.addColorStop(0, 'rgba(148,176,208,0)');
  shade.addColorStop(1, 'rgba(148,176,208,0.38)');
  g.fillStyle = shade;
  g.fillRect(0, 0, size, size);

  // ④ 云底阴影
  const bottom = g.createLinearGradient(0, baseY - size * 0.13, 0, baseY + size * 0.01);
  bottom.addColorStop(0, 'rgba(132,158,192,0)');
  bottom.addColorStop(1, 'rgba(132,158,192,0.55)');
  g.fillStyle = bottom;
  g.fillRect(0, baseY - size * 0.13, size, size * 0.15);

  // 底部压平
  const cut = g.createLinearGradient(0, baseY - size * 0.03, 0, baseY + size * 0.02);
  cut.addColorStop(0, 'rgba(0,0,0,0)');
  cut.addColorStop(1, 'rgba(0,0,0,1)');
  g.globalCompositeOperation = 'destination-out';
  g.fillStyle = cut;
  g.fillRect(0, baseY - size * 0.03, size, size * 0.5);

  // 四边淡出
  const edge = g.createRadialGradient(
    cx, baseY - size * 0.18, size * 0.14,
    cx, baseY - size * 0.18, size * 0.50
  );
  edge.addColorStop(0, 'rgba(0,0,0,0)');
  edge.addColorStop(1, 'rgba(0,0,0,1)');
  g.fillStyle = edge;
  g.fillRect(0, 0, size, size);

  g.globalCompositeOperation = 'source-over';

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 月亮：圆盘 + 环形山 */
function makeMoonTexture(size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const R = size * 0.4;
  const cx = size / 2, cy = size / 2;

  const body = g.createRadialGradient(cx - R * 0.22, cy - R * 0.22, R * 0.08, cx, cy, R);
  body.addColorStop(0, '#fdfcf6');
  body.addColorStop(0.7, '#efeadd');
  body.addColorStop(1, '#d5cfbd');
  g.fillStyle = body;
  g.beginPath();
  g.arc(cx, cy, R, 0, Math.PI * 2);
  g.fill();

  for (let i = 0; i < 24; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.sqrt(Math.random()) * R * 0.8;
    const x = cx + Math.cos(a) * d;
    const y = cy + Math.sin(a) * d;
    const rr = R * (0.035 + Math.random() * 0.1);
    const grad = g.createRadialGradient(x, y, 0, x, y, rr);
    grad.addColorStop(0, 'rgba(148,142,126,0.42)');
    grad.addColorStop(0.7, 'rgba(168,162,146,0.16)');
    grad.addColorStop(1, 'rgba(180,174,158,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(x, y, rr, 0, Math.PI * 2);
    g.fill();
  }

  const halo = g.createRadialGradient(cx, cy, R * 0.88, cx, cy, size * 0.5);
  halo.addColorStop(0, 'rgba(255,253,238,0.45)');
  halo.addColorStop(0.4, 'rgba(215,228,255,0.09)');
  halo.addColorStop(1, 'rgba(200,215,255,0)');
  g.fillStyle = halo;
  g.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 星点 */
function makeStarTexture(size = 64) {
  return makeGlowTexture(size, [
    [0, 'rgba(255,255,255,1)'],
    [0.2, 'rgba(255,255,255,0.75)'],
    [0.5, 'rgba(210,225,255,0.2)'],
    [1, 'rgba(190,210,255,0)']
  ]);
}

// ---------------------------------------------------------------- 构建

export function initSky(scene) {
  if (root) return root;

  root = new THREE.Group();
  root.name = 'skyRoot';
  scene.add(root);

  // ---- 云 ----
  //   ① 每朵独立贴图（形状各不相同），1536²
  //   ② 3×3 网格、中心留空 —— 保证互不重叠，同时头顶正中不挡视野
  //   ③ 云宽 90~130 米，中心距 150 米，抖动 ±10 → 最小间距 130 = 云宽，刚好不重叠
  const GRID_SPACING = 150;
  const cells = [];
  for (let gx = -1; gx <= 1; gx++) {
    for (let gz = -1; gz <= 1; gz++) {
      if (gx === 0 && gz === 0) continue;
      cells.push([gx * GRID_SPACING, gz * GRID_SPACING]);
    }
  }

  // ---- 云：3D 球群 ----
  //   每朵云由 30 个低多边形球堆成，椭球分布。
  //   ⚠️ 用 MeshLambertMaterial 而不是 Basic —— 要吃到场景里的太阳光，
  //      球体才有明确的上亮下暗，看起来是**立体的云**而不是贴图。
  //   全部合并进一个 InstancedMesh：8 朵 × 30 = 240 个球，只占 1 个 draw call。
  const BALLS_PER_CLOUD = 180;
  const total = cells.length * BALLS_PER_CLOUD;

  // 球体几何：分段提高 + 顶点噪声位移（球不再光滑，表面有起伏）
  const ballGeo = new THREE.SphereGeometry(1, 12, 9);
  {
    const pos = ballGeo.attributes.position;
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      n.copy(v).normalize();
      // 两层正弦叠加，模拟云絮的不规则起伏
      const d = 1
        + 0.14 * Math.sin(n.x * 6.1 + 1.3) * Math.sin(n.y * 4.7) * Math.sin(n.z * 5.3)
        + 0.07 * Math.sin(n.x * 13.0 + 0.7) * Math.sin(n.y * 11.0 + 2.1) * Math.sin(n.z * 12.0);
      v.multiplyScalar(d);
      pos.setXYZ(i, v.x, v.y, v.z);
    }
    pos.needsUpdate = true;
    ballGeo.computeVertexNormals();
  }

  const ballMat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.86,
    depthWrite: false,
    fog: false
  });

  const inst = new THREE.InstancedMesh(ballGeo, ballMat, total);
  inst.frustumCulled = false;
  const dummy = new THREE.Object3D();

  // 记录每朵云的中心，供漂移动画使用
  let idx = 0;
  for (let ci = 0; ci < cells.length; ci++) {
    const [gx, gz] = cells[ci];
    const jx = (Math.random() - 0.5) * 20;
    const jz = (Math.random() - 0.5) * 20;
    const cx = gx + jx;
    const cz = gz + jz;
    const cy = CLOUD_HEIGHT + (Math.random() - 0.5) * 18;

    clouds.push({ baseX: cx, z: cz, y: cy, speed: 0.4 + Math.random() * 0.7, firstIdx: idx, count: BALLS_PER_CLOUD });

    for (let j = 0; j < BALLS_PER_CLOUD; j++) {
      // 60% 是核心大球（堆体积），40% 是边缘小球（补蓬松细节）
      const isCore = Math.random() < 0.6;

      const u = Math.random() * Math.PI * 2;
      // 核心球集中在中间，边缘球往外散
      const rr = isCore
        ? Math.pow(Math.random(), 0.85) * 0.72
        : Math.pow(Math.random(), 0.35);

      const rx = 46 * rr;
      const rz = 28 * rr;
      // 垂直：上方蓬松、下方压扁（积云底部平）
      const vy = Math.pow(Math.random(), 0.75) * 28 - 11;

      dummy.position.set(
        cx + Math.cos(u) * rx,
        cy + vy,
        cz + Math.sin(u) * rz
      );

      // 尺寸：核心 6~13 米，边缘 2.5~7 米
      const scl = isCore
        ? 6 + Math.random() * 7
        : 2.5 + Math.random() * 4.5;

      dummy.scale.set(scl, scl * 0.85, scl);
      dummy.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
      dummy.updateMatrix();
      inst.setMatrixAt(idx++, dummy.matrix);
    }
  }
  inst.instanceMatrix.needsUpdate = true;
  cloudMesh = inst;
  root.add(inst);

  // ---- 太阳 ----
  sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeGlowTexture(256, [
      [0, 'rgba(255,255,250,1)'],
      [0.06, 'rgba(255,251,228,0.99)'],
      [0.14, 'rgba(255,240,185,0.62)'],
      [0.32, 'rgba(255,220,145,0.20)'],
      [0.62, 'rgba(255,208,130,0.05)'],
      [1, 'rgba(255,198,118,0)']
    ]),
    transparent: true, depthWrite: false, depthTest: true, fog: false
  }));
  sunSprite.scale.set(10, 10, 1);          // 直径 10 米 @ 200 米 ≈ 2.9°
  root.add(sunSprite);

  sunHalo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeGlowTexture(128, [
      [0, 'rgba(255,244,208,0.26)'],
      [0.38, 'rgba(255,232,185,0.07)'],
      [1, 'rgba(255,222,170,0)']
    ]),
    transparent: true, depthWrite: false, depthTest: true, fog: false
  }));
  sunHalo.scale.set(46, 46, 1);            // 光晕 ≈ 13°
  root.add(sunHalo);

  // ---- 月亮 ----
  moonSprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeMoonTexture(),
    transparent: true, depthWrite: false, depthTest: true, fog: false
  }));
  moonSprite.scale.set(6, 6, 1);           // 直径 6 米 @ 200 米 ≈ 1.7°
  root.add(moonSprite);

  // ---- 星星 ----
  const N = 1200;
  const pos = new Float32Array(N * 3);
  const col = new Float32Array(N * 3);

  for (let i = 0; i < N; i++) {
    const u = Math.random();
    const v = Math.random();
    const theta = u * Math.PI * 2;
    const phi = Math.acos(1 - v * 0.96);

    pos[i * 3]     = Math.sin(phi) * Math.cos(theta) * BODY_RADIUS;
    pos[i * 3 + 1] = Math.cos(phi) * BODY_RADIUS + 12;
    pos[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * BODY_RADIUS;

    const t = Math.random();
    if (t < 0.12) { col[i * 3] = 1.0; col[i * 3 + 1] = 0.93; col[i * 3 + 2] = 0.80; }
    else if (t < 0.3) { col[i * 3] = 0.78; col[i * 3 + 1] = 0.87; col[i * 3 + 2] = 1.0; }
    else { col[i * 3] = 1.0; col[i * 3 + 1] = 1.0; col[i * 3 + 2] = 1.0; }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));

  starPoints = new THREE.Points(geo, new THREE.PointsMaterial({
    map: makeStarTexture(),
    size: 2.2,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    fog: false
  }));
  root.add(starPoints);

  moonSprite.visible = false;
  starPoints.visible = false;

  console.log('[天空] 云 8 朵（3×3 网格，90~130 米，不重叠）@', CLOUD_HEIGHT, '米');
  return root;
}

// ---------------------------------------------------------------- 每帧

export function updateSky(camera, s) {
  if (!root) return;

  // 云和天体跟随相机水平位置（高度固定，形成"无限远"的错觉）
  root.position.set(camera.position.x, 0, camera.position.z);

  const night = s.night ?? 0;
  const isNight = night > 0.5;
  const dt = s.dt ?? 0.016;

  // ---- 日月位置 ----
  if (s.sunDir) {
    const d = s.sunDir;
    const R = BODY_RADIUS;
    sunSprite.position.set(d.x * R, d.y * R, d.z * R);
    sunHalo.position.copy(sunSprite.position);

    // 月亮放在太阳反方向，但保证在地平线上
    moonSprite.position.set(
      -d.x * R * 0.9,
      Math.max(0.18, Math.abs(d.y)) * R * 0.9,
      -d.z * R * 0.9
    );
  }

  sunSprite.visible = !isNight;
  sunHalo.visible = !isNight;
  moonSprite.visible = isNight;
  starPoints.visible = isNight;
  starPoints.material.opacity = isNight ? 0.95 : 0;

  // ---- 云：整体漂移 + 昼夜明暗 ----
  //   所有云共用一个 InstancedMesh，整体平移 position.x 即可（零逐实例开销）。
  if (cloudMesh) {
    cloudMesh.position.x += CLOUD_DRIFT_SPEED * dt;
    if (cloudMesh.position.x > 220) cloudMesh.position.x = -220;

    cloudMesh.material.color.setScalar(isNight ? 0.30 : 1.0);
    cloudMesh.material.opacity = isNight ? 0.75 : 0.86;
  }
}

export function hasSky() {
  return root !== null;
}
