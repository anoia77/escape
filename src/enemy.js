// ===================== 敌人：创建 / 追捕 / 被抓判定 =====================

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { findHeadBone } from './player.js';
import { loadOrFallback } from './loaders.js';
import { clampToMap } from './world.js';
import { heightAt } from './terrain.js';
import { updateEnemyPath, resetEnemyPath, recordPlayerTrail, getEnemyPathInfo, getEnemyCatchUpMultiplier, getEnemyCatchUpInfo } from './enemy-path.js';

const _dirToPlayer = new THREE.Vector3();
const _pathDir = new THREE.Vector3();          // 追踪算法给出的方向
const _heading = new THREE.Vector3(0, 0, 1);   // 上一帧实际朝向（做转向平滑用）

export { recordPlayerTrail, resetEnemyPath, getEnemyPathInfo, getEnemyCatchUpInfo };

export async function createEnemy() {
  // ⚠️ URL 带版本号：`/models/enemy.glb` 这种 public 下的静态文件**没有内容哈希**，
  //   浏览器会把第一次拿到的 glb 缓存住 —— 换了模型文件却还是播旧数据（没动画）。
  //   改模型后把 v 加 1，强制重新下载。和 config 里 collisionVersion 是同一个道理。
  const model = await loadOrFallback(
    '/models/enemy.glb?v=12',
    CONFIG.enemy.fallbackBodyColor,
    CONFIG.enemy.fallbackHeadColor,
    CONFIG.game.enemyName
  );

  const enemy = new THREE.Group();
  enemy.add(model);
  enemy.scale.setScalar(CONFIG.enemy.modelScale);
  enemy.position.set(...CONFIG.enemy.spawnPos);
  enemy.position.y = heightAt(enemy.position.x, enemy.position.z);   // 贴着地形

  // （原来这里挂着一个红色调试方块 `marker`，2026-10-14 按需求移除）
  enemy.userData.catchCooldown = 0;
  enemy.userData.slowMultiplier = 1;   // 减速倍率（1 = 不受影响）
  enemy.userData.slowTimer = 0;        // 减速剩余时间，到点恢复原速
  enemy.userData.slowDur = 0;          // 本次减速总时长
  enemy.userData.slowAmount = 0;       // 本次要恢复的总量（用于线性恢复）
  // [新] 增益 7「冻结」：> 0 时敌人完全静止（不移动、动画暂停、玩家碰到不算被抓）
  enemy.userData.freezeTimer = 0;
  enemy.userData.iceMats = [];         // 冻结时临时染色的材质
  enemy.userData.iceSavedEmissive = [];

  // [新] 敌人动画：播模型自带的 run（原地循环）。
  //   ⚠️ 这个剪辑里**没有根节点的位移通道**（只有 足ＩＫ.L/R 的 location），
  //      所以不会和下面 updateEnemy 里对 enemy.position 的移动打架。
  //   ⚠️ 传 mixer 的 root 必须是 `model`（= gltf.scene），不是 enemy 这个 Group ——
  //      骨骼是 model 的子孙，绑到外层会找不到节点、静默失效。
  const A = CONFIG.enemy.anim || {};
  const clips = model.userData.animations || [];
  if (A.enabled !== false && clips.length) {
    const mixer = new THREE.AnimationMixer(model);

    // 跑步：优先用配置里指定的名字，其次找 run，最后退回第一个
    const runClip = (A.name && clips.find((c) => c.name === A.name))
      || clips.find((c) => c.name === 'run')
      || clips[0];

    // 待机：daiji（日语"待机"）。blend 里只有 1 帧，播出来就是一个静止姿势。
    const idleClip = clips.find((c) => c.name === 'daiji')
      || clips.find((c) => /idle|stand|zhanli/i.test(c.name))
      || null;

    const runAction = mixer.clipAction(runClip);
    runAction.setLoop(THREE.LoopRepeat, Infinity);
    runAction.setEffectiveTimeScale(A.speed ?? 1);
    runAction.setEffectiveWeight(1);
    runAction.fadeIn(A.fadeSec ?? 0.2).play();

    enemy.userData.mixer = mixer;
    enemy.userData.animClipName = runClip.name;
    enemy.userData.mainAction = runAction;   // 单机 AI / 联机移动用的动作
    // [联机] 远端要克隆月城柳并自己建 mixer，必须能拿到 clip 列表
    //   （player.js 早就存了 userData.animations，enemy 这边漏了 → 远端追捕者没动画）
    enemy.userData.animations = clips;

    if (idleClip) {
      const idleAction = mixer.clipAction(idleClip);
      idleAction.setLoop(THREE.LoopRepeat, Infinity);
      idleAction.setEffectiveTimeScale(1);
      idleAction.setEffectiveWeight(0);   // 先待命，联机停下时切过来
      idleAction.enabled = false;
      enemy.userData.idleAction = idleAction;
      enemy.userData.idleClipName = idleClip.name;
    }

    console.log(`✅ 敌人动画：跑步「${runClip.name}」${runClip.duration.toFixed(2)}s` +
      (idleClip ? ` ｜ 待机「${idleClip.name}」${idleClip.duration.toFixed(2)}s` : ' ｜ 无待机'));
  }

  // ---- 供"月城柳第一人称视角"使用 ----
  //   和玩家那边保持一致：记下头骨 + 模型总高，camera.js 的固定模式靠这两样定位眼睛。
  // 诊断：打印实际加载到的骨骼名（model 是 gltf.scene，节点名可能被 GLTFLoader 处理过）
  {
    const names = [];
    model.traverse((o) => { if (o.name) names.push(o.name); });
    const hit = names.filter((n) => /頭|首|head|spine/i.test(n));
    console.log(`[敌人] 节点总数 ${names.length}；头部相关命名：`, hit.length ? hit.join(', ') : '(没找到)');
    if (names.length <= 60) console.log('[敌人] 全部节点名：', names.join(', '));
  }

  const headBone = findHeadBone(model);
  enemy.userData.headBone = headBone;

  const bbox = new THREE.Box3().setFromObject(model);
  const size = new THREE.Vector3();
  bbox.getSize(size);
  enemy.userData.height = size.y || 1.6;
  enemy.userData.modelBaseY = bbox.min.y;

  // 眼睛在头骨上方多少米（和玩家同一个换算思路，但敌人模型尺寸不同，按高度比例取）
  if (headBone) {
    enemy.userData.headBaseRotX = headBone.rotation.x;   // 俯仰基线（联机模式叠加鼠标 pitch）
    const hp = new THREE.Vector3();
    headBone.getWorldPosition(hp);
    // 眼睛相对头骨的偏移：
    //   MMD 的「頭」骨骼就在头部中心，眼睛高度基本重合 → 偏移取 0
    //   （之前按模型总高 × 0.055 算，会往上飘一点，画面偏俯视）
    enemy.userData.headToEyeY = 0;
    console.log(`[敌人] 头骨已找到，模型高 ${enemy.userData.height.toFixed(2)} 米`);
  } else {
    console.warn('[敌人] 没找到头骨，第一人称视角会退回固定高度');
  }
  console.log(`[敌人] 包围盒尺寸 ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} 米；` +
    `min.y=${bbox.min.y.toFixed(2)}`);

  return enemy;
}

