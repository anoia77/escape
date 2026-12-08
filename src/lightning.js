// ===================== 月城柳的技能：落雷 =====================
// 流程：每 intervalSec 秒选一个落点 → 地面高亮出最外圈圆环（预警 warnSec 秒）
//       → 闪电劈下、做一次圆形命中判定 → 整体消散。
//
// 【特效方案的取舍】目标是"占用小"和"看得过去"之间取平衡：
//   · 闪电用 3 套**预生成**的锯齿管（TubeGeometry），运行时只切几何体、绝不重建
//     → 每次落雷 0 次几何体分配，不会引起 GC 卡顿
//   · 核心（白）+ 外层辉光（青，叠加混合）双层，比单层管子立体很多，代价只是翻倍的面数
//   · 全部用 MeshBasicMaterial（不受光照影响）→ 自带"发光"观感，
//     而且**不需要加 PointLight**（动态增删灯光会触发材质重编译、造成卡顿）
//   · 单个闪电约 20×5×2 = 200 面，3 套双层合计约 1200 面；地面圆环/填充/闪光各 1 个 draw call
//   · 所有网格只创建一次，靠 visible / opacity / scale 复用

import * as THREE from 'three';
import { CONFIG, MAP_LIMIT } from './config.js';
import { heightAt } from './terrain.js';
import { isSnowActive, getSnowHeightAt } from './weather-snow.js';

/**
 * 该点的"可见地面"高度 —— 暴雪时是**积雪表面**，其它天气就是普通地面。
 *
 * [新] 为什么需要它：预警圈原来贴在 heightAt + 0.03 ✗
 *      而暴雪地图的地面积雪有 0.4 米厚 ✗ → 预警圈被雪**完全盖住** ✗
 *      玩家看不到落雷预警，等于机制失效 ✗✗
 *      （需求："落雷预警圈被积雪覆盖，改为在积雪高度表面预警"）
 *
 * ⚠️ **只在暴雪生效**（需求明确要求）——
 *    其它天气 isSnowActive() 为 false，返回值和以前一模一样 ✓
 */
function groundSurfaceY(x, z) {
  const base = heightAt(x, z);
  if (!isSnowActive()) return base;
  return base + getSnowHeightAt(x, z);
}

const L = CONFIG.lightning;

// [无障碍] 系统开了"减弱动效"时，落雷不做高频明暗抖动。
//   原因：落雷阶段原本用 sin(t × 90) 做闪烁，换算约 14Hz —— 正好落在
//   3–30Hz 这个光敏性癫痫的风险区间里（WCAG 2.1 成功标准 2.3.1 限制的就是这个范围）。
//   开启后闪电保持稳定亮度，画面冲击力保留，只是不闪。
const REDUCE_MOTION = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
  : false;

// ---------- 复用的几何体与材质 ----------

let built = false;

let ringMesh = null;
let discMesh = null;
let flashMesh = null;
let boltVariants = [];      // [{ core, glow }]

let ringMat = null;
let discMat = null;
let flashMat = null;

/** 生成一条锯齿状闪电曲线，两端收敛、中段抖动最大 */
function makeBoltCurve(height) {
  const segs = 9;                                   // 折点越多越像闪电（不再是一根直筒）
  const pts = [new THREE.Vector3(0, height, 0)];

  for (let i = 1; i < segs; i++) {
    const t = i / segs;
    const jitter = Math.sin(t * Math.PI) * 2.4;     // 中段最歪，两端（起点/落地点）收拢
    pts.push(new THREE.Vector3(
      (Math.random() - 0.5) * jitter * 2,
      height * (1 - t),
      (Math.random() - 0.5) * jitter * 2
    ));
  }

  pts.push(new THREE.Vector3(0, 0, 0));
  return new THREE.CatmullRomCurve3(pts);
}

// ---------- 侧雷的视觉套件 ----------

// 侧雷的两套视觉（左右各一套，因为左右两侧是同时落雷的）
let smallKits = [];

/**
 * 造一套「小落雷」的视觉：小预警圈 + 淡填充 + 落地亮斑 + N 套缩小版闪电。
 *
 * 【省资源的做法】闪电直接复用主雷预生成的 TubeGeometry，
 * 只换材质 + 把 holder 整体 scale 到 0.5 —— 也就是"缩小一倍"。
 * 所以侧雷**不新增任何几何体**，只多几个 mesh 和材质。
 */
