// ===================== 敌人追踪：沿"角色移动路线"追踪 + 直线捷径 =====================
//
// 【规则（按需求）】
//   ① 敌人沿**角色走过的路线**（面包屑）追踪
//   ② 每 losCheckIntervalSec（默认 0.1 秒）判定一次：
//        "敌人 → 角色"的直线路径上有没有**碰撞线阻挡**
//        没有阻挡 → 这一段直接走直线（抄近路）
//        有阻挡   → 继续沿角色移动路线追
//
// 【为什么要"沿路线"而不是"朝目标"】
//   角色走过的路线**天然是一条可行走的路**（他自己走通了），
//   所以敌人照着走绝不会卡在墙里，也不需要预先算路径。
//   缺点是要绕远 —— 所以再用直线做捷径，能抄就抄。
//
// 【卡住怎么办（三层兜底，逐级升级）】
//   ① 连续卡住 0.4 秒 → **快速恢复**：暂时禁用捷径（shortcutBlockSec）
//                        + 把路线索引重新接到离敌人最近的路点（允许后退）
//   ② 连续卡住 0.5 秒 → **深度纠错**：重算一条**不穿过任何碰撞线**的路线
//                        （从角色出发做反向 BFS 流场，见 collision.js），沿着它走
//                        （最多走 pathModeMaxSec，或恢复自由移动 0.4 秒后自动退出）
//   ③ 落后时不"往前看"目标点（trailLookAheadNearDist），避免斜切内角切进墙里
//
//   注意：卡住检测**不分模式** —— 用直线捷径时也会卡
//   （losProbeRadius 比身体半径小，判定"这条缝能过"但身体过不去）。
//
// ⚠️⚠️ 2026-10-11 记录一次**失败的尝试**（免得以后重复踩）：
//   曾把"流场"从兜底升级成**主路径**（直线被挡就改走流场），理由是"BFS 是最短路径、
//   且只走敌人的可通行格，理论上既不卡又是最优"。**实测反而卡得更频繁，已全部回退。**
//   原因：流场给的是**格子中心**的方向，格宽约 0.46 米、敌人身体半径 0.45 米 ——
//   窄处会把敌人往"贴着墙"的方向带；而面包屑用的是角色**实际**走过的点，
//   天然离墙留了 0.45 米余量。**在这个场景下"跟着人走"比"算最短"更可靠。**
//   同批试的还有 `losProbeRadius: 0.25 → 0.45`（对齐身体半径），也一起回退了 ——
//   探针变粗会让大量原本能走的直线被判"被挡"，频繁切到绕路逻辑，绕路本身更容易蹭墙。

import { CONFIG } from './config.js';
import { isCollisionReady, isBlockedAt, rebuildFlowFieldNow, updateFlowField, flowDirectionAt } from './collision.js';

// 流场方向写到这里（复用的临时对象，避免每帧分配）
const _flowDir = { x: 0, z: 0 };

/** 面包屑：角色走过的点。只保留最近 trailMaxPoints 个 */
let trail = [];
/** 敌人当前追到轨迹的第几个点 */
let trailIdx = 0;
/** 直线捷径的判定结果（每 losCheckIntervalSec 更新一次） */
let shortcut = false;
let losTimer = 0;
/** 上一次判定用的敌方位置：移动超过这个距离就提前重判（转身时反应更快） */
const LOS_REJUDGE_DIST = 2.0;
let bodyTimer = 0;       // 身体粗线 LOS 的计时器
let shortcutThin = false;  // 细线判定结果
let shortcutBody = false;  // 粗线（身体半径）判定结果
let losEnemyX = 0;
let losEnemyZ = 0;

// ---- 卡住检测 / 兜底状态 ----
let lastEx = null;            // 上次调用时敌人的位置（用来算"这一帧有没有动"）
let lastEz = null;
let stuckTimer = 0;           // **连续**卡住时长 —— 一旦动起来就清零（与其他计时器独立）
let quickRecovered = false;   // 本轮卡住里是否已经做过"快速恢复"
let pathRebuilt = false;      // 本轮卡住里是否已经触发过"深度纠错"
let shortcutBlockTimer = 0;   // > 0 时禁用直线捷径
let pathModeTimer = 0;        // > 0 表示正在走"纠错路线"（流场）
let pathModeClearTimer = 0;   // 纠错模式里"已经恢复自由移动"的累计时长
let stuckCount = 0;           // 累计卡住次数（调试用）
let pathRebuildCount = 0;     // 累计触发深度纠错次数（调试用）
// ---- 落后补偿（橡皮筋）----
let catchUpActive = false;    // 是否正在"落后加速"
let catchUpTimer = 0;         // 距离超标已经持续了多久
let catchUpDist = 0;          // 敌人到角色路线的最近距离（调试用）
let lastMode = 'idle';        // 上次返回的决策（调试用）
// ---- [新] 面包屑可达性探测（连到最远的能直达的点）----
let reachIdx = -1;            // 能直达的面包屑下标（-1 = 没有）
let reachTimer = 0;           // 节流计时
let reachChecks = 0;          // 上次扫了几个点（调试用）
let reachMs = 0;              // 上次扫描耗时 ms（调试用）
let lastTarget = null;        // 上次真正瞄准的点（调试用：验证"落后时有没有切内角"）