/** 回到出生点。开始游戏 / 重来时调用 */
export function resetEnemy(enemy) {
  enemy.position.set(...CONFIG.enemy.spawnPos);
  enemy.position.y = heightAt(enemy.position.x, enemy.position.z);   // 贴着地形
  enemy.rotation.y = 0;
  enemy.userData.catchCooldown = 0;
  enemy.userData.slowMultiplier = 1;
  enemy.userData.slowTimer = 0;
  enemy.userData.slowAmount = 0;
  enemy.userData.slowDur = 0;
  // ⚠️ 冻结状态必须一起清：只清 freezeTimer 而不还原材质的话，
  //    重来后敌人会保持冰蓝色（材质 emissive 被永久改成冷蓝）。
  enemy.userData.freezeTimer = 0;
  applyIceTint(enemy, false);
  // 寻路状态也要清 —— 否则新一局会拿上一局的"卡住计时/上一帧位置/角色路线"来判断
  // （这些都是 enemy-path.js 的内部状态，一次 resetEnemyPath() 全清掉）
  _heading.set(0, 0, 1);
  resetEnemyPath();
  // [新] 动画也回到起点，免得新一局接着播上一局停在一半的步态
  if (enemy.userData.mixer) enemy.userData.mixer.setTime(0);
  // ⚠️ 联机模式里"站着不跑"会把这支动作 paused = true（定格不动）。
  //    如果不清掉，切回单机后动画一直停着 —— 表现为"月城柳不跑了"。
  const _ma = enemy.userData.mainAction;
  if (_ma) {
    _ma.paused = false;
    _ma.enabled = true;
    _ma.timeScale = CONFIG.enemy.anim && CONFIG.enemy.anim.speed ? CONFIG.enemy.anim.speed : 1;
    _ma.setEffectiveWeight(1);
  }
  // 待机动作回待命（联机停下时会切过去，切回单机必须关掉，否则和跑步动作混合）
  const _idle = enemy.userData.idleAction;
  if (_idle) {
    _idle.enabled = false;
    _idle.setEffectiveWeight(0);
    _idle.time = 0;
  }
  // 头部俯仰也归零（联机里被鼠标写过的角度不该带到单机）
  if (enemy.userData.headBone) {
    enemy.userData.headBone.rotation.x = enemy.userData.headBaseRotX ?? 0;
  }
  enemy.userData.appliedHeadPitch = 0;   // 联机的鼠标俯仰叠加量也要清
  clampToMap(enemy.position);
}