function buildSmallKit(scene, boltGeometries) {
  const SEC = L.secondary;
  const r = SEC.radius;
  // [改] 最外圈线宽**不跟着 scale 缩**，直接用和主雷一样的宽度。
  //   需求要求"边线改得和主雷一样粗，确保玩家看清界限" —— 之前跟着缩到 0.08 米，
  //   小圈 + 细线很难判断自己站没站进去。判定半径本来就是 0.8 米，
  //   线越清楚，玩家越敢主动往里踩（这个机制是给奖励的，看得准才敢用）。
  const ringW = L.ringWidth;

  const ringGeo = new THREE.RingGeometry(r - ringW, r, 48);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: SEC.color, transparent: true, opacity: 0.9,
    side: THREE.DoubleSide, depthWrite: false
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.renderOrder = 2;

  const discGeo = new THREE.CircleGeometry(r, 40);
  discGeo.rotateX(-Math.PI / 2);
  const discMat = new THREE.MeshBasicMaterial({
    color: SEC.color, transparent: true, opacity: 0.1,
    side: THREE.DoubleSide, depthWrite: false
  });
  const disc = new THREE.Mesh(discGeo, discMat);
  disc.renderOrder = 1;

  const flashGeo = new THREE.CircleGeometry(r * 0.85, 32);
  flashGeo.rotateX(-Math.PI / 2);
  const flashMat = new THREE.MeshBasicMaterial({
    color: SEC.coreColor, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false
  });
  const flash = new THREE.Mesh(flashGeo, flashMat);
  flash.renderOrder = 3;

  const bolts = [];
  for (let i = 0; i < boltGeometries.length; i++) {
    const core = new THREE.Mesh(
      boltGeometries[i].core,
      new THREE.MeshBasicMaterial({ color: SEC.coreColor, transparent: true, opacity: 1, depthWrite: false })
    );
    core.renderOrder = 5;

    const glow = new THREE.Mesh(
      boltGeometries[i].glow,
      new THREE.MeshBasicMaterial({
        color: SEC.color, transparent: true, opacity: 0.4,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
      })
    );
    glow.renderOrder = 4;

    const holder = new THREE.Group();
    holder.add(glow, core);
    holder.scale.setScalar(SEC.scale);   // ←「缩小一倍」：高度和粗细一起减半
    holder.visible = false;
    scene.add(holder);

    bolts.push({ holder, core, glow });
  }

  scene.add(disc, ring, flash);
  ring.visible = false;
  disc.visible = false;
  flash.visible = false;

  return {
    ring, ringMat, disc, discMat, flash, flashMat, bolts,
    activeBolt: null,
    target: new THREE.Vector3(),
    phase: 'idle',      // 每个槽位有**自己**的生命周期，所以两轮可以重叠
    phaseTime: 0
  };
}

// ---------- 主雷的构建 ----------

