// ===================== 技能：向前冲刺 =====================
// 按 E 释放：沿着星见雅当前面朝的方向瞬间冲出一段距离（约两个身位）。
// 冲刺途中碰到障碍物会直接把障碍物撞毁；冷却 20 秒。
//
// 状态都存在 player.userData 上，和 velY / isGrounded 一个路子：
//   dashTimer      剩余冲刺时间，> 0 即正在冲
//   dashAngle      本次冲刺的方向角（起手瞬间锁定，途中不会被转身带偏）
//   skillCooldown  剩余冷却，0 表示可用

import { CONFIG } from './config.js';
import { clampToMap } from './world.js';
import { isSnowActive, isOnSnow } from './weather-snow.js';
// [新] 三选一增益（2 守护冲刺 / 3 超距冲刺）
import { hasPending, consumePending, setTimedEffect, isEnvImmune } from './gain.js';

/** 建角色时调用；重开一局时也调它 */
export function resetSkill(player) {
  player.userData.dashTimer = 0;
  player.userData.dashAngle = 0;
  player.userData.skillCooldown = 0;
  player.userData.dashScale = 1;      // [新] 冲刺距离倍率（积雪里放技能会变成 0.5）
}

export function isDashing(player) {
  return player.userData.dashTimer > 0;
}

/**
 * 尝试释放技能。
 * @returns 是否释放成功（冷却中或正在冲刺中会返回 false）
 */
export function tryCastSkill(player) {
  const S = CONFIG.skill;
  const ud = player.userData;

  if (ud.skillCooldown > 0) return false;
  if (ud.dashTimer > 0) return false;

  // [新] 积雪判定：站在积雪里放技能 → 冲刺距离减半。
  //   需求："跳起后脚超出积雪覆盖范围时释放技能才能不改变技能效果" ——
  //   所以在**放技能的这一瞬间**判定并锁定倍率，冲刺途中不再改变
  //   （冲刺中跳起来也不影响本次距离，否则手感会很飘）。
  ud.dashScale = 1;
  // [新] 增益 4「环境免疫」：暴雪积雪不缩短冲刺距离
  if (!isEnvImmune() && isSnowActive() && isOnSnow(player.position)) {
    ud.dashScale = CONFIG.weather.snow.dashScaleOnSnow;
  }

  // [新] 增益 3「超距冲刺」：本次冲刺距离翻倍（用掉即消耗）
  if (hasPending('dashDouble')) {
    ud.dashScale *= CONFIG.gain.dashMul;
    consumePending('dashDouble');
  }

  // [新] 增益 2「守护冲刺」：冲刺后获得无敌（用掉即消耗）
  //   ⚠️ 无敌计时在 updateSkill 里递减，判定在 main.js 的 onCaught 里跳过。
  if (hasPending('invulnDash')) {
    // 写进 gain 的 effects 里 —— 这样 HUD 会显示图标 + 倒计时（和 1 / 6 一样）
    setTimedEffect('invulnDash', CONFIG.gain.invulnSec);
    consumePending('invulnDash');
  }

  // 方向在起手瞬间锁定：模型局部 +Z 是正面，绕 Y 转 rotation.y 之后就是世界方向
  ud.dashAngle = player.rotation.y;
  ud.dashTimer = S.dashDurationSec;
  ud.skillCooldown = S.cooldownSec;
  return true;
}

export function updateSkill(dt, player) {
  const ud = player.userData;

  if (ud.skillCooldown > 0) {
    ud.skillCooldown = Math.max(0, ud.skillCooldown - dt);
  }

  if (ud.dashTimer > 0) {
    const prev = ud.dashTimer;
    const next = Math.max(0, prev - dt);
    ud.dashTimer = next;

    // [重要] 位移按"本帧实际消耗掉的时间占比"来算，而不是 speed × dt。
    //   用 speed × dt 的话，最后一帧会整帧跨过去，总距离随帧率变化：
    //   60fps 大约冲 6.3 米、20fps 能冲到 6.75 米。现在恒等于 dashDistance。
    // [新] 再乘 dashScale —— 在积雪里放技能时是 0.5（冲刺距离减半）。
    const scale = ud.dashScale === undefined ? 1 : ud.dashScale;
    const step = CONFIG.skill.dashDistance * scale * ((prev - next) / CONFIG.skill.dashDurationSec);

    player.position.x += Math.sin(ud.dashAngle) * step;
    player.position.z += Math.cos(ud.dashAngle) * step;

    clampToMap(player.position);
  }
}

/** 给 HUD 用：就绪状态、剩余秒数、填充进度（0 → 1，从下往上） */
export function getSkillHUD(player) {
  const cd = player.userData.skillCooldown;
  return {
    ready: cd <= 0,
    remaining: cd,
    progress: cd <= 0 ? 1 : 1 - cd / CONFIG.skill.cooldownSec
  };
}

/**
 * **延长**冲刺冷却（被侧雷命中时调用）。
 *
 * 语义是"让技能更晚才能用" —— 剩余 8 秒 → 12 秒。
 * 上限是技能的满冷却（CONFIG.skill.cooldownSec，默认 20 秒）：
 * 已经到顶就不再增加，**不会超过满冷却**。
 *
 * 注意：技能本来就绪（剩余 0）时同样生效 —— 0 → 4 秒，
 * 也就是被劈中会让你暂时失去冲刺，这是刻意的惩罚。
 *
 * @returns 实际增加了多少秒（已经到满冷却时返回 0）
 */
export function addCooldown(player, seconds) {
  const ud = player.userData;
  const max = CONFIG.skill.cooldownSec;

  const before = ud.skillCooldown;
  ud.skillCooldown = Math.min(max, before + seconds);
  return ud.skillCooldown - before;
}