/**
 * 撞碎障碍物造成的减速。
 *
 * 【规则】
 *   · 减速量固定 speedPenaltyPerBreak（当前 10%），**不按数量累加**
 *     —— 用 min() 而不是减法：已经比 0.9 慢就保持原样，否则降到 0.9。
 *   · 计时重置为 slowDurationSec（1.5 秒）
 *   · 恢复是**线性**的：1.5 秒内从当前减速量匀速回到 1.0，不是到点瞬间跳回
 *   · 期间再次撞碎 → 计时重新从 1.5 秒开始，减速量回到 0.9（见上面的 min）
 *
 * @param count 本次撞碎的数量（保留参数，规则不区分数量）
 */
/**
 * 撞碎障碍物的减速。
 * @param {object} enemy
 * @param {number} count 撞碎数量
 * @param {number|null} penalty 自定义减速比例（0~1）；null = 用配置的默认值
 * @param {number|null} duration 自定义持续时间；null = 用配置的默认值
 */
export function applySpeedPenalty(enemy, count = 1, penalty = null, duration = null) {
  const O = CONFIG.obstacle;
  const ud = enemy.userData;

  // 困难模式的「无畏」增益：完全免疫障碍物减速
  if (ud.buffImmuneSlow) return;

  const pct = penalty ?? O.speedPenaltyPerBreak;
  const dur = duration ?? O.slowDurationSec;

  // 至少减速 pct；已经更慢的话维持原样，不叠加
  ud.slowMultiplier = Math.min(ud.slowMultiplier, 1 - pct);
  ud.slowAmount = 1 - ud.slowMultiplier;     // 本次要恢复的总量
  ud.slowTimer = dur;                        // 计时重置
  ud.slowDur = dur;                          // 本次减速的总时长（恢复速率要用它）

  console.log(`[减速] 撞碎 ${count} 个障碍物 → 速度 ${(ud.slowMultiplier * 100).toFixed(0)}%（${dur}s 内线性恢复）`);
}

/**
 * [联机] 只推进"冻结 / 减速"两个计时器，不做 AI 移动。
 *   联机里追捕者是玩家操控的，不跑 updateEnemy —— 不调用这个的话，
 *   被冻住会永远是蓝的、被减速会永远回不来。
 */
export function tickEnemyTimers(dt, enemy) {
  if (!enemy) return;
  const ud = enemy.userData;

  if (ud.freezeTimer > 0) {
    ud.freezeTimer = Math.max(0, ud.freezeTimer - dt);
    if (ud.freezeTimer === 0) unfreezeEnemy(enemy);
  }

  if (ud.slowTimer > 0) {
    ud.slowTimer = Math.max(0, ud.slowTimer - dt);
    const rate = ud.slowAmount / (ud.slowDur || CONFIG.obstacle.slowDurationSec);
    ud.slowMultiplier = Math.min(1, ud.slowMultiplier + rate * dt);
    if (ud.slowTimer === 0) ud.slowMultiplier = 1;
  }
}

