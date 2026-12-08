// ===================== 输入：键盘 / 鼠标视角 / 指针锁定 =====================

import { CONFIG } from './config.js';

const TWO_PI = Math.PI * 2;

// 把角度收敛到 (-π, π]，避免长时间游玩后 yaw 一路累加到很大的数值
function wrapAngle(a) {
  a = (a + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
}

export const input = {
  keys: Object.create(null),
  yaw: 0,
  pitch: 0,
  pointerLocked: false,
  pauseToggleQueued: false,   // R 按下后置位，由主循环消费
  skillQueued: false,         // E 按下后置位，由主循环消费
  coordToggleQueued: false,   // P 按下后置位，由主循环消费（显示/隐藏坐标）；当前被开关停用
  lineToggleQueued: false,    // L 按下后置位，由主循环消费（显示/隐藏碰撞线）；当前被开关停用
  helpToggleQueued: false,    // Tab 按下后置位，由主循环消费（显示/隐藏左下角操作说明）
  extSkillQueued: false,      // [新] C 按下后置位，由主循环消费（额外主动技能）
  smallSkillQueued: false,    // [联机] Q 按下后置位（小雷瞄准）
  voteYesQueued: false,       // [联机] Y 投票投降
  voteNoQueued: false,        // [联机] N 投票不投降
  frozen: false,              // [联机] 暂停时冻结本地输入（世界仍在运行）
  remoteFrozen: false,        // [联机] 被对方时停/冰冻控制：同样封锁操作与视角
  extSkillCycleQueued: false,
  viewToggleQueued: false,   // 视角切换（V） // [新] X 按下后置位（在多个技能间轮换）
  melonShootQueued: false     // [新] F 按下后置位（集满蜜瓜后发射）
};

// 刚锁定指针时要丢掉第一个 mousemove：
// 浏览器有时会在锁定的第一帧里塞进"锁定前累积的位移"，导致视角猛地一甩。
let skipNextMove = false;

export function initInput(domElement) {
  document.addEventListener('keydown', (e) => {
    // [联机] 暂停中：只允许"恢复"和"打开暂停"这两个键，其余全部忽略
    //   （否则按住 W 暂停，角色会继续往前走）
    if ((input.frozen || input.remoteFrozen) && e.code !== CONFIG.game.pauseKey && e.code !== 'Escape') {
      return;
    }
    input.keys[e.code] = true;

    // [修] 长按按键会产生连续的 keydown（e.repeat = true）。
    //      所有"切换类"按键都要过滤掉重复事件。
    if (e.repeat) return;

    if (e.code === CONFIG.game.pauseKey) input.pauseToggleQueued = true;
    // [新] C 键：使用额外主动技能（增益 7 / 9 / 10），先用最上面那个
    if (e.code === 'KeyC') input.extSkillQueued = true;
    if (e.code === 'KeyQ') input.smallSkillQueued = true;   // [联机] 小雷瞄准
    if (e.code === 'KeyY') input.voteYesQueued = true;     // [联机] 投票：投降
    if (e.code === 'KeyN') input.voteNoQueued = true;      // [联机] 投票：不投降
    // [新] X 键：在多个额外技能之间轮换（当前选中的会发光）
    if (e.code === 'KeyX') input.extSkillCycleQueued = true;
    if (e.code === CONFIG.skill.key) input.skillQueued = true;
    // [新] F 键：发射蜜瓜（只在集满 5 个时有效，判定在 main.js）
    if (e.code === 'KeyF') input.melonShootQueued = true;

    // P / L 是调试键，**各自有开关**（见 CONFIG.game.debugKeyCoord / debugKeyLines）。
    //   开关判断放在这里而不是 main.js：按键压根不置位，最干净。
    //   ⚠️ 功能一行没删 —— 关掉只是不响应按键。
    if (CONFIG.game.debugKeyCoord && e.code === 'KeyP') {
      input.coordToggleQueued = true;   // P：显示/隐藏坐标（用来报地图边界）
    }
    if (CONFIG.game.debugKeyLines && e.code === 'KeyL') {
      input.lineToggleQueued = true;    // L：显示/隐藏碰撞线（检查贴不贴模型）
    }

    // Tab：显示/隐藏左下角的操作说明
    // ⚠️ 必须 preventDefault —— Tab 的浏览器默认行为是"切换焦点"，
    //    不拦住的话焦点会跳走（落到按钮上之后，空格就变成点按钮了）。
    //    （长按产生的重复 keydown 已被上面的 e.repeat 统一挡掉。）
    if (e.code === 'Tab') {
      e.preventDefault();
      input.helpToggleQueued = true;
    }
  });

  document.addEventListener('keyup', (e) => {
    input.keys[e.code] = false;
  });

  // [新] 失焦 / 切标签页时清空按键。
  //      否则按着 W 切走再回来，W 会一直"粘住"，角色自动往前跑。
  window.addEventListener('blur', clearKeys);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearKeys();
  });

  document.addEventListener('mousemove', (e) => {
    if (!input.pointerLocked) return;
    // [联机] 观战：鼠标左右控制环绕角度（不受 remoteFrozen 限制）
    if (window.__state && window.__state.spectating) {
      const dx = e.movementX || 0;
      const dy = e.movementY || 0;
      window.__state.spectateYaw = (window.__state.spectateYaw || 0) - dx * 0.004;
      // 俯仰：限制在 ±0.6 弧度，别翻到地下
      window.__state.spectatePitch = Math.max(-0.5, Math.min(0.9,
        (window.__state.spectatePitch || 0) + dy * 0.003));
      return;
    }
    if (input.frozen || input.remoteFrozen) return;   // 暂停 / 被控制：视角也不动

    if (skipNextMove) { skipNextMove = false; return; }

    // [修] 夹住单次位移尖峰
    const max = CONFIG.control.maxMouseDelta;
    const dx = Math.max(-max, Math.min(max, e.movementX || 0));
    const dy = Math.max(-max, Math.min(max, e.movementY || 0));

    input.yaw = wrapAngle(input.yaw - dx * CONFIG.control.sensitivity);
    input.pitch = Math.max(
      -CONFIG.camera.maxPitch,
      Math.min(CONFIG.camera.maxPitch, input.pitch - dy * CONFIG.control.sensitivity)
    );
  });

  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === domElement;
    input.pointerLocked = locked;
    input.pitch = Math.max(
      -CONFIG.camera.maxPitch,
      Math.min(CONFIG.camera.maxPitch, input.pitch)
    );
    if (locked) skipNextMove = true;      // 丢掉锁定后的第一帧位移
  });

  domElement.addEventListener('click', () => {
    if (input.pointerLocked) return;

    // [修] Chrome 113+ 起 requestPointerLock() 返回 Promise。
    //      锁定失败（比如刚按过 ESC，浏览器有一段冷却）会 reject，
    //      不接住就是一条未捕获异常。失败也不致命，再点一次就好。
    const p = domElement.requestPointerLock();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  });
}

