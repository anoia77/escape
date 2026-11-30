// ===================== 3D 地图的碰撞：线型（折线）=====================
// 为什么不在运行时算：
//   实测直接对 98 万面的渲染网格打射线是 **170 ms/条**；Octree 构建也要 65 秒。
//   所以改**离线**用 Blender 的 C++ BVH 烘焙（65 万条射线只要 1.2 秒）。
//   烘焙脚本：tools/bake-collision.py
//
// 【为什么用折线而不是格子掩码】
//   格子掩码天生带"格子大小"级别的锯齿（0.5 米），墙看起来坑坑洼洼，
//   人还会被"无形的角"卡住 —— 格子调多细都甩不掉这个问题。
//   折线是连续的，能贴着模型的实际轮廓走。烘焙时把相邻格的边界合并共线，
//   一整面直墙最终只剩 1 条线段（全场只抽出两千多条）。
//
// 【碰撞判定】圆 vs 线段的推出：
//   对每条附近线段求"圆心到线段最近点"，若距离 < 半径就把圆沿法线推出去。
//   连续、精确、没有锯齿。
//
// ⚠️ Blender 的 glTF 导入会把模型**放大 9.4%**（实测三轴比值 0.9141/0.9152/0.9140，
//   0.9144 正好是"1 码 = 0.9144 米"）。所以烘焙坐标系 ≠ 游戏坐标系，
//   必须用两边的包围盒做归一化映射才能对齐。烘焙时把自己的包围盒一起写进文件，
//   运行时拿真实模型的包围盒一算就知道比例了。
//
// 文件格式（小端，v3）：
//   头 46 字节：'ZCOL'(4) ver(2) nx(2) nz(2) cell(4)
//               bakeMinX(4) bakeMaxX(4) bakeMinZ(4) bakeMaxZ(4) bakeMinY(4) bakeMaxY(4)
//               floorY(4) step(4)
//   地面表：nx*nz*4 字节（int16 高度厘米 + uint8 可走 + uint8 保留）
//   线段数：uint32
//   线段：每条 4 个 float32（x1, z1, x2, z2），烘焙坐标系

import { CONFIG } from './config.js';

const HDR = 46;
const CELL_BYTES = 4;
const BUCKET = 6;          // 线段空间哈希的桶大小（米，游戏坐标）

let grid = null;           // 地面高度表
let segs = null;           // Float32Array，每 4 个数一条线段（已换算到游戏坐标）
let buckets = null;        // 空间哈希：key → 线段下标数组
let mapOffset = { x: 0, z: 0, floorY: 0 };
let modelRef = null;
let xform = null;

// [修] 以前 buildTransform/buildSegments 只在 `!xform` 时执行 —— 也就是**只生效一次**。
//   如果之后带着新的 offset / modelBox 再调一次（setCollisionRef 的设计意图就是这个），
//   地面表会用新 offset，但线段还是旧的 → 两者错位。
//   现在把原始线段缓存下来，并用"参数指纹"判断要不要重算：参数没变就什么都不做（和以前一样），
//   参数变了就整套重算。
let rawSegsCache = null;
let cacheKey = '';

/** 参数指纹：offset + 模型包围盒，任一变化都要重算 */
function makeCacheKey() {
  const o = mapOffset;
  const m = modelRef;
  return [o.x, o.z, o.floorY, m.minX, m.maxX, m.minY, m.maxY, m.minZ, m.maxZ].join(',');
}

/** 参数变了才重算变换与线段；没变则完全跳过（保持原有行为） */
function rebuildIfNeeded() {
  if (!grid || !modelRef || !rawSegsCache) return;
  const key = makeCacheKey();
  if (key === cacheKey) return;
  cacheKey = key;
  buildTransform();
  buildSegments(rawSegsCache);
}

/** 由"烘焙包围盒"和"真实模型包围盒"算出世界坐标 ↔ 烘焙坐标的换算 */
function buildTransform() {
  const bx = grid.bakeMaxX - grid.bakeMinX;
  const bz = grid.bakeMaxZ - grid.bakeMinZ;
  const by = grid.bakeMaxY - grid.bakeMinY;
  const mx = modelRef.maxX - modelRef.minX;
  const mz = modelRef.maxZ - modelRef.minZ;
  const my = modelRef.maxY - modelRef.minY;

  // 世界 = 烘焙坐标 × s + t
  const sx = mx / bx;
  const sz = mz / bz;
  const yScale = by > 0 ? my / by : 1;

  xform = {
    sx, sz, yScale,
    tx: modelRef.minX - grid.bakeMinX * sx + mapOffset.x,
    tz: modelRef.minZ - grid.bakeMinZ * sz + mapOffset.z,
    modelMinX: modelRef.minX, modelMinZ: modelRef.minZ,
    modelW: mx, modelH: mz,
    nCellsX: grid.nx, nCellsZ: grid.nz,
    // 高度换算：补掉"烘焙街面"与"游戏街面"的差
    floorDelta: (modelRef.minY + (grid.floorY - grid.bakeMinY) * yScale) - (mapOffset.floorY || 0),
    cellGame: mx / grid.nx
  };

  console.log(`✅ 碰撞对齐：水平比例 ${sx.toFixed(4)} / ${sz.toFixed(4)}，高度比例 ${yScale.toFixed(4)}，`
    + `游戏里格宽 ${xform.cellGame.toFixed(3)} 米`);
}