function build(scene) {
  if (built) return;

  const { radius } = L;

  // ---- 地面：最外圈高亮圆环 + 一层很淡的填充（帮助看清范围）----
  const ringGeo = new THREE.RingGeometry(radius - L.ringWidth, radius, 72);
  ringGeo.rotateX(-Math.PI / 2);                    // 平铺到地面
  ringMat = new THREE.MeshBasicMaterial({
    color: L.color,
    transparent: true,
    opacity: 0.9,
    side: THREE.DoubleSide,
    depthWrite: false                               // 半透明不写深度，避免和地面打架
  });
  ringMesh = new THREE.Mesh(ringGeo, ringMat);

  const discGeo = new THREE.CircleGeometry(radius, 64);
  discGeo.rotateX(-Math.PI / 2);
  discMat = new THREE.MeshBasicMaterial({
    color: L.color,
    transparent: true,
    opacity: 0.1,
    side: THREE.DoubleSide,
    depthWrite: false
  });
  discMesh = new THREE.Mesh(discGeo, discMat);

  // ---- 落地闪光：一瞬间撑开的亮斑，用叠加混合 ----
  const flashGeo = new THREE.CircleGeometry(radius * 0.85, 48);
  flashGeo.rotateX(-Math.PI / 2);
  flashMat = new THREE.MeshBasicMaterial({
    color: L.coreColor,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });
  flashMesh = new THREE.Mesh(flashGeo, flashMat);
  flashMesh.renderOrder = 3;

  // ---- 闪电本体：预生成 N 套，每套是「白色核心 + 青色辉光」双层管 ----
  // 几何体收集起来，侧雷要复用它们（只换材质 + 整体缩放），这样侧雷**不新增任何几何体**
  const boltGeometries = [];
  for (let i = 0; i < L.variants; i++) {
    const curve = makeBoltCurve(L.boltHeight);
    const coreGeo = new THREE.TubeGeometry(curve, 20, L.boltRadius, 5, false);
    const glowGeo = new THREE.TubeGeometry(curve, 20, L.glowRadius, 5, false);
    boltGeometries.push({ core: coreGeo, glow: glowGeo });

    const core = new THREE.Mesh(
      coreGeo,
      new THREE.MeshBasicMaterial({ color: L.coreColor, transparent: true, opacity: 1, depthWrite: false })
    );
    core.renderOrder = 5;

    const glow = new THREE.Mesh(
      glowGeo,
      new THREE.MeshBasicMaterial({
        color: L.color,
        transparent: true,
        opacity: 0.4,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide
      })
    );
    glow.renderOrder = 4;

    const holder = new THREE.Group();
    holder.add(glow, core);
    holder.visible = false;
    scene.add(holder);

    boltVariants.push({ holder, core, glow });
  }

  // 圆环虽然透明，但要压在地面之上；用 renderOrder 保证顺序稳定
  ringMesh.renderOrder = 2;
  discMesh.renderOrder = 1;

  scene.add(discMesh, ringMesh, flashMesh);
  ringMesh.visible = false;
  discMesh.visible = false;
  flashMesh.visible = false;

  // ---- 侧雷槽位 ----
  // 一轮用 2 个槽位（左右各一）。演出时长（warn+strike+fade）可能**超过**间隔，
  // 那时两轮会在时间上重叠，所以槽位数要够"最多几轮同时在场"用。
  // 这里按公式算，以后调 config 里的三个时长会自动跟着变，不会漏。
  const SEC = L.secondary;
  const roundLen = SEC.warnSec + SEC.strikeSec + SEC.fadeSec;
  const concurrentRounds = Math.max(1, Math.ceil(roundLen / SEC.pairIntervalSec));
  const kitCount = 2 * concurrentRounds;
  smallKits = [];
  for (let i = 0; i < kitCount; i++) smallKits.push(buildSmallKit(scene, boltGeometries));

  built = true;
}

// ---------- 状态 ----------

let phase = 'idle';        // 'idle' | 'warn' | 'strike' | 'fade'
let phaseTime = 0;
// [修] 原来用的是一个"只在待机阶段递减"的倒计时，而且是在动画播完之后才重置，
//      导致实际周期变成 intervalSec + 动画时长（15 + 1.18 ≈ 16.2 秒），不是 15 秒。
//      现在改成**一直推进的周期计时器**：动画播放期间它也在走，
//      所以"两次落雷之间的间隔"恒等于 intervalSec。
let cycleTimer = 0;
// 从上电开始的"游戏时间"累计，只用于记录侧雷每轮的起手时刻（便于验证间隔是否精确）
let gameClock = 0;
const target = new THREE.Vector3();
let activeBolt = null;

function hideAll() {
  ringMesh.visible = false;
  discMesh.visible = false;
  flashMesh.visible = false;
  boltVariants.forEach((v) => { v.holder.visible = false; });
}

export function initLightning(scene) {
  build(scene);
  resetLightning();
}

export function resetLightning() {
  if (!built) return;
  phase = 'idle';
  phaseTime = 0;
  // 让"开局后第一次落雷"发生在 firstDelaySec 秒处
  cycleTimer = Math.max(0, L.intervalSec - L.firstDelaySec);
  target.set(0, 0, 0);
  activeBolt = null;
  hideAll();

  // 侧雷也一起清掉（含还没排到的）
  secState.pending = 0;
  secState.timer = 0;
  secState.phase = 'idle';
  secState.phaseTime = 0;
  hideSecondary();
}