function PF() {
  return CONFIG.enemy.pathfinding || {};
}

/** 清空（开始新一局时调用） */
export function resetEnemyPath() {
  reachIdx = -1;
  reachTimer = 0;
  reachChecks = 0;
  reachMs = 0;
  trail = [];
  trailIdx = 0;
  shortcut = false;
  losTimer = 0;
  losEnemyX = 0;
  losEnemyZ = 0;
  lastEx = null;
  lastEz = null;
  stuckTimer = 0;
  quickRecovered = false;
  pathRebuilt = false;
  shortcutBlockTimer = 0;
  pathModeTimer = 0;
  pathModeClearTimer = 0;
  stuckCount = 0;
  pathRebuildCount = 0;
  catchUpActive = false;
  catchUpTimer = 0;
  catchUpDist = 0;
  lastMode = 'idle';
  lastTarget = null;
}

/**
 * 本帧要不要给敌人加速（落后补偿 / 橡皮筋机制）。
 * 返回 1 表示不加速；返回 catchUp.multiplier 表示已触发加速。
 * 由 `updateEnemyPath` 在每帧维护状态，这里只负责对外读。
 */
export function getEnemyCatchUpMultiplier() {
  const CU = (CONFIG.enemy.pathfinding || {}).catchUp || {};
  if (CU.enabled === false || !catchUpActive) return 1;
  return CU.multiplier ?? 1.5;
}

/** 调试：落后补偿的状态快照 */
export function getEnemyCatchUpInfo() {
  const CU = (CONFIG.enemy.pathfinding || {}).catchUp || {};
  return {
    enabled: CU.enabled !== false,
    dist: +catchUpDist.toFixed(2),
    threshold: CU.distance ?? 30,
    timer: +catchUpTimer.toFixed(2),
    delaySec: CU.delaySec ?? 1,
    active: catchUpActive,
    multiplier: getEnemyCatchUpMultiplier()
  };
}

/** 每帧记录角色的位置，形成"移动路线" */
export function recordPlayerTrail(x, z) {
  const step = PF().trailSampleDist ?? 0.5;
  const last = trail.length ? trail[trail.length - 1] : null;
  if (last && Math.hypot(x - last.x, z - last.z) < step) return;
  trail.push({ x, z });

  const maxPts = PF().trailMaxPoints ?? 200;
  if (trail.length > maxPts) {
    // [修] 必须先算出"删了几个"再删。
    //   原来的写法是先 splice、再用 `trail.length - maxPts` 算偏移 ——
    //   而 splice 之后 trail.length 已经等于 maxPts 了，这个差值**恒为 0**，
    //   于是 trailIdx 永远不调整 ✗
    //   后果：trailIdx 会一路涨到越界（如 200，合法 0~199）并**永久卡在那儿**，
    //   之后"就近接入"和"推进路点"两个循环一次都不执行，
    //   目标点被 clamp 到最后一点 → 退化成"直线朝角色冲"，追踪彻底失效。
    //   角色走 100 米（≈ 开局 11 秒）就会触发。
    const removed = trail.length - maxPts;
    trail.splice(0, removed);
    trailIdx = Math.max(0, trailIdx - removed);
  }
}

/**
 * 直线路径上有没有碰撞线阻挡。
 *
 * 【"这条直线有多粗"由 losProbeRadius 决定，与敌人身体半径无关】
 *   沿线段采样，每点用这个半径探一次：
 *     · 半径越大 → 越保守（稍微擦到线就算"挡"），敌人更倾向于绕路
 *     · 半径越小 → 越激进（贴得很近也算"通"），敌人更倾向于抄直线
 *   当前 0.25 米 = 走廊半宽 0.25（总宽 0.5 米）。
 *   ⚠️ 它比敌人身体半径（0.45）小，所以**可能判"通"但身体过不去** ——
 *      这种情况靠下面的"卡住兜底"自愈（卡住 → 禁用捷径 → 回到路线上）。
 *
 *   采样步长取半径的一半，保证不会从两条线之间"漏过去"。
 */