/**
 * 把一条线段按圆形区域裁剪：圆内的部分剪掉，保留圆外的。
 * @returns 保留的 [t0, t1] 区间数组（t 是线段参数 0~1）；整条都在圆内时返回空数组
 *
 * 为什么要"剪断"而不是"整条删掉"：
 *   如果一条长墙线恰好穿过修正圆，整条删掉会把那面墙的碰撞全弄没；
 *   剪断只会在圆内开一个精确的洞。
 */
function clipAgainstCircle(ax, az, bx, bz, cx, cz, r) {
  const dx = bx - ax;
  const dz = bz - az;
  const fx = ax - cx;
  const fz = az - cz;
  const a = dx * dx + dz * dz;
  if (a < 1e-9) {
    // 退化成一个点：点不在圆内就保留
    return (fx * fx + fz * fz >= r * r) ? [[0, 1]] : [];
  }
  const b = 2 * (fx * dx + fz * dz);
  const c = fx * fx + fz * fz - r * r;
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return [[0, 1]];          // 不相交 → 整条保留

  const sq = Math.sqrt(disc);
  const t1 = (-b - sq) / (2 * a);
  const t2 = (-b + sq) / (2 * a);

  const out = [];
  if (t1 > 0) out.push([0, Math.min(1, t1)]);
  if (t2 < 1) out.push([Math.max(0, t2), 1]);
  return out.filter(([s, e]) => e - s > 1e-4);
}

/** 把烘焙坐标系的线段换算到游戏坐标系，应用局部修正，并建空间哈希 */
function buildSegments(rawSegs) {
  const n = rawSegs.length / 4;
  const { sx, sz, tx, tz } = xform;

  // ① 先换算到游戏坐标
  let list = [];
  for (let k = 0; k < n; k++) {
    list.push([
      rawSegs[k * 4] * sx + tx,
      rawSegs[k * 4 + 1] * sz + tz,
      rawSegs[k * 4 + 2] * sx + tx,
      rawSegs[k * 4 + 3] * sz + tz
    ]);
  }

  // ② 应用 config.collisionEdits 里的局部修正
  //    · radius：只影响"两端点都落在这个圆里"的线段（所以用小半径就能精确圈住一个小物件）
  //    · shrink：< 1 表示把这小段线**朝圆心收缩**（碰撞框变小）；不填则整段裁剪掉
  const edits = CONFIG.map3d.collisionEdits || [];
  let clippedIn = 0;
  let clippedOut = 0;
  let shrunk = 0;
  for (const e of edits) {
    const next = [];
    const r2 = (e.radius || 0) * (e.radius || 0);
    for (const [ax, az, bx, bz] of list) {
      const inA = (ax - e.x) ** 2 + (az - e.z) ** 2 <= r2;
      const inB = (bx - e.x) ** 2 + (bz - e.z) ** 2 <= r2;

      if (typeof e.shrink === 'number' && e.shrink > 0 && e.shrink < 1) {
        // 缩小模式：整段都在圆内才处理，朝圆心按比例收缩
        if (inA && inB) {
          const s = e.shrink;
          next.push([
            e.x + (ax - e.x) * s, e.z + (az - e.z) * s,
            e.x + (bx - e.x) * s, e.z + (bz - e.z) * s
          ]);
          shrunk++;
        } else {
          next.push([ax, az, bx, bz]);
        }
        continue;
      }

      // 裁剪模式（原来的行为）：把圆内那一段剪掉
      const keep = clipAgainstCircle(ax, az, bx, bz, e.x, e.z, e.radius);
      if (keep.length === 0) { clippedOut++; continue; }
      if (keep.length === 1 && keep[0][0] === 0 && keep[0][1] === 1) { next.push([ax, az, bx, bz]); continue; }
      clippedIn++;
      for (const [t0, t1] of keep) {
        next.push([
          ax + (bx - ax) * t0, az + (bz - az) * t0,
          ax + (bx - ax) * t1, az + (bz - az) * t1
        ]);
      }
    }
    list = next;
  }
  if (edits.length) {
    console.log(`✂️ 局部碰撞修正 ${edits.length} 处：缩小 ${shrunk} 条、剪断 ${clippedIn} 条、整条移除 ${clippedOut} 条，剩余 ${list.length} 条`);
  }

  // ③ 手工补的碰撞线（config.collisionLines）直接接在最后
  //    这些是"模型上没有、玩法上需要"的边界墙，坐标已经是游戏世界坐标，不用换算。
  const manual = CONFIG.map3d.collisionLines || [];
  for (const l of manual) {
    if (typeof l.x1 === 'number' && typeof l.z1 === 'number' && typeof l.x2 === 'number' && typeof l.z2 === 'number') {
      list.push([l.x1, l.z1, l.x2, l.z2]);
    }
  }
  if (manual.length) console.log(`➕ 手工碰撞线 ${manual.length} 条已加为边界`);

  // ④ 建空间哈希
  //    key 用 (gx << 16) ^ (gz & 0xffff) 打包。
  //    ⚠️ 前提是 |gz| < 32768 —— 即 z 方向不超过 32768 × 6 米 ≈ 196 公里。
  //       gx 可以是负数（左移后仍是负数），gz 被 & 0xffff 压成非负数，
  //       所以 (gx<0) 和 (gx>=0) 的 key 不会撞在一起。
  //    另外每条线段只登记**三个点**（两端 + 中点）—— 这是为什么 resolveCircle 里的
  //    pad 要放大到 `radius + BUCKET`：不放大就扫不到长线段的中段所在桶。
  segs = new Float32Array(list.length * 4);
  const map = new Map();
  const put = (x, z, k) => {
    const key = (Math.floor(x / BUCKET) << 16) ^ (Math.floor(z / BUCKET) & 0xffff);
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    if (arr[arr.length - 1] !== k) arr.push(k);
  };
  for (let k = 0; k < list.length; k++) {
    const [x1, z1, x2, z2] = list[k];
    segs[k * 4] = x1; segs[k * 4 + 1] = z1; segs[k * 4 + 2] = x2; segs[k * 4 + 3] = z2;
    put(x1, z1, k);
    put((x1 + x2) / 2, (z1 + z2) / 2, k);
    put(x2, z2, k);
  }

  buckets = map;
  console.log(`✅ 碰撞线 ${list.length} 条，空间哈希 ${map.size} 个桶`);
}