/**
 * 星见雅当前的"前进方向"（单位向量）。
 * 移动时用移动方向；站着不动时没有移动方向，退回到"面朝方向"。
 * 主雷（前方 4 米）和侧雷（左右 3 米）都用它，保证两者参照同一个方向。
 */
function playerDirection(ctx) {
  const md = ctx.moveDir;
  let dx, dz;

  if (ctx.isMoving && md && (md.x !== 0 || md.z !== 0)) {
    dx = md.x;
    dz = md.z;
  } else {
    dx = Math.sin(ctx.playerYaw);
    dz = Math.cos(ctx.playerYaw);
  }

  const len = Math.hypot(dx, dz) || 1;
  return { x: dx / len, z: dz / len };
}

/** 把落点夹回地图内，免得圈画在墙外 */
function clampTarget(x, z) {
  return {
    x: Math.max(-MAP_LIMIT, Math.min(MAP_LIMIT, x)),
    z: Math.max(-MAP_LIMIT, Math.min(MAP_LIMIT, z))
  };
}

/**
 * 选出主雷落点：星见雅当前移动方向的**前方** leadDistance 米。
 */
function computeTarget(ctx) {
  const dir = playerDirection(ctx);
  const p = clampTarget(
    ctx.playerPosition.x + dir.x * L.leadDistance,
    ctx.playerPosition.z + dir.z * L.leadDistance
  );
  target.set(p.x, 0, p.z);
}

function enterWarn(ctx, forcedX, forcedZ, withSecondary = true) {
  phase = 'warn';
  phaseTime = 0;

  if (typeof forcedX === 'number' && typeof forcedZ === 'number') {
    // 指定落点（联机里玩家用鼠标选的位置）
    const p = clampTarget(forcedX, forcedZ);
    target.set(p.x, 0, p.z);
  } else {
    computeTarget(ctx);
  }

  // 预警圈、地面填充、闪电都贴在**落点处的地形高度**上（有起伏之后不能再用固定的 0）
  const gy = groundSurfaceY(target.x, target.z);   // 暴雪时 = 雪面
  ringMesh.position.set(target.x, gy + 0.03, target.z);
  discMesh.position.set(target.x, gy + 0.03, target.z);
  ringMesh.visible = true;
  discMesh.visible = true;

  // 随机挑一套闪电形状，绕 Y 随机转一下，免得每次都长一样
  activeBolt = boltVariants[(Math.random() * boltVariants.length) | 0];
  activeBolt.holder.position.set(target.x, gy, target.z);   // 闪电底部正好落在地面上
  activeBolt.holder.rotation.y = Math.random() * Math.PI * 2;

  // 排上侧雷：主雷起手后 delaySec 秒开始，左右各 pairs 次、间隔 pairIntervalSec
  //   联机里大雷由玩家自己选点释放，节奏由玩家控制 —— 不再自动跟两组小雷
  if (withSecondary) scheduleSecondary();
}

// ===================== 侧雷 =====================
// 规则（见 config.js 的 lightning.secondary）：
//   主雷起手后 delaySec 秒 → 在星见雅"当前移动方向"的左右两侧各 lateralOffset 米处，
//   各落 pairs 次小落雷（左右同时，同一侧两次间隔 pairIntervalSec，下落前 warnSec 秒预警）。
//   命中效果不是惩罚，而是给星见雅**减少剩余的冲刺冷却**（最低减到 0，不会变负），
//   所以它是个"看得见、算得准就敢去踩"的正向机制。
//
// 【为什么要做成"每个小雷独立生命周期"】
//   warnSec + strikeSec + fadeSec 可能比 pairIntervalSec 长（例如 0.6+0.14+0.2=0.94 > 0.7），
//   于是两轮会在时间上重叠。如果用一个"全体共用"的状态机，重叠时第二轮会把第一轮顶掉，
//   间隔就会被拖长。改成每个槽位各有一套 phase/phaseTime 后，重叠天然成立，
//   只要槽位数量够用就行（数量在 build() 里按公式算）。

/** 把一个槽位恢复到空闲（隐藏所有网格） */
function resetKit(kit) {
  kit.phase = 'idle';       // 'idle' | 'warn' | 'strike' | 'fade'
  kit.phaseTime = 0;
  kit.ring.visible = false;
  kit.disc.visible = false;
  kit.flash.visible = false;
  kit.flashMat.opacity = 0;
  for (const b of kit.bolts) b.holder.visible = false;
  kit.activeBolt = null;
}