// 说明：原来这里有个 getEnemySpeed()，全项目没有任何地方调用它
// （HUD 上的月城柳速度用的是 state.enemySlow，另一条路子），已删除。


/**
 * @param hooks.onCaught 被抓到时调用（带冷却，不会每帧触发）
 */
export function updateEnemy(dt, enemy, playerPosition, hooks = {}) {
  // [新] 增益 7「冻结」：冻结期间**完全静止**
  //   · 不移动、不转向、不判抓
  //   · 动画 mixer 不推进（相当于停在冻结前那一帧）
  const udF = enemy.userData;
  if (udF.freezeTimer > 0) {
    udF.freezeTimer = Math.max(0, udF.freezeTimer - dt);
    if (udF.freezeTimer === 0) unfreezeEnemy(enemy);
    return;      // 整帧都不更新（包括动画）
  }

  // [新] 敌人动画推进（每帧）。放在最前面：动画只影响骨骼，和移动逻辑互不干扰。
  const mixer = enemy.userData.mixer;
  if (mixer) mixer.update(dt);

  // ---- 减速窗口：1.5 秒内**线性**恢复 ----
  //   恢复速率 = 本次减速总量 / 总时长 ⇒ 时间到了正好回到 1.0，不用瞬间跳变。
  //   期间再次撞碎会重置 slowTimer 和 slowAmount（见 applySpeedPenalty）。
  const ud = enemy.userData;
  if (ud.slowTimer > 0) {
    ud.slowTimer = Math.max(0, ud.slowTimer - dt);
    const rate = ud.slowAmount / (ud.slowDur || CONFIG.obstacle.slowDurationSec);
    ud.slowMultiplier = Math.min(1, ud.slowMultiplier + rate * dt);
    if (ud.slowTimer === 0) ud.slowMultiplier = 1;
  }

  const dx = playerPosition.x - enemy.position.x;
  const dz = playerPosition.z - enemy.position.z;
  const dist = Math.sqrt(dx * dx + dz * dz);

  enemy.position.y = 0;   // 高度在移动结束后统一按地形设置（见函数末尾）

  // ================= 决定本帧往哪走 =================
  // 规则（见 enemy-path.js）：
  //   · 每 losCheckIntervalSec（默认 0.1 秒）判定"敌人→角色"直线有没有被碰撞线阻挡
  //   · 没阻挡 → 这一段直接走直线（抄近路）
  //   · 有阻挡 → 沿**角色走过的路线**（面包屑）追
  //   · 卡住的检测与兜底**都在 updateEnemyPath 内部**了（不分模式 —— 用直线捷径卡住也会自愈）
  const PF = CONFIG.enemy.pathfinding || {};
  const mode = updateEnemyPath(enemy.position.x, enemy.position.z, playerPosition.x, playerPosition.z, _pathDir, dt);
  const haveTarget = mode !== 'idle' && _pathDir.lengthSq() > 1e-9;

  // 转向平滑：方向突变（直线↔路线切换）时插值一下，看起来更自然。
  // alpha 用 dt 换算，所以帧率变化不影响手感。
  if (haveTarget) {
    const k = Math.min(1, Math.max(0, (PF.turnSpeed ?? 12) * dt));
    if (_heading.lengthSq() < 1e-9) _heading.copy(_pathDir);
    else _heading.lerp(_pathDir, k);
    if (_heading.lengthSq() > 1e-9) _heading.normalize();
  }
  const dir = haveTarget ? _heading : _dirToPlayer.set(0, 0, 0);

  // 实际速度 = 基础速度 × 减速倍率（撞碎障碍）× 落后补偿倍率
  // 落后补偿：敌人离"角色走过的路线"超过 catchUp.distance 并持续 catchUp.delaySec 后加速，
  // 回到阈值内自动解除。状态由 enemy-path.js 维护，这里只取倍率。
  const catchUpMult = getEnemyCatchUpMultiplier();
  // 困难模式的「迅捷」增益：额外 ×1.05（没有增益时 buffSpeedMul = 1）
  const buffMul = ud.buffSpeedMul ?? 1;
  const step = CONFIG.enemy.speed * ud.slowMultiplier * catchUpMult * buffMul * dt;
  if (dist > CONFIG.collision.minSeparation && dir.lengthSq() > 1e-9) {
    const moveClamped = Math.min(step, dist - CONFIG.collision.minSeparation);
    enemy.position.addScaledVector(dir, moveClamped);
  }

  // 朝向跟着**实际移动方向**走（不是直接盯角色），否则绕路时会出现"倒着走"
  if (dir.lengthSq() > 1e-9) {
    enemy.rotation.y = Math.atan2(dir.x, dir.z) + CONFIG.enemy.modelRotationY;
  }

  // 注：原来这里记了 ud.pathPrevX/Z 给"卡住检测"用，现已移进 enemy-path.js ——
  //     那边是**不分模式**检测的，所以用直线捷径时卡住也能被发现并自愈。

  // [新] 敌人也别跑出地图
  clampToMap(enemy.position);

  // 贴地形：水平移动之后再取高度，这样和视觉网格完全吻合
  enemy.position.y = heightAt(enemy.position.x, enemy.position.z);

  // [修] 被抓判定改成"带冷却的一次性事件"。
  //      原来每帧都 console.log，60fps 就是一秒往控制台刷 60 条，调试时完全没法看。
  enemy.userData.catchCooldown = Math.max(0, enemy.userData.catchCooldown - dt);
  if (dist < CONFIG.collision.catchDistance && enemy.userData.catchCooldown <= 0) {
    enemy.userData.catchCooldown = CONFIG.collision.catchCooldownSec;
    hooks.onCaught?.();
  }
}