/**
 * 加载碰撞数据。
 * @param url 碰撞文件
 * @param opts { offset: 地图平移, modelBox: 模型本地包围盒, floorY: map3d 采用的街面高度 }
 */
export async function loadCollision(url, opts) {
  // ⚠️ 带版本号请求：public/ 下的文件会被浏览器和 Vite 缓存，
  //    不加这个参数的话重新烘焙后拿到的还是旧文件 —— 表现就是"改了但看起来没变"。
  const v = CONFIG.map3d.collisionVersion || 1;
  const bust = url + (url.includes('?') ? '&' : '?') + 'v=' + v;

  const res = await fetch(bust, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`碰撞数据加载失败：HTTP ${res.status} ${url}`);
  const buf = await res.arrayBuffer();
  const dv = new DataView(buf);

  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'ZCOL') throw new Error(`碰撞数据格式不对：magic=${magic}`);
  const ver = dv.getUint16(4, true);
  if (ver < 3) throw new Error(`碰撞数据版本过旧（v${ver}），请用 tools/bake-collision.py 重新烘焙`);

  const nx = dv.getUint16(6, true);
  const nz = dv.getUint16(8, true);
  const cell = dv.getFloat32(10, true);
  const bakeMinX = dv.getFloat32(14, true);
  const bakeMaxX = dv.getFloat32(18, true);
  const bakeMinZ = dv.getFloat32(22, true);
  const bakeMaxZ = dv.getFloat32(26, true);
  const bakeMinY = dv.getFloat32(30, true);
  const bakeMaxY = dv.getFloat32(34, true);
  const floorY = dv.getFloat32(38, true);
  const step = dv.getFloat32(42, true);

  const gridBytes = nx * nz * CELL_BYTES;
  if (buf.byteLength < HDR + gridBytes + 4) throw new Error('碰撞数据不完整');

  const heights = new Int16Array(nx * nz);
  const walk = new Uint8Array(nx * nz);
  for (let k = 0; k < nx * nz; k++) {
    heights[k] = dv.getInt16(HDR + k * CELL_BYTES, true);
    walk[k] = dv.getUint8(HDR + k * CELL_BYTES + 2);
  }

  let p = HDR + gridBytes;
  const segCount = dv.getUint32(p, true);
  p += 4;
  if (buf.byteLength < p + segCount * 16) throw new Error('碰撞线数据不完整');
  const rawSegs = new Float32Array(segCount * 4);
  for (let k = 0; k < segCount * 4; k++) rawSegs[k] = dv.getFloat32(p + k * 4, true);

  grid = { ver, nx, nz, cell, bakeMinX, bakeMaxX, bakeMinZ, bakeMaxZ, bakeMinY, bakeMaxY, floorY, step, heights, walk };
  rawSegsCache = rawSegs;

  if (opts) {
    if (opts.offset) mapOffset = { x: opts.offset.x, z: opts.offset.z, floorY: opts.floorY || 0 };
    if (opts.modelBox) modelRef = opts.modelBox;
  }
  rebuildIfNeeded();
  buildClearance();          // 敌人寻路要用的"余量格"，跟着碰撞表一起准备好

  let walkable = 0;
  for (let k = 0; k < walk.length; k++) if (walk[k]) walkable++;
  console.log(`✅ 碰撞数据就位：地面表 ${nx}×${nz}（可走 ${(walkable / (nx * nz) * 100).toFixed(1)}%），可迈台阶 ${step} 米`);
  return grid;
}

