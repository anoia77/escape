// ===================== 体力 =====================
// 规则（按需求）：
//   · 上限 100 点，显示在右下角
//   · 每次跳跃扣「难度对应」的点数：
//       简单 25（跳 4 次）/ 普通 30（跳 3 次）/ 困难 50（跳 2 次）
//   · 落地后 1 秒才开始恢复
//   · 每 0.1 秒回 1 点 ⇒ 100 点正好 10 秒回满
//
// ⚠️ 这里只管数值，不碰 DOM / Three.js —— 渲染由 ui.js 读 getStamina() 做。

import { CONFIG, getDifficulty } from './config.js';

let value = 100;
let restTimer = 0;   // > 0 表示"落地冷却还没过"，不恢复
let accum = 0;       // 累积时间，凑够 tick 才回一点

function maxValue() {
  return CONFIG.player.staminaMax ?? 100;
}

/** 当前体力 */
export function getStamina() {
  return value;
}

/** 上限 */
export function getStaminaMax() {
  return maxValue();
}

/** 本次跳跃要扣多少（跟难度走） */
export function getJumpCost() {
  // ⚠️ getDifficulty() 返回的是**已经展开的对象** { id, label, staminaJumpCost, ... }，
  //   不是字符串 id。用 CONFIG.difficulty.preset[getDifficulty()] 会得到 undefined。
  const d = getDifficulty();
  return d?.staminaJumpCost ?? 30;
}

/** 够不够跳 */
export function canJump() {
  return value >= getJumpCost();
}

/** 扣体力（成功跳跃时调） */
export function consumeJump() {
  value = Math.max(0, value - getJumpCost());
  restTimer = 0;   // 起跳瞬间取消"落地冷却"
  accum = 0;
  // 空中不恢复由 updateStamina 的 grounded 参数保证，这里只清计时
}

/** 落地：开始 1 秒冷却，之后才恢复 */
export function onLand() {
  restTimer = CONFIG.player.staminaRestSec ?? 1.0;
  accum = 0;
}

/**
 * 每帧推进（只负责恢复）。
 * @param {number} dt
 * @param {boolean} grounded 是否站在地上 —— **空中完全不回体力**（跳跃、下落、被弹起来都算）
 */
export function updateStamina(dt, grounded = true) {
  // [新] 不在地面 ⇒ 一点都别回（含跳跃上升/下落全过程）
  if (!grounded) {
    restTimer = 0;
    accum = 0;
    return;
  }
  const max = maxValue();
  if (value >= max) {
    value = max;
    restTimer = 0;
    accum = 0;
    return;
  }
  if (restTimer > 0) {
    restTimer -= dt;
    return;
  }
  const tick = CONFIG.player.staminaRegenTickSec ?? 0.1;
  const per = CONFIG.player.staminaRegenPerTick ?? 1;
  accum += dt;
  while (accum >= tick && value < max) {
    value = Math.min(max, value + per);
    accum -= tick;
  }
  if (value >= max) accum = 0;
}

/** 新一局 / 换难度：回满 */
export function resetStamina() {
  value = maxValue();
  restTimer = 0;
  accum = 0;
}

/** 调试：当前是否处在"落地冷却"中 */
export function getStaminaRestLeft() {
  return Math.max(0, restTimer);
}