// [改] 单次最多扫 90 个点：正序 45 + 倒序 45
const REACH_SCAN_EACH = 45;
const REACH_BUDGET_MS = 1.0;

/**
 * 从敌人出发，找**能直达**的面包屑点。
 *
 * [改] 正序、倒序**都扫**，两边都命中时**取下标更大的**（= 更新鲜的面包屑）：
 *   ① 正序：从 trailIdx 往后（近 → 远）—— 找到"最近的能直达点"
 *   ② 倒序：从最新往前（远 → 近）—— 找到"最新的能直达点"
 *   比较两者，取下标大的 ⇒ 能抄多远抄多远，但绝不吃回头路
 *   （正序从 trailIdx 往后、倒序从尾部往前，两者都在"前方"，只是远近不同）
 *
 * 两遍各自最多扫 REACH_SCAN_EACH(45) 个，合计上限 90。
 * 探针用**身体半径**（不是 losProbeRadius）—— 判的是"身体能不能走过去"。
 *
 * @returns {number} 面包屑下标，-1 表示一个都到不了
 */
function findFarthestReachable(ex, ez) {
  if (trail.length === 0) { reachChecks = 0; reachMs = 0; return -1; }
  const radius = CONFIG.player.collideRadius || 0.45;
  const nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = nowFn();
  let checks = 0;
  let fwdHit = -1;
  let bwdHit = -1;

  // ① 正序：从下一个目标往后扫，近 → 远
  const fwdStart = Math.min(Math.max(0, trailIdx + 1), Math.max(0, trail.length - 1));
  const fwdEnd = Math.min(trail.length, fwdStart + REACH_SCAN_EACH);
  for (let i = fwdStart; i < fwdEnd; i++) {
    checks++;
    if (checks > 1 && nowFn() - t0 > REACH_BUDGET_MS) break;
    const p = trail[i];
    if (!lineBlocked(ex, ez, p.x, p.z, radius)) { fwdHit = i; break; }
  }

  // ② 倒序：从最新点往前扫，远 → 近
  const bwdEnd = Math.max(0, trail.length - REACH_SCAN_EACH);
  for (let i = trail.length - 1; i >= bwdEnd; i--) {
    checks++;
    if (nowFn() - t0 > REACH_BUDGET_MS) break;
    const p = trail[i];
    if (!lineBlocked(ex, ez, p.x, p.z, radius)) { bwdHit = i; break; }
  }

  reachChecks = checks;
  reachMs = nowFn() - t0;
  // 取下标大的（更新鲜的面包屑）；两边都没命中时 Math.max(-1,-1) = -1
  return Math.max(fwdHit, bwdHit);
}

function lineBlocked(ax, az, bx, bz, radiusOverride) {
  const dx = bx - ax;
  const dz = bz - az;
  const dist = Math.hypot(dx, dz);
  if (dist < 1e-4) return false;
  // 最小夹一个很小的正数：半径 0 会让"圆 vs 线段"判定退化成永不命中，等于关掉检查
  const radius = Math.max(0.02, radiusOverride ?? PF().losProbeRadius ?? 0.25);
  const step = Math.max(0.1, radius * 0.5);
  const n = Math.min(400, Math.ceil(dist / step));
  for (let s = 1; s <= n; s++) {
    const t = s / n;
    if (isBlockedAt(ax + dx * t, az + dz * t, radius)) return true;
  }
  return false;
}

/**
 * 卡住检测（**不分模式**）+ 计时器推进。
 *
 * 【关键：stuckTimer 是"连续卡住时长"，不会因为触发过恢复就清零】
 *   以前一触发恢复就把计时清零，于是"卡住 0.4 秒"永远先于"卡住 0.5 秒"发生 ✗
 *   现在分开：stuckTimer 只在**敌人真的动了**的时候清零，
 *   两个恢复动作各自用 quickRecovered / pathRebuilt 标记"本轮是否做过"，
 *   所以"0.4 秒快速恢复 → 0.5 秒深度纠错"这个升级顺序能正常发生。
 */