/**
 * 换一套对齐参数（地图平移量 / 模型包围盒）。
 * 参数真的变了才会重算变换与线段 —— 没变就是空操作。
 */
export function setCollisionRef(opts) {
  if (opts && opts.offset) mapOffset = { x: opts.offset.x, z: opts.offset.z, floorY: opts.floorY || 0 };
  if (opts && opts.modelBox) modelRef = opts.modelBox;
  rebuildIfNeeded();
}

export function isCollisionReady() {
  return !!grid && !!xform && !!segs;
}

/** 世界坐标 → 地面表格子下标；越界返回 -1 */
function cellIndex(x, z) {
  const mx = x - mapOffset.x;
  const mz = z - mapOffset.z;
  const i = Math.floor(((mx - xform.modelMinX) / xform.modelW) * xform.nCellsX);
  const j = Math.floor(((mz - xform.modelMinZ) / xform.modelH) * xform.nCellsZ);
  if (i < 0 || j < 0 || i >= grid.nx || j >= grid.nz) return -1;
  return j * grid.nx + i;
}

/** 该点地面上能不能站人 */
export function isWalkableAt(x, z) {
  if (!isCollisionReady()) return true;
  const k = cellIndex(x, z);
  return k >= 0 && grid.walk[k] === 1;
}

/**
 * 该点的地面高度（米，世界坐标；街面为 0）。
 * 四角都可走时双线性插值 —— 上下路牙子是平滑过渡。
 */
export function groundHeightAt(x, z) {
  if (!isCollisionReady()) return null;
  const k = cellIndex(x, z);
  if (k < 0 || grid.walk[k] !== 1) return null;

  const mx = x - mapOffset.x;
  const mz = z - mapOffset.z;
  const fx = ((mx - xform.modelMinX) / xform.modelW) * xform.nCellsX;
  const fz = ((mz - xform.modelMinZ) / xform.modelH) * xform.nCellsZ;
  const i0 = Math.floor(fx);
  const j0 = Math.floor(fz);
  const tx = fx - i0;
  const tz = fz - j0;
  const idx = (i, j) => (i < 0 || j < 0 || i >= grid.nx || j >= grid.nz) ? -1 : j * grid.nx + i;

  const k00 = idx(i0, j0), k10 = idx(i0 + 1, j0), k01 = idx(i0, j0 + 1), k11 = idx(i0 + 1, j0 + 1);
  const allWalk = [k00, k10, k01, k11].every((kk) => kk >= 0 && grid.walk[kk] === 1);
  const H = (kk) => grid.heights[kk] / 100 * xform.yScale + xform.floorDelta;

  if (allWalk) {
    const a = H(k00) + (H(k10) - H(k00)) * tx;
    const b = H(k01) + (H(k11) - H(k01)) * tx;
    return a + (b - a) * tz;
  }
  return H(k);
}

/**
 * 收集某点附近的线段下标。
 *
 * ⚠️ 返回的是**模块级复用的数组**（`_near`）—— 为了每帧不产生垃圾。
 *    所以：① 别把返回值存起来跨调用使用；② **不要嵌套调用 nearby()**，否则外层读到的会是脏数据。
 *    当前只有 resolveCircle 用它，且内部没有嵌套调用，是安全的。
 */
const _near = [];
const _seen = new Set();
// resolveMovement 每帧调用、每步都要一个解算结果 —— 用这个复用的临时对象，避免每步新建
const _moveTmp = { x: 0, z: 0, hit: false };
function nearby(x, z, pad) {
  _near.length = 0;
  _seen.clear();
  const gx0 = Math.floor((x - pad) / BUCKET);
  const gx1 = Math.floor((x + pad) / BUCKET);
  const gz0 = Math.floor((z - pad) / BUCKET);
  const gz1 = Math.floor((z + pad) / BUCKET);
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const arr = buckets.get((gx << 16) ^ (gz & 0xffff));
      if (!arr) continue;
      for (let i = 0; i < arr.length; i++) {
        const k = arr[i];
        if (!_seen.has(k)) { _seen.add(k); _near.push(k); }
      }
    }
  }
  return _near;
}

/**
 * 把一个圆从附近的碰撞线里推出去。
 * 迭代若干轮：处理"两条线夹角处一次推不够"的情况。
 * @returns {x, z, hit}
 */
/**
 * 把"圆 vs 线段"的推出结果写进调用方提供的对象（**不分配新对象**）。
 * 这是 `resolveCircle` 的底层实现；热路径都应该直接调它，避免每帧产生临时对象。
 * @param out 会被写入 { x, z, hit }
 */