function hideSecondary() {
  for (const kit of smallKits) resetKit(kit);
}

// 排期状态。roundTimes 记录每轮起手的游戏时刻，只用于验证（间隔是否精确）
const secState = {
  pending: 0,        // 还剩几轮
  timer: 0,          // 距下一轮起手还有多久（一直推进 → 起手到起手恒为 pairIntervalSec）
  nextKitIndex: 0,   // 下一轮该用哪一组槽位（轮着用，重叠时互不覆盖）
  roundTimes: []
};

function scheduleSecondary() {
  const SEC = L.secondary;
  secState.pending = SEC.pairs;
  secState.timer = SEC.delaySec;
  secState.nextKitIndex = 0;
  secState.roundTimes.length = 0;
  hideSecondary();
}

/**
 * 开一轮：挑两个槽位，在星见雅左右两侧同时亮起预警圈。
 * 槽位**轮着用**，所以两轮重叠时各占一组、互不干扰。
 */
function startSecondaryRound(ctx) {
  const SEC = L.secondary;

  const pairsOfKits = Math.max(1, smallKits.length / 2);
  const base = (secState.nextKitIndex % pairsOfKits) * 2;
  secState.nextKitIndex += 1;

  const left = smallKits[base];
  const right = smallKits[base + 1];
  if (!left || !right) return;   // 槽位不足（不该发生：数量是按公式算的）

  // 落点方向：前进方向的**斜前方 45°**，左前方与右前方各一处。
  //   做法 = 把「前进方向」和「垂线方向」相加再归一化 —— 两个互相垂直的单位向量相加，
  //   结果正好是角平分线方向，也就是各偏 45°。乘 lateralOffset 后到角色的距离就是该值。
  //   [新] 再沿**前进方向**整体前移 forwardOffset 米（"往角色移动方向前移"）。
  //        dir 是单位向量，所以这一项就是精确的米数，不会受 lateralOffset 影响。
  const dir = playerDirection(ctx);
  const perpX = -dir.z;
  const perpZ = dir.x;
  const fwd = SEC.forwardOffset ?? 0;

  const diagDir = (sign) => {
    const dx = dir.x + perpX * sign;
    const dz = dir.z + perpZ * sign;
    const len = Math.hypot(dx, dz) || 1;
    return { x: dx / len, z: dz / len };
  };

  const place = (kit, sign) => {
    const d = diagDir(sign);
    const p = clampTarget(
      ctx.playerPosition.x + d.x * SEC.lateralOffset + dir.x * fwd,
      ctx.playerPosition.z + d.z * SEC.lateralOffset + dir.z * fwd
    );
    kit.target.set(p.x, 0, p.z);
    kit.phase = 'warn';
    kit.phaseTime = 0;

    // 同样贴在地表 —— 暴雪时是**雪面**，否则预警圈会被雪盖住
    const gy = groundSurfaceY(p.x, p.z);
    kit.ring.position.set(p.x, gy + 0.03, p.z);
    kit.disc.position.set(p.x, gy + 0.03, p.z);
    kit.ring.visible = true;
    kit.disc.visible = true;

    kit.activeBolt = kit.bolts[(Math.random() * kit.bolts.length) | 0];
    kit.activeBolt.holder.position.set(p.x, gy, p.z);
    kit.activeBolt.holder.rotation.y = Math.random() * Math.PI * 2;
  };

  place(left, 1);    // 斜前方一侧
  place(right, -1);  // 斜前方另一侧
  secState.roundTimes.push(gameClock);
  if (secState.roundTimes.length > 6) secState.roundTimes.shift();
}

/** 单个槽位落地：亮闪电 + 做一次圆形判定 */
function kitEnterStrike(kit, ctx) {
  const SEC = L.secondary;
  kit.phase = 'strike';
  kit.phaseTime = 0;

  if (kit.activeBolt) kit.activeBolt.holder.visible = true;
  kit.flash.position.set(kit.target.x, groundSurfaceY(kit.target.x, kit.target.z) + 0.05, kit.target.z);
  kit.flash.visible = true;

  // 圆形判定（只看 XZ 平面，跳起来也躲不掉）
  const dx = ctx.playerPosition.x - kit.target.x;
  const dz = ctx.playerPosition.z - kit.target.z;
  if (dx * dx + dz * dz <= SEC.radius * SEC.radius) {
    if (ctx.onSecondaryHit) ctx.onSecondaryHit();
  }
}