/** 取走"暂停/继续"请求 */
export function consumePauseToggle() {
  const queued = input.pauseToggleQueued;
  input.pauseToggleQueued = false;
  return queued;
}

/** 取走"释放技能"请求 */
export function consumeSkill() {
  const queued = input.skillQueued;
  input.skillQueued = false;
  return queued;
}

/** [联机] 取走投票按键 */
export function consumeVote() {
  if (input.voteYesQueued) { input.voteYesQueued = false; return 'yes'; }
  if (input.voteNoQueued) { input.voteNoQueued = false; return 'no'; }
  return null;
}

/** [联机] 取走"小雷瞄准"请求 */
export function consumeSmallSkill() {
  const queued = input.smallSkillQueued;
  input.smallSkillQueued = false;
  return queued;
}

/** 取走"显示/隐藏坐标"请求（用来报地图边界） */
export function consumeCoordToggle() {
  const queued = input.coordToggleQueued;
  input.coordToggleQueued = false;
  return queued;
}

/** 取走"显示/隐藏碰撞线"请求（检查碰撞贴不贴模型） */
export function consumeLineToggle() {
  const queued = input.lineToggleQueued;
  input.lineToggleQueued = false;
  return queued;
}

/** 取走"显示/隐藏左下角操作说明"请求（Tab） */
export function consumeHelpToggle() {
  const queued = input.helpToggleQueued;
  input.helpToggleQueued = false;
  return queued;
}

function clearKeys() {
  for (const code in input.keys) input.keys[code] = false;
}

/** [新] C 键：使用额外技能。取走即清。 */
export function consumeExtSkillKey() {
  if (!input.extSkillQueued) return false;
  input.extSkillQueued = false;
  return true;
}

/** [新] F 键：发射蜜瓜。取走即清。 */
export function consumeMelonShoot() {
  if (!input.melonShootQueued) return false;
  input.melonShootQueued = false;
  return true;
}

/** [新] X 键：轮换额外技能。取走即清。 */
export function consumeExtSkillCycle() {
  if (!input.extSkillCycleQueued) return false;
  input.extSkillCycleQueued = false;
  return true;
}