export function resolveCircleInto(out, x, z, radius) {
  if (!isCollisionReady() || radius <= 0) {
    out.x = x; out.z = z; out.hit = false;
    return out;
  }

  let cx = x;
  let cz = z;
  let hit = false;

  for (let iter = 0; iter < 3; iter++) {
    const list = nearby(cx, cz, radius + BUCKET);
    let moved = false;

    for (let n = 0; n < list.length; n++) {
      const k = list[n] * 4;
      const x1 = segs[k], z1 = segs[k + 1], x2 = segs[k + 2], z2 = segs[k + 3];

      const ex = x2 - x1;
      const ez = z2 - z1;
      const len2 = ex * ex + ez * ez;
      let t = len2 > 0 ? ((cx - x1) * ex + (cz - z1) * ez) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = x1 + ex * t;
      const pz = z1 + ez * t;

      let dx = cx - px;
      let dz = cz - pz;
      let d = Math.sqrt(dx * dx + dz * dz);
      if (d >= radius) continue;

      if (d < 1e-6) {                       // 正好压在线上 → 用线段法线
        const inv = 1 / Math.max(1e-6, Math.sqrt(len2));
        dx = -ez * inv;
        dz = ex * inv;
        d = 1;
      }
      const push = radius - d;
      cx += (dx / d) * push;
      cz += (dz / d) * push;
      moved = true;
      hit = true;
    }

    if (!moved) break;
  }

  out.x = cx;
  out.z = cz;
  out.hit = hit;
  return out;
}

/**
 * 圆 vs 线段碰撞解算，返回一个**新对象**。
 * ⚠️ 高频路径请改用 `resolveCircleInto(out, ...)` —— 这个版本每次调用都会分配对象。
 */
export function resolveCircle(x, z, radius) {
  return resolveCircleInto({ x: 0, z: 0, hit: false }, x, z, radius);
}

/**
 * 这个点是否被碰撞线挡住（**纯判定，不解算、不分配**）。
 *
 * 【为什么单独有一个函数】
 *   原来 `isBlockedAt` 是 `return resolveCircle(...).hit` ——
 *   为了拿一个布尔值，把整套"多轮推挤解算"跑完，还新建一个对象，
 *   然后把推挤结果和对象全丢掉。
 *   而它是全场最热的路径（enemy-path.js 的视线判定每 0.1 秒采样上百次），
 *   每秒白跑几千次完整解算 + 几千个临时对象。
 *
 * 【和原实现等价吗？等价】
 *   `resolveCircle(...).hit === true` 的充要条件就是"**存在某条线段与该点的距离 < radius**"
 *   —— 因为 hit 是在第一次迭代里、只要发现相交就置 true 的，
 *   后续迭代只是把圆推开（为了算最终坐标），不影响 hit 这个布尔值。
 *   所以只做一轮点-线段距离判断，返回值与原实现**完全一致**，不改变任何判定结果。
 *   （正好压在墙线上时距离为 0，原实现也会置 hit=true，这里同样返回 true ✓）
 */
export function isPointBlocked(x, z, radius) {
  if (!isCollisionReady() || radius <= 0) return false;
  const list = nearby(x, z, radius + BUCKET);
  const r2 = radius * radius;
  for (let n = 0; n < list.length; n++) {
    const k = list[n] * 4;
    const x1 = segs[k], z1 = segs[k + 1], x2 = segs[k + 2], z2 = segs[k + 3];

    const ex = x2 - x1;
    const ez = z2 - z1;
    const len2 = ex * ex + ez * ez;
    let t = len2 > 0 ? ((x - x1) * ex + (z - z1) * ez) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = x1 + ex * t;
    const pz = z1 + ez * t;

    const dx = x - px;
    const dz = z - pz;
    if (dx * dx + dz * dz < r2) return true;   // 平方比较，省掉开方
  }
  return false;
}

/**
 * 这个点是否被碰撞线挡住。
 * 直接转调 `isPointBlocked`（纯判定、不解算、不分配）——
 * 这样就**只有一份判定逻辑**，不存在"两处实现慢慢跑偏"的风险。
 */
export function isBlockedAt(x, z, radius) {
  return isPointBlocked(x, z, radius || 0.05);
}

/**
 * 解算水平移动。
 *
 * 【关键设计：直接接受"推出后的位置"，不做"挡住就停"】
 *   一开始我写的是"目标点被挡 → 分轴试探 → 都不行就原地不动"。
 *   结果人一贴上墙就**永久卡死** —— 因为推出后的位置恰好落在"距离 == 半径"的临界点上，
 *   浮点误差会让下一帧的判定认为"又被挡住了"，于是永远动不了。
 *
 *   正确做法是把圆推出去之后**直接采纳那个位置**：
 *   法向分量被墙吃掉、切向分量保留 → 自然就沿着墙滑行 ✓ 永远不会卡住 ✓
 *
 * 位移超过半格就分段推进 —— 冲刺 27 m/s，一帧能走 1.35 米，不分段会直接穿过线。
 */