/** 单个槽位的视觉推进 */
function kitVisuals(kit) {
  const SEC = L.secondary;

  if (kit.phase === 'warn') {
    const t = kit.phaseTime / Math.max(SEC.warnSec, 1e-6);
    const pulse = 0.5 + 0.5 * Math.sin(kit.phaseTime * (4 + 9 * t) * Math.PI * 2);
    kit.ringMat.opacity = 0.45 + 0.5 * pulse;
    kit.discMat.opacity = 0.05 + 0.10 * pulse;

  } else if (kit.phase === 'strike') {
    const k = 1 - kit.phaseTime / SEC.strikeSec;
    const flicker = REDUCE_MOTION ? 1 : (Math.sin(kit.phaseTime * 90) > -0.25 ? 1 : 0.3);
    kit.ringMat.opacity = 1;
    kit.discMat.opacity = 0.18;
    if (kit.activeBolt) {
      kit.activeBolt.core.material.opacity = k * flicker;
      kit.activeBolt.glow.material.opacity = 0.55 * k * flicker;
    }
    kit.flash.scale.setScalar(0.35 + (1 - k) * 1.1);
    kit.flashMat.opacity = Math.max(0, 0.85 * k);

  } else if (kit.phase === 'fade') {
    const k = 1 - kit.phaseTime / SEC.fadeSec;
    kit.ringMat.opacity = 0.85 * k;
    kit.discMat.opacity = 0.15 * k;
    if (kit.activeBolt) {
      kit.activeBolt.core.material.opacity = 0.5 * k;
      kit.activeBolt.glow.material.opacity = 0.3 * k;
    }
    kit.flashMat.opacity = 0;
  }
}

/** 单个槽位的状态推进 */
function updateKit(kit, dt, ctx) {
  if (kit.phase === 'idle') return;
  const SEC = L.secondary;

  kit.phaseTime += dt;
  kitVisuals(kit);

  if (kit.phase === 'warn') {
    if (kit.phaseTime >= SEC.warnSec) kitEnterStrike(kit, ctx);
  } else if (kit.phase === 'strike') {
    if (kit.phaseTime >= SEC.strikeSec) {
      kit.phase = 'fade';
      kit.phaseTime = 0;
    }
  } else if (kit.phase === 'fade') {
    if (kit.phaseTime >= SEC.fadeSec) resetKit(kit);
  }
}

function updateSecondary(dt, ctx) {
  if (smallKits.length === 0) return;
  const SEC = L.secondary;

  // 排期：计时一直推进，**不再等上一轮演完** —— 演出可能比间隔长，那时两轮本来就该重叠。
  // 槽位数量已按"最多几轮同时在场"算好（见 build()）。
  if (secState.pending > 0) {
    secState.timer -= dt;
    if (secState.timer <= 0) {
      secState.timer += SEC.pairIntervalSec;
      secState.pending -= 1;
      startSecondaryRound(ctx);
    }
  }

  // 每个槽位独立推进
  for (const kit of smallKits) updateKit(kit, dt, ctx);
}

function enterStrike(ctx) {
  phase = 'strike';
  phaseTime = 0;

  activeBolt.holder.visible = true;
  flashMesh.position.set(target.x, groundSurfaceY(target.x, target.z) + 0.05, target.z);
  flashMesh.visible = true;

  // ---- 圆形命中判定（只看 XZ 平面：跳起来也躲不掉雷电）----
  // [重要] 判定本身**无条件执行**，lethal 只决定"命中之后怎么处理"。
  //   之前把整个判定包在 if (L.lethal) 里，结果 lethal 一关就完全不判定了，
  //   连"命中减速"也一起失效。
  const dx = ctx.playerPosition.x - target.x;
  const dz = ctx.playerPosition.z - target.z;
  if (dx * dx + dz * dz <= L.radius * L.radius) {
    if (ctx.onHit) ctx.onHit();
  }
}