function updateStuck(ex, ez, dt) {
  const P = PF();
  if (lastEx !== null) {
    const movedSq = (ex - lastEx) ** 2 + (ez - lastEz) ** 2;
    const eps = P.stuckMoveEps ?? 0.02;
    if (movedSq < eps * eps) {
      stuckTimer += dt;                 // 还在卡 → 继续累计
    } else {
      stuckTimer = 0;                   // 动了 → 新一轮重新计数
      quickRecovered = false;
      pathRebuilt = false;
    }
  }
  lastEx = ex;
  lastEz = ez;

  if (shortcutBlockTimer > 0) shortcutBlockTimer = Math.max(0, shortcutBlockTimer - dt);

  // 纠错路线模式的计时：到点退出；或者"已经恢复自由移动"满 0.4 秒也提前退出
  if (pathModeTimer > 0) {
    pathModeTimer = Math.max(0, pathModeTimer - dt);
    if (stuckTimer === 0) {
      pathModeClearTimer += dt;
      if (pathModeClearTimer >= 0.4) { pathModeTimer = 0; pathModeClearTimer = 0; }
    } else {
      pathModeClearTimer = 0;
    }
  }

  // 第一层：快速恢复（禁用捷径 + 重接路点），本轮只做一次
  if (stuckTimer >= (P.stuckSec ?? 0.4) && !quickRecovered) {
    quickRecovered = true;
    stuckCount++;
    shortcutBlockTimer = P.shortcutBlockSec ?? 1.0;
    return true;
  }
  return false;
}

/** 把 trailIdx 重新接到"轨迹上离敌人最近的点"（**允许后退**，只在脱困时用） */
function reattachToNearest(ex, ez) {
  if (trail.length === 0) return false;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < trail.length; i++) {
    const dx = trail[i].x - ex;
    const dz = trail[i].z - ez;
    const d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best !== trailIdx) { trailIdx = best; return true; }
  return false;
}

/**
 * 每帧调用：更新"要不要抄直线"，并给出本帧该往哪走。
 * @param ex,ez 敌人位置
 * @param px,pz 角色位置
 * @param out    写入归一化方向（只改 x / z）
 * @returns 'direct' | 'trail' | 'idle'
 */