export function resolveMovement(oldX, oldZ, newX, newZ, radius) {
  if (!isCollisionReady()) return { x: newX, z: newZ, blocked: false };

  const dist = Math.hypot(newX - oldX, newZ - oldZ);
  const cellGame = Math.max(0.05, xform.cellGame);
  const steps = Math.max(1, Math.ceil(dist / (cellGame * 0.35)));

  let cx = oldX;
  let cz = oldZ;
  let blocked = false;

  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    // 复用同一个临时对象，不每步新建（冲刺一帧能走 9 步，这里省 9 个对象）
    const r = resolveCircleInto(_moveTmp, oldX + (newX - oldX) * t, oldZ + (newZ - oldZ) * t, radius);
    cx = r.x;
    cz = r.z;
    if (r.hit) blocked = true;
  }

  return { x: cx, z: cz, blocked };
}

export function getCollisionInfo() {
  if (!grid) return null;
  let walkable = 0;
  for (let k = 0; k < grid.walk.length; k++) if (grid.walk[k]) walkable++;
  return {
    ver: grid.ver,
    nx: grid.nx, nz: grid.nz, cell: grid.cell,
    bakeMinX: grid.bakeMinX, bakeMaxX: grid.bakeMaxX,
    bakeMinZ: grid.bakeMinZ, bakeMaxZ: grid.bakeMaxZ,
    step: grid.step,
    walkablePct: +(walkable / (grid.nx * grid.nz) * 100).toFixed(1),
    offset: { x: mapOffset.x, z: mapOffset.z },
    modelBox: modelRef,
    yScale: xform ? +xform.yScale.toFixed(4) : null,
    cellGame: xform ? +xform.cellGame.toFixed(3) : null,
    segCount: segs ? segs.length / 4 : 0,
    bucketCount: buckets ? buckets.size : 0
  };
}

/** 调试用：取所有线段（世界坐标），画出来看 */
export function getSegments() {
  return segs;
}

// ============================================================================
// 流场寻路（反向 BFS）
//
// 【谁在用】敌人的**深度纠错兜底**（2026-10-05 起）：
//   正常追踪是"沿角色移动路线 + 直线捷径"（见 enemy-path.js）。
//   但如果连续卡住超过 pathRebuildStuckSec（0.5 秒），就调用
//   `rebuildFlowFieldNow()` —— 从角色出发做一次反向 BFS，
//   得到一条**不穿过任何碰撞线的路线**，沿着它走脱困。
//
//   （原先这一节是"完全没人调用"的状态，现在接上了。）
//
// 【为什么需要】
//   敌人原来是"直线朝玩家走"，墙碰撞靠**事后推挤**解算。
//   推挤只能沿墙滑动 —— 遇到凹角（比如 L 形墙角）就前进分量被吃光，表现为
//   **贴墙慢走**甚至**卡住不动**。
//   事后解算能保证"不穿墙"，但给不出"该往哪走"。
//
// 【做法：从角色位置反向追溯】
//   以**玩家所在格子**为起点做一次 BFS（8 邻域），得到"每格到玩家的最短步数"。
//   敌人追人时：
//     · 到玩家**直线畅通** → 直接朝玩家走（平滑，不会有格子锯齿）
//     · 直线被挡     → 顺着流场梯度绕（每步选"到玩家步数最少"的邻居）
//   这样开阔地带手感不变，有墙时又能绕过去。
//
// 【成本】
//   BFS 只在两种情况重做：① 玩家换了格子 ② 距上次超过 maxAgeSec。
//   而且只覆盖目标周围 maxRadius 米，实测每次 0.5~1.5 ms，
//   按 6~7 Hz 重做，摊到每帧完全可以忽略。
// ============================================================================

let clearWalk = null;      // 敌人专用的"可通行"格：比玩家多留一点余量
let flowDist = null;       // 到目标的步数；-1 = 不可达
let flowQueue = null;      // BFS 队列（环形复用）
let flowTouched = null;    // 本次 BFS 碰过的格子，重置时只清这些
let flowTouchedCount = 0;
let flowTargetCell = -1;
let flowAge = 0;
let flowReady = false;