function updateVisuals() {
  if (phase === 'warn') {
    // 越接近落雷，闪得越急促（给玩家"要来了"的紧迫感）
    const t = phaseTime / L.warnSec;
    const hz = 3 + 10 * t;
    const pulse = 0.5 + 0.5 * Math.sin(phaseTime * hz * Math.PI * 2);
    ringMat.opacity = 0.45 + 0.5 * pulse;
    discMat.opacity = 0.05 + 0.10 * pulse;

  } else if (phase === 'strike') {
    const k = 1 - phaseTime / L.strikeSec;             // 1 → 0
    ringMat.opacity = 1;
    discMat.opacity = 0.18;
    // 高频明暗抖动，模拟闪电的闪烁。开了"减弱动效"就固定为常量亮度（见文件顶部说明）
    const flicker = REDUCE_MOTION ? 1 : (Math.sin(phaseTime * 90) > -0.25 ? 1 : 0.3);
    activeBolt.core.material.opacity = k * flicker;
    activeBolt.glow.material.opacity = 0.55 * k * flicker;

    // 落地亮斑：迅速撑开再收
    const f = 1 - k;
    const s = 0.35 + f * 1.1;
    flashMesh.scale.setScalar(s);
    flashMat.opacity = Math.max(0, 0.85 * k);

  } else if (phase === 'fade') {
    const k = 1 - phaseTime / L.fadeSec;               // 1 → 0
    ringMat.opacity = 0.85 * k;
    discMat.opacity = 0.15 * k;
    activeBolt.core.material.opacity = 0.5 * k;
    activeBolt.glow.material.opacity = 0.3 * k;
    flashMat.opacity = 0;
  }
}

/**
 * @param ctx {
 *   playerPosition, moveDir, isMoving, playerYaw, onHit
 * }
 */
/**
 * 【时停专用】只推进"冷却"，不推进任何落雷动画。
 *
 * 需求：
 *   · 冻结期间**已经生成的落雷**停在原处（phase / phaseTime 都不动）
 *   · 但**冷却计时照常走** —— 如果在冻结期间冷却好了，解冻后立刻释放
 *   · 释放完之后 cycleTimer 从那一刻重新计（updateLightning 里已有 `-= intervalSec`）
 *
 * 所以这个函数**只碰 cycleTimer**，其他状态一个都不改。
 * 解冻后调用 updateLightning()，如果 cycleTimer 已超 interval 会立即 enterWarn。
 */
export function tickLightningCooldown(dt) {
  if (!built) return;
  gameClock += dt;      // 视觉用的总时钟也跟着走一点，避免解冻后动画"跳帧"
  cycleTimer += dt;     // ← 关键：冷却继续累积
}

/**
 * @param {boolean} auto 是否允许到点自动落雷。
 *   单机 true（原行为）；联机 false —— 落雷只由玩家按 E + 鼠标手动触发，
 *   但状态机（预警→劈下→消散）仍要照常推进，否则一次释放就卡在某一阶段。
 */
export function updateLightning(dt, ctx, auto = true) {
  if (!built) return;

  gameClock += dt;

  // 侧雷独立于主雷的时间线，每帧都要推（包括主雷处于任何阶段时）
  updateSecondary(dt, ctx);

  // 冷却只在 idle 阶段累积 —— 需求明确要求"从释放完那次之后重新计算冷却"，
  // 所以 warning / strike / fade 这三段动画期间**不计时**。
  // （原设计是"始终推进 = 起手到起手恒为 intervalSec"，和需求相反，已改。）
  if (phase === 'idle') {
    if (auto) {
      cycleTimer += dt;
      if (cycleTimer >= L.intervalSec) {
        cycleTimer = 0;              // 起手即归零，本次释放结束后从头计
        enterWarn(ctx);
      }
    }
    return;
  }

  phaseTime += dt;
  updateVisuals();

  if (phase === 'warn') {
    if (phaseTime >= L.warnSec) enterStrike(ctx);

  } else if (phase === 'strike') {
    if (phaseTime >= L.strikeSec) {
      phase = 'fade';
      phaseTime = 0;
      flashMat.opacity = 0;
    }

  } else if (phase === 'fade') {
    if (phaseTime >= L.fadeSec) {
      hideAll();
      phase = 'idle';
      phaseTime = 0;
      // 注意：这里**不重置计时器** —— 它一直在跑，动画时间不该被算进间隔里
    }
  }
}

