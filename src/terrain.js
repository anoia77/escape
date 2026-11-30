// ===================== 地形：程序化高度图 =====================
// 走的是 MAP-方案对比.md 里的「方案 C：高度图地形 + 低模碰撞代理」。
//
// 【为什么视觉和碰撞一定一致】
//   高度数据存在一个 N×N 的 Float32Array 里。视觉网格用的是 PlaneGeometry(mapSize, mapSize, N-1, N-1)
//   —— 顶点数正好 N×N，而且 three 生成顶点的顺序就是「行优先」，与数据数组的下标一一对应。
//   所以网格顶点直接按下标取数据即可，**不需要采样、也不会错位**。
//   碰撞查询 heightAt() 也是在同一份数据上做双线性插值。
//   两者读的是同一个数组，所以不会出现"看着站上去了、实际没站上"。
//
// 【想换成真实高度图（Blender 烘的 PNG）】
//   只改 buildHeightData()：把噪声换成读图 + 灰度归一化即可。
//   下游只通过 heightAt() / resetTerrain() / terrainMesh 三个接口用它。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { isCollisionReady, groundHeightAt } from './collision.js';

const T = CONFIG.terrain;

/** N×N 的高度数据，行优先：index = j * N + i，i 沿 X、j 沿 Z */
let data = null;
let resolution = 0;
let seed = T.seed;
let terrainMesh = null;

// ---------- 噪声 ----------

/** 整数哈希 → [0,1)。同一个 (x,y,seed) 永远得到同一个值，所以地形可复现 */
function hash2(x, y, s) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const smoothstep = (t) => t * t * (3 - 2 * t);

/** 二维值噪声（双线性 + 平滑插值），返回 [0,1] */
function valueNoise(x, y, s) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;

  const n00 = hash2(xi, yi, s);
  const n10 = hash2(xi + 1, yi, s);
  const n01 = hash2(xi, yi + 1, s);
  const n11 = hash2(xi + 1, yi + 1, s);

  const sx = smoothstep(xf);
  const sy = smoothstep(yf);
  const a = n00 + (n10 - n00) * sx;
  const b = n01 + (n11 - n01) * sx;
  return a + (b - a) * sy;
}

/** 分形叠加：每层频率翻倍、幅度减半，得到更自然的起伏 */
function fbm(x, y, s, octaves) {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise(x * freq, y * freq, s + i * 1013) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;   // [0,1]
}

// ---------- 高度数据 ----------

/**
 * 生成 N×N 高度数据（米，以 0 为中心上下浮动 ±amplitude）。
 * 换成真实高度图时，只要在这里把 fbm 的结果替换成「读图 + 灰度归一化」。
 */
function buildHeightData() {
  const n = T.resolution;
  const out = new Float32Array(n * n);
  const inv = 1 / Math.max(1, n - 1);
  const k = (2 * Math.PI) / Math.max(1, T.wavelength);   // 主波长 → 频率

  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      // 归一化到 [0,1] 再乘上"以米为单位的主波长倍数"，保证频率与波长无关于分辨率
      const nx = i * inv;
      const nz = j * inv;
      const v = fbm(nx * T.wavelength * k, nz * T.wavelength * k, seed, T.octaves);
      out[j * n + i] = (v - 0.5) * 2 * T.amplitude;
    }
  }
  return out;
}

// ---------- 对外接口 ----------

/**
 * 世界坐标处的地形高度（米）。双线性插值同一份数据。
 * 超出地图范围会夹到边缘，不会返回 NaN。
 */
export function heightAt(x, z) {
  // 【导入 3D 地图时】地面高度来自地图自己的碰撞表（离线烘焙，见 collision.js）。
  //   这样路牙子这种十几厘米的小台阶会如实反映在高度上 —— 玩家自然能走上去，
  //   不需要额外的台阶逻辑（"能不能迈"在烘焙时就用 step 判据定好了）。
  //   落在墙里或地图外时退回街面高度（0），别让人掉下去。
  //
  //   注：地图模式下 data 是个 [0] 的退化数组（见 initTerrain），
  //       所以下面那段程序化地形的插值逻辑**不会**在这条分支之后执行到。
  if (CONFIG.map3d.enabled && isCollisionReady()) {
    const h = groundHeightAt(x, z);
    return h === null ? 0 : h;
  }

  if (!data) return 0;

  // 【坑】退化平面（导入 3D 地图时会走这里）的 resolution 是 1。
  //   下面那句 Math.min(n - 2, ...) 在 n=1 时会算出 -1，索引变负数 → data[-2] = undefined → 返回 NaN。
  //   NaN 会顺着 player.position.y 一路污染到相机位置，结果是**画面全黑但游戏照跑**
  //   （XZ 上的逻辑不受影响，所以敌人照样追你、照样抓到你）。必须单独处理。
  if (resolution < 2) return data[0] || 0;

  const n = resolution;
  const half = CONFIG.scene.mapSize / 2;
  // 世界坐标 → 网格坐标
  let u = ((x + half) / CONFIG.scene.mapSize) * (n - 1);
  let v = ((z + half) / CONFIG.scene.mapSize) * (n - 1);

  u = Math.max(0, Math.min(n - 1, u));
  v = Math.max(0, Math.min(n - 1, v));

  const i0 = Math.min(n - 2, Math.floor(u));
  const j0 = Math.min(n - 2, Math.floor(v));
  const fu = u - i0;
  const fv = v - j0;

  const h00 = data[j0 * n + i0];
  const h10 = data[j0 * n + i0 + 1];
  const h01 = data[(j0 + 1) * n + i0];
  const h11 = data[(j0 + 1) * n + i0 + 1];

  const a = h00 + (h10 - h00) * fu;
  const b = h01 + (h11 - h01) * fu;
  return a + (b - a) * fv;
}