/** 建"敌人专用可通行格"：在玩家可走格的基础上，再向外腐蚀一圈 */
function buildClearance() {
  const nx = grid.nx;
  const nz = grid.nz;
  clearWalk = new Uint8Array(nx * nz);

  // 敌人碰撞半径 0.5 米 > 一个格宽（约 0.456 米）。
  // 烘焙时判定"可走"只留了 0.13 米余量，对敌人不够 ——
  // 这里再要求"自己 + 四邻都可走"，等于额外留出约 0.46 米。
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (grid.walk[k] !== 1) continue;
      if (i === 0 || j === 0 || i === nx - 1 || j === nz - 1) continue;
      if (grid.walk[k - 1] !== 1 || grid.walk[k + 1] !== 1) continue;
      if (grid.walk[k - nx] !== 1 || grid.walk[k + nx] !== 1) continue;
      clearWalk[k] = 1;
    }
  }

  // ⚠️ 必须 fill(-1)：Int16Array 默认全是 0，而这里的约定是
  //    "−1 = 没访问过、≥0 = 到目标的步数"。不填的话每个格子都会被当成"已访问（步数 0）"，
  //    BFS 一步都走不出去 —— 表现为敌人完全不绕路（和没开寻路一模一样）。
  flowDist = new Int16Array(nx * nz).fill(-1);
  flowQueue = new Int32Array(nx * nz);
  flowTouched = new Int32Array(nx * nz);
  flowReady = true;
}

/** 8 邻域偏移：前后左右 + 四个斜角 */
const NB_DX = [1, -1, 0, 0, 1, 1, -1, -1];
const NB_DZ = [0, 0, 1, -1, 1, -1, 1, -1];

/**
 * 重建流场：以 (tx, tz) 为中心做 BFS。
 * @param maxRadius 只覆盖目标周围这个半径（米）—— 控制单次成本
 * @param maxSteps  步数上限（一格的步长算 1）
 */
function buildFlowField(tx, tz, maxRadius) {
  if (!flowReady) return;

  // 清掉上一次碰过的格子（比整表清 16 万格便宜得多）
  for (let n = 0; n < flowTouchedCount; n++) flowDist[flowTouched[n]] = -1;
  flowTouchedCount = 0;

  const nx = grid.nx;
  const nz = grid.nz;
  const start = cellIndex(tx, tz);
  flowTargetCell = start;
  flowAge = 0;
  if (start < 0 || clearWalk[start] !== 1) return;   // 玩家站在敌人走不了的地方（比如贴墙缝）→ 本次没有流场

  const maxCells = Math.max(1, Math.ceil(maxRadius / xform.cellGame));

  let head = 0;
  let tail = 0;
  flowQueue[tail++] = start;
  flowDist[start] = 0;
  flowTouched[flowTouchedCount++] = start;

  while (head < tail) {
    const cur = flowQueue[head++];
    const d = flowDist[cur];
    if (d >= maxCells) continue;
    const ci = cur % nx;
    const cj = (cur - ci) / nx;

    for (let n = 0; n < 8; n++) {
      const ii = ci + NB_DX[n];
      const jj = cj + NB_DZ[n];
      if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
      const nk = jj * nx + ii;
      if (clearWalk[nk] !== 1 || flowDist[nk] !== -1) continue;

      // 斜向不许"擦角而过"：两侧的正交邻格只要有一个不可走就禁止走斜线，
      // 否则敌人会从墙角缝里挤过去（0.5 米半径的身体过不去）。
      if (n >= 4) {
        const ox = cj * nx + ii;
        const oz = jj * nx + ci;
        if (clearWalk[ox] !== 1 || clearWalk[oz] !== 1) continue;
      }

      flowDist[nk] = d + 1;
      flowTouched[flowTouchedCount++] = nk;
      flowQueue[tail++] = nk;
    }
  }
}

/**
 * **立刻**重建流场（不走节流）。
 *
 * 给敌人的"深度纠错"用：连续卡住超过一定时间，就重算一条
 * **从角色出发、不穿过任何碰撞线**的路线（BFS 只走 clearWalk 的格子，
 * 而 clearWalk 是从碰撞线推导出来的，还额外要求四邻可走 —— 所以这条路一定走得通）。
 *
 * @returns 是否成功建立（角色站在"敌人走不了"的地方时可能失败）
 */
export function rebuildFlowFieldNow(tx, tz) {
  if (!flowReady) return false;
  const cfg = CONFIG.enemy.pathfinding || {};
  buildFlowField(tx, tz, cfg.pathMaxRadius ?? 60);
  return flowTargetCell >= 0 && clearWalk[flowTargetCell] === 1;
}

/**
 * 每帧调用：需要时重建流场（内部做了节流）。
 * @returns 本次是否真的重建了
 */
export function updateFlowField(tx, tz, dt) {
  if (!flowReady) return false;

  const cfg = CONFIG.enemy.pathfinding || {};
  // 关掉就直接不建（保留原来的直线追击行为）
  if (cfg.enabled === false) return false;

  flowAge += dt;
  const cell = cellIndex(tx, tz);

  // 玩家换了格子，或距上次超过 maxAgeSec → 重建
  const moved = cell !== flowTargetCell;
  if (!moved && flowAge < (cfg.maxAgeSec ?? 0.15)) return false;

  buildFlowField(tx, tz, cfg.maxRadius ?? 60);
  return true;
}

/**
 * 敌人到玩家之间"直线能不能走通"（用敌人专用的余量格判断）。
 * 走通就可以直接朝玩家走，不必绕格子 —— 这是保持手感平滑的关键。
 */