// ---------- 调试/测试用 ----------

export function getLightningState() {
  return {
    phase,
    phaseTime,
    cycleTimer,
    nextCastIn: Math.max(0, L.intervalSec - cycleTimer),
    reduceMotion: REDUCE_MOTION,       // 无障碍开关是否生效（便于验证）
    target: { x: target.x, z: target.z },
    ringVisible: ringMesh ? ringMesh.visible : false,
    ringOpacity: ringMat ? ringMat.opacity : 0,
    boltVisible: activeBolt ? activeBolt.holder.visible : false,

    // ---- 侧雷 ----
    secondaryPending: secState.pending,
    secondaryTimer: secState.timer,
    secondaryKitCount: smallKits.length,
    secondaryPhases: smallKits.map((k) => k.phase),
    // 聚合相位：优先反映"最紧急"的那个槽位，方便一眼看出当前有没有在落雷
    secondaryPhase: smallKits.some((k) => k.phase === 'strike') ? 'strike'
      : smallKits.some((k) => k.phase === 'warn') ? 'warn'
        : smallKits.some((k) => k.phase === 'fade') ? 'fade' : 'idle',
    // 当前正在预警的落点
    secondaryTargets: smallKits.filter((k) => k.phase === 'warn').map((k) => ({ x: k.target.x, z: k.target.z })),
    secondaryRingVisible: smallKits.filter((k) => k.ring.visible).length,
    // 各轮起手的游戏时刻：相邻两值之差 = 真实的"起手到起手"间隔（精确，不受轮询误差影响）
    secondaryRoundTimes: [...secState.roundTimes],
    secondaryScale: smallKits.length ? smallKits[0].bolts[0].holder.scale.x : null,
    // 地面圈最外圈的线宽（从几何体参数反推，用来确认"和主雷一样粗"）
    secondaryRingWidth: smallKits.length ? ringWidthOf(smallKits[0]) : null
  };
}

function ringWidthOf(kit) {
  const p = kit.ring.geometry.parameters;
  return p.outerRadius - p.innerRadius;
}

/** 立刻触发一次（测试用；正常游玩靠周期计时器） */
export function forceCast(ctx) {
  if (!built || phase !== 'idle') return false;
  cycleTimer = 0;          // 手动触发时把周期也归零，免得紧接着又自动来一次
  enterWarn(ctx);
  return true;
}

/**
 * 在**指定位置**立刻触发一次主雷（联机模式：玩家用鼠标选落点）。
 * @param {object} ctx
 * @param {number} x
 * @param {number} z
 * @returns {boolean} 是否成功起手（正在落雷中会返回 false）
 */
export function forceCastAt(ctx, x, z, withSecondary = true) {
  if (!built || phase !== 'idle') return false;
  cycleTimer = 0;
  enterWarn(ctx, x, z, withSecondary);
  return true;
}

/**
 * [联机] 在指定位置放**一颗小雷**（侧雷系统里的单个槽位）。
 *   和大雷一样走 warn → strike → fade 三段，但只放一个、落点由玩家指定。
 * @returns {boolean} 是否有空闲槽位（槽位都在忙时返回 false）
 */
export function forceSmallAt(ctx, x, z) {
  if (!built || !smallKits.length) return false;

  const kit = smallKits.find((k) => k.phase === 'idle');
  if (!kit) return false;

  const p = clampTarget(x, z);
  kit.target.set(p.x, 0, p.z);
  kit.phase = 'warn';
  kit.phaseTime = 0;

  const gy = groundSurfaceY(p.x, p.z);
  kit.ring.position.set(p.x, gy + 0.03, p.z);
  kit.disc.position.set(p.x, gy + 0.03, p.z);
  kit.ring.visible = true;
  kit.disc.visible = true;

  kit.activeBolt = kit.bolts[(Math.random() * kit.bolts.length) | 0];
  kit.activeBolt.holder.position.set(p.x, gy, p.z);
  kit.activeBolt.holder.rotation.y = Math.random() * Math.PI * 2;

  return true;
}

/** 跳到落雷那一刻（测试用） */
export function forceStrike(ctx) {
  if (!built) return false;
  if (phase === 'idle') computeTarget(ctx);
  enterStrike(ctx);
  return true;
}