// 说明：原来这里还有一个 resolvePlayerEnemyOverlap()，作用是"把玩家从敌人身上推开"。
// 但在当前参数下它**永远不会执行**，已删除，原因记录如下（以免以后有人想再加回来）：
//   · catchDistance(1.5) > minSeparation(1.0)
//   · 主循环顺序是 updateEnemy() → 若已被抓就 return → 才轮到推挤
//   · updateEnemy() 在 dist < 1.5 时就触发 onCaught，游戏立刻结束
//   · 而推挤只在 dist < 1.0 时才动手 —— 1.0 < 1.5，所以它必然排在 onCaught 后面
// 也就是说：在"碰到即死"的规则下，玩家根本活不到需要被推开的那一刻。
// 如果以后想改成"撞到敌人只是被弹开、不判负"，那时候再把推挤逻辑加回来（并把顺序放到
// updateEnemy 之前）。

// ---------------------------------------------------------------- 增益 7：冻结
/**
 * 冻结敌人。冻结期间维持冻结前动作、体表覆冰霜、玩家碰到也不失败。
 * @param {THREE.Group} enemy
 * @param {number} seconds
 */
export function freezeEnemy(enemy, seconds) {
  if (!enemy) return;
  const ud = enemy.userData;
  ud.freezeTimer = Math.max(ud.freezeTimer, seconds);
  applyIceTint(enemy, true);
}

/** 解冻：恢复材质 */
export function unfreezeEnemy(enemy) {
  if (!enemy) return;
  enemy.userData.freezeTimer = 0;
  applyIceTint(enemy, false);
}

/** 是否处于冻结 */
export function isEnemyFrozen(enemy) {
  return !!enemy && enemy.userData.freezeTimer > 0;
}

/**
 * 给模型所有材质加一层"冰霜"：把 emissive 染成冷蓝并提亮。
 * 只改 emissive（不改 base color），解冻时还原，不会破坏原贴图。
 */
export function applyIceTint(enemy, on) {
  const ud = enemy.userData;
  enemy.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || !m.emissive) continue;
      if (on) {
        // 记下原值，只在第一次冻结时记
        if (!m.userData.__iceSaved) {
          m.userData.__iceSaved = true;
          m.userData.__iceEmissive = m.emissive.getHex();
          m.userData.__iceIntensity = m.emissiveIntensity ?? 1;
        }
        m.emissive.setHex(0x4fa8d8);
        m.emissiveIntensity = 0.85;
      } else if (m.userData.__iceSaved) {
        m.emissive.setHex(m.userData.__iceEmissive ?? 0x000000);
        m.emissiveIntensity = m.userData.__iceIntensity ?? 1;
        m.userData.__iceSaved = false;
      }
    }
  });
}