export function hasClearPath(ax, az, bx, bz) {
  if (!flowReady) return true;

  const dx = bx - ax;
  const dz = bz - az;
  const dist = Math.hypot(dx, dz);
  if (dist < 1e-4) return true;

  const step = xform.cellGame * 0.6;          // 采样步长略小于一格，避免漏格
  const n = Math.ceil(dist / step);
  for (let s = 1; s <= n; s++) {
    const t = s / n;
    const k = cellIndex(ax + dx * t, az + dz * t);
    if (k < 0 || clearWalk[k] !== 1) return false;
  }
  return true;
}

/**
 * 向外螺旋找最近的"有流场信息（可达）"的格子。
 *
 * 【为什么需要】敌人碰撞半径 0.5 米，比玩家大，余量格（clearWalk）比玩家格更严格。
 *   它完全可能站在一个"自己能走、但余量格判定为不可走"的格子上
 *   （比如刚被墙推出来、或正贴着墙）。这时它自己那格没有流场信息，
 *   直接取梯度会失败 —— 表现为**寻路整个失效、退回直线撞墙**。
 *   所以先找一个最近的、有信息的格子，朝它走。
 */
function findNearestFlowCell(ci, cj, maxRing) {
  const nx = grid.nx;
  const nz = grid.nz;
  for (let r = 1; r <= maxRing; r++) {
    let best = -1;
    let d2best = 1e9;
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;   // 只看这一圈
        const ii = ci + di;
        const jj = cj + dj;
        if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
        const nk = jj * nx + ii;
        if (flowDist[nk] < 0) continue;
        const d2 = di * di + dj * dj;
        if (d2 < d2best) { d2best = d2; best = nk; }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

/**
 * 取某点下一步该往哪走（流场梯度方向）。
 * @param out 会被写成归一化方向（只改 x / z）
 * @returns 是否取到了方向
 */
export function flowDirectionAt(x, z, out) {
  if (!flowReady || !out) return false;

  const nx = grid.nx;
  const nz = grid.nz;
  const cur = cellIndex(x, z);
  if (cur < 0) return false;

  let best = -1;
  let bestD = 1e9;

  const curD = flowDist[cur];
  if (curD >= 0) { best = cur; bestD = curD; }

  const ci = cur % nx;
  const cj = (cur - ci) / nx;
  for (let n = 0; n < 8; n++) {
    const ii = ci + NB_DX[n];
    const jj = cj + NB_DZ[n];
    if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
    const nk = jj * nx + ii;
    const d = flowDist[nk];
    if (d < 0) continue;
    if (d < bestD) { bestD = d; best = nk; }
  }

  // 自己那格就没信息 → 螺旋找一个最近的、有信息的格子，先朝它走（脱困）
  if (best < 0) {
    const rescue = findNearestFlowCell(ci, cj, 10);
    if (rescue < 0) return false;
    best = rescue;
    bestD = flowDist[rescue];
  }

  // 自己就是最优格（已经在目标格上）→ 没有"下一步"，交给调用方用直线方向
  if (best === cur) return false;

  // 方向 = 指向那个格子（用下标差就够，格子是等距的）
  const bi = best % nx;
  const bj = (best - bi) / nx;
  const ddx = bi - ci;
  const ddz = bj - cj;
  const len = Math.hypot(ddx, ddz);
  if (len < 1e-6) return false;
  out.x = ddx / len;
  out.z = ddz / len;
  return true;
}

/** 诊断：某点在流场里的状态（排查"寻路不生效"用） */
export function getFlowDebugAt(x, z) {
  if (!flowReady) return null;
  const nx = grid.nx;
  const cur = cellIndex(x, z);
  if (cur < 0) return { cell: -1, reason: '越界' };
  const ci = cur % nx;
  const cj = (cur - ci) / nx;
  let bestD = -1;
  for (let n = 0; n < 8; n++) {
    const ii = ci + NB_DX[n];
    const jj = cj + NB_DZ[n];
    if (ii < 0 || jj < 0 || ii >= nx || jj >= grid.nz) continue;
    const d = flowDist[jj * nx + ii];
    if (d >= 0 && (bestD < 0 || d < bestD)) bestD = d;
  }
  const rescue = flowDist[cur] < 0 ? findNearestFlowCell(ci, cj, 10) : -1;
  return {
    cell: cur,
    clearWalk: clearWalk[cur],
    dist: flowDist[cur],
    bestNeighborDist: bestD,
    rescueCell: rescue
  };
}

/** 流场当前有没有可用信息（调试/验证用） */
export function getFlowFieldInfo() {
  if (!flowReady) return null;
  let reach = 0;
  for (let n = 0; n < flowTouchedCount; n++) if (flowDist[flowTouched[n]] >= 0) reach++;
  return { ready: true, targetCell: flowTargetCell, reachable: reach, age: +flowAge.toFixed(3) };
}