/** 把高度数据写进视觉网格。顶点顺序与数据下标一一对应，所以直接按下标赋值 */
function applyToMesh() {
  if (!terrainMesh) return;
  const pos = terrainMesh.geometry.attributes.position;
  if (pos.count !== data.length) return;   // 分辨率变了才需要重建几何体（见 rebuildMesh）

  for (let k = 0; k < data.length; k++) {
    pos.setZ(k, data[k]);   // PlaneGeometry 躺在 XY 平面，局部 Z 就是"高度"；旋转后变成世界 Y
  }
  pos.needsUpdate = true;
  terrainMesh.geometry.computeVertexNormals();   // 起伏后必须重算法线，否则光照是平的
}

function rebuildMesh(scene) {
  if (terrainMesh) {
    scene.remove(terrainMesh);
    terrainMesh.geometry.dispose();
    terrainMesh = null;
  }
  if (!T.enabled) return;

  const n = T.resolution;
  const geo = new THREE.PlaneGeometry(CONFIG.scene.mapSize, CONFIG.scene.mapSize, n - 1, n - 1);
  const mat = new THREE.MeshLambertMaterial({ color: CONFIG.scene.groundColor });
  terrainMesh = new THREE.Mesh(geo, mat);

  // 旋转成水平面：局部 (x, y, z) → 世界 (x, z, -y)，所以局部 Z 变成世界 Y（高度）
  terrainMesh.rotation.x = -Math.PI / 2;
  terrainMesh.receiveShadow = true;
  terrainMesh.castShadow = false;   // 地面自己投影没意义，省一遍阴影绘制
  scene.add(terrainMesh);

  applyToMesh();
}

export function initTerrain(scene) {
  // 导入 3D 地图时（CONFIG.map3d.enabled）：**不生成任何地面网格**，
  // 地面高度改由地图自己的碰撞表提供（见下面 heightAt() 前半段）。
  // 这里只放一个"退化平面"占位，保证 data / resolution 不是 null。
  if (CONFIG.map3d.enabled) {
    data = new Float32Array([0]);
    resolution = 1;
    return;
  }

  if (!T.enabled) {
    // 退化成一个平面高度场（保持下游代码不用改）
    data = new Float32Array([0]);
    resolution = 1;
    rebuildMesh(scene);
    return;
  }

  resolution = T.resolution;
  data = buildHeightData();
  rebuildMesh(scene);
  console.log(`✅ 地形生成完毕：${T.resolution}×${T.resolution} 格，起伏 ±${T.amplitude} 米，主波长 ${T.wavelength} 米`);
}

/** 每局重新生成（和障碍物、蜜瓜一样换局换地图） */
export function resetTerrain(scene) {
  // 3D 地图模式下地形是"平的"，没什么可重生成的
  if (CONFIG.map3d.enabled || !T.enabled) return;

  if (T.regenerateEachRound) {
    seed = (Math.random() * 1e9) | 0;
  }
  data = buildHeightData();

  // 分辨率没变就复用几何体，只更新顶点高度（比重建省得多）
  const n = T.resolution;
  if (terrainMesh && terrainMesh.geometry.attributes.position.count === n * n) {
    applyToMesh();
  } else {
    rebuildMesh(scene);
  }
}

// ---------- 调试/测试用 ----------

export function getTerrainSnapshot(x, z) {
  if (!data) return null;
  return { heightAt: heightAt(x, z), min: Math.min(...sampleLimits()), max: Math.max(...sampleLimits()), resolution, seed };
}

function sampleLimits() {
  // 粗采样求极值（只用于报告，不需要精确）
  const out = [];
  const step = Math.max(1, Math.floor(data.length / 500));
  for (let k = 0; k < data.length; k += step) out.push(data[k]);
  return out.length ? out : [0];
}

export function isTerrainEnabled() {
  return T.enabled;
}