export function updateEnemyPath(ex, ez, px, pz, out, dt) {
  const P = PF();
  const wasStuck = updateStuck(ex, ez, dt);

  // ---- 落后补偿（橡皮筋）：敌人离"角色走过的路线"太远就加速追 ----
  // 判定用的是**敌人到整条路线的最近距离**：路线最多 200 个点，每帧扫一遍代价可忽略。
  const CU = P.catchUp || {};
  if (CU.enabled === false || trail.length === 0) {
    catchUpActive = false;
    catchUpTimer = 0;
    catchUpDist = 0;
  } else {
    let minD2 = Infinity;
    for (let i = 0; i < trail.length; i++) {
      const dx = trail[i].x - ex;
      const dz = trail[i].z - ez;
      const d2 = dx * dx + dz * dz;
      if (d2 < minD2) minD2 = d2;
    }
    catchUpDist = Math.sqrt(minD2);

    if (catchUpDist > (CU.distance ?? 30)) {
      catchUpTimer += dt;                       // 只在超标期间累计
      if (catchUpTimer >= (CU.delaySec ?? 1)) catchUpActive = true;
    } else {
      catchUpTimer = 0;                          // 回到 30 米内 → 计时和加速都清掉
      catchUpActive = false;
    }
  }

  // 寻路整个关掉 → 直接朝角色走（等于原来的行为）
  if (P.enabled === false || !isCollisionReady()) {
    shortcut = true;
  } else {
    losTimer += dt;
    const movedFar = Math.hypot(ex - losEnemyX, ez - losEnemyZ) > LOS_REJUDGE_DIST;
    const due = losTimer >= (P.losCheckIntervalSec ?? 0.1) || movedFar;
    if (due) {
      losTimer = 0;
      losEnemyX = ex;
      losEnemyZ = ez;
      // 细线（losProbeRadius，默认 0.25）：判"这条缝能不能穿过去"
      shortcutThin = !lineBlocked(ex, ez, px, pz);
    }

    // [新] 身体粗线 LOS：用**身体半径**再探一条，判"整个人能不能直线走过去"。
    //   两条线**并集** —— 任一条通就直接追玩家。
    //   注意：用独立变量 shortcutThin / shortcutBody，最后再合并。
    //   如果都写回 shortcut，细线那次赋值会把粗线设的 true 覆盖掉。
    const bodySec = P.bodyLosSec ?? 0.05;
    if (bodySec > 0) {
      bodyTimer += dt;
      if (bodyTimer >= bodySec) {
        bodyTimer = 0;
        const br = P.bodyLosRadius ?? CONFIG.player.collideRadius ?? 0.45;
        shortcutBody = !lineBlocked(ex, ez, px, pz, br);
      }
    }
    shortcut = shortcutThin || shortcutBody;
  }

  // 第一层兜底：快速恢复 —— 重新接到最近的路点（可能后退）
  if (wasStuck) reattachToNearest(ex, ez);

  // 第二层兜底（**深度纠错**）：连续卡住超过 pathRebuildStuckSec（0.5 秒），
  //   就重算一条**不穿过任何碰撞线的路线**（从角色出发做反向 BFS 流场，见 collision.js），
  //   然后沿着它走。这比"换个走法"彻底 —— 这条路是**保证走得通**的。
  if (P.enabled !== false && isCollisionReady()
      && stuckTimer >= (P.pathRebuildStuckSec ?? 0.5) && !pathRebuilt) {
    pathRebuilt = true;                       // 本轮只触发一次
    if (rebuildFlowFieldNow(px, pz)) {
      pathModeTimer = P.pathModeMaxSec ?? 3.0;
      pathModeClearTimer = 0;
      pathRebuildCount++;
    }
  }

  const canShortcut = shortcutBlockTimer <= 0;

  // ---- 走纠错路线（最高优先级）----
  if (pathModeTimer > 0) {
    // 让流场保持新鲜：角色在动，目标格子变了就要重算（内部有节流，每帧调用是安全的）
    updateFlowField(px, pz, dt);
    if (flowDirectionAt(ex, ez, _flowDir)) {
      out.x = _flowDir.x;
      out.z = _flowDir.z;
      lastTarget = null;
      lastMode = 'path';
      return 'path';
    }
    // 取不到方向（比如角色站在"敌人走不了"的地方）→ 放弃纠错，回到常规逻辑
    pathModeTimer = 0;
  }

  // ---- 抄直线 ----
  if (shortcut && canShortcut) {
    const dx = px - ex;
    const dz = pz - ez;
    const d = Math.hypot(dx, dz);
    lastTarget = null;
    if (d < 1e-4) { lastMode = 'idle'; return 'idle'; }
    out.x = dx / d;
    out.z = dz / d;
    lastMode = 'direct';
    return 'direct';
  }

  // ---- 沿角色移动路线追 ----
  // ⚠️⚠️ 2026-10-11 试过"把流场当主寻路"（直线被挡时改走流场），**实测更爱卡墙，已回退**。
  //   原因：流场给的是**格子中心**的方向，而格宽约 0.46 米、敌人身体半径 0.45 米 ——
  //   在窄处流场会把敌人往"贴着墙"的方向带，反而更容易蹭墙。
  //   面包屑用的是**角色实际走过的点**，天然离墙留了 0.45 米余量，安全得多。
  //   流场仍然保留在下面的**深度纠错兜底**里 —— 那才是它擅长的场合（卡死时给一条保证走得通的出路）。
  const straightToPlayer = () => {
    const dx = px - ex;
    const dz = pz - ez;
    const d = Math.hypot(dx, dz);
    lastTarget = null;
    if (d < 1e-4) { lastMode = 'idle'; return 'idle'; }
    out.x = dx / d;
    out.z = dz / d;
    lastMode = 'direct';
    return 'direct';
  };
  if (trail.length === 0) return straightToPlayer();   // 角色还没留下路线

  // ---- [新] 优先级 2.5：连到"最远的能直达的面包屑点" ----
  //   比"直连玩家"宽松（玩家躲在墙后时，直线被挡，但他 5 秒前路过的点可能没被挡），
  //   又比"沿面包屑"激进（能抄一段就抄）。
  //   用**身体半径**探测 ⇒ 判定的是"身体能不能过去"，不再有"探针细、身体卡"的问题。
  //   节流 reachScanSec(0.05 秒) + 单次最多扫 90 点（正序 45 + 倒序 45）+ 1.0ms 预算。
  reachTimer += dt;
  if (reachTimer >= (P.reachScanSec ?? 0.05)) {
    reachTimer = 0;
    reachIdx = findFarthestReachable(ex, ez);
  }
  // [改] 探测结果可能因为轨迹变长而"过期"（下标越界就重算）
  //   只要有一个能直达的点就**一直朝它走**，不再退回面包屑 ——
  //   直到下一次扫描（0.1 秒后）给出新目标，或者走到它跟前。
  //   原先还加了 `reachIdx > trailIdx` 的限制（只在比当前目标更靠后才用），
  //   会导致"能直达的偏偏是背后的点"时反复横跳，已去掉。
  if (reachIdx >= 0 && reachIdx < trail.length) {
    const rp = trail[reachIdx];
    const rdx = rp.x - ex;
    const rdz = rp.z - ez;
    const rd = Math.hypot(rdx, rdz);
    if (rd > 1e-4) {
      lastTarget = rp;
      out.x = rdx / rd;
      out.z = rdz / rd;
      lastMode = 'reach';
      // 面包屑索引同步推进到该点 —— 这样下次正序扫描从新位置往后扫，
      // 不会一直盯着同一段老区间反复扫。
      if (reachIdx > trailIdx) trailIdx = reachIdx;
      return 'reach';
    }
    // 已经站在这个点上（rd ≈ 0）⇒ 清掉，让它重新扫
    reachIdx = -1;
  }

  // 1) 就近接入：把 trailIdx 往"离敌人最近的点"推进，但**每帧最多跳 trailReattachMaxJump 个**
  //    （不加限制的话，被撞飞后会一下跳到轨迹末端，等于把整段路线跳过去）
  let nearest = trailIdx;
  let bestD = Infinity;
  for (let i = trailIdx; i < trail.length; i++) {
    const dx = trail[i].x - ex;
    const dz = trail[i].z - ez;
    const d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; nearest = i; }
  }
  if (nearest > trailIdx) {
    trailIdx = Math.min(nearest, trailIdx + (P.trailReattachMaxJump ?? 3));
  }

  // 2) 走到当前点附近就往前推进（可能连续推几个）
  const advance = P.trailAdvanceDist ?? 0.6;
  while (trailIdx < trail.length - 1) {
    const dx = trail[trailIdx].x - ex;
    const dz = trail[trailIdx].z - ez;
    if (Math.hypot(dx, dz) > advance) break;
    trailIdx++;
  }

  // 3) 只有**离当前路点足够近**时才允许"往前看"。
  //    落后时还往前看 = 斜着切内角，一拐弯就切进墙里（"卡住"的常见成因）。
  const cur = trail[trailIdx];
  const distToCur = Math.hypot(cur.x - ex, cur.z - ez);
  const nearDist = P.trailLookAheadNearDist ?? 1.5;
  const lookAhead = distToCur <= nearDist ? (P.trailLookAhead ?? 1) : 0;
  const look = Math.min(trail.length - 1, trailIdx + lookAhead);

  const tgt = trail[look];
  const dx = tgt.x - ex;
  const dz = tgt.z - ez;
  const d = Math.hypot(dx, dz);
  lastTarget = tgt;
  if (d < 1e-4) return straightToPlayer();   // 正好站在目标点上 → 直接朝角色
  out.x = dx / d;
  out.z = dz / d;
  lastMode = 'trail';
  return 'trail';
}

/** 调试：当前追踪状态 */
export function getEnemyPathInfo() {
  return {
    shortcut,
    shortcutBlocked: shortcutBlockTimer > 0,
    trailPoints: trail.length,
    trailIdx,
    stuckCount,
    // 连续卡住时长（秒）+ 是否正在走纠错路线 + 触发过几次深度纠错
    stuckSec: +stuckTimer.toFixed(2),
    pathMode: pathModeTimer > 0,
    pathRebuildCount,
    catchUp: getEnemyCatchUpInfo(),
    lastMode,
    // 上次真正瞄准的点 + 它是不是"当前路点"（用来验证落后时没在切内角）
    target: lastTarget ? { x: +lastTarget.x.toFixed(2), z: +lastTarget.z.toFixed(2) } : null,
    targetIsCurrentWaypoint: lastTarget === (trail[trailIdx] || null),
    losTimer: +losTimer.toFixed(3),
    // [新] 可达性探测：能直达的最远面包屑下标 / 上次扫了几个点 / 耗时 ms
    reachIdx,
    reachChecks,
    reachMs: +reachMs.toFixed(3)
  };
}

/**
 * 跳过当前路点（脱困兜底的手动入口）。
 * 平时不需要调用 —— `updateEnemyPath` 内部的卡住兜底已经会重新接入最近路点。
 * @returns 是否真的跳了
 */
export function skipTrailWaypoint() {
  if (trailIdx < trail.length - 1) {
    trailIdx++;
    return true;
  }
  return false;
}
