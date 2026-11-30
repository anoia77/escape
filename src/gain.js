// ===================== 三选一增益（仅简单模式）=====================
// 需求见工作区《增益系统-需求书.md》
//
// 阶段划分：
//   阶段 1（当前）：抽取流程 + 移速增益（speed5 / speed3）真的生效
//   阶段 2：其余 8 种的生效逻辑
//   阶段 3：额外主动技能（冻结 / 时停 / 障碍物）+ G 键队列
//   阶段 4：图标栏 + 倒计时 + 技能图标发光
//
// ⚠️ 设计原则：**这个文件只管"状态"，不管"表现"**。
//   要不要发光、图标画成什么样，全交给 gain-ui.js / ui.js 去读 active 状态决定。

import { CONFIG } from './config.js';

// ---------------------------------------------------------------- 增益定义
// kind: 'instant' 立即生效（有持续时间）| 'pending' 等条件触发 | 'skill' 主动技能
export const GAINS = {
  speed5: {
    id: 'speed5', name: '疾风', kind: 'instant',
    desc: '移动速度 +50%，持续 5 秒',
    dur: () => CONFIG.gain.speedDurLong
  },
  invulnDash: {
    id: 'invulnDash', name: '守护冲刺', kind: 'pending',
    desc: '下次冲刺后获得 2 秒无敌'
  },
  dashDouble: {
    id: 'dashDouble', name: '超距冲刺', kind: 'pending',
    desc: '下次冲刺距离翻倍'
  },
  envImmune: {
    id: 'envImmune', name: '环境免疫', kind: 'instant',
    desc: '10 秒内无视暴雨惯性 / 暴雪积雪 / 冰雹减速 / 雾霾',
    dur: () => CONFIG.gain.envImmuneSec
  },
  melon: {
    id: 'melon', name: '闪光蜜瓜', kind: 'instant',
    desc: '立即获得 1 个闪光蜜瓜'
  },
  speed3: {
    id: 'speed3', name: '轻快', kind: 'instant',
    desc: '移动速度 +50%，持续 3 秒',
    dur: () => CONFIG.gain.speedDurShort
  },
  freeze: {
    id: 'freeze', name: '冻结', kind: 'skill',
    desc: '发射冰锥，命中敌人冻结 3 秒'
  },
  takeAll: {
    id: 'takeAll', name: '全都要', kind: 'instant',
    desc: '额外获得 2 个随机增益（按权重抽取）'
  },
  timeStop: {
    id: 'timeStop', name: '时停', kind: 'skill',
    desc: '停止时间 3 秒，只有你能动'
  },
  block3: {
    id: 'block3', name: '路障', kind: 'skill',
    desc: '放置障碍物 3 次，敌人撞碎会被减速'
  }
};

// ---------------------------------------------------------------- 抽取
/** 按权重随机抽 1 个 id（可重复 —— 三个框允许相同） */
function pickOne() {
  const W = CONFIG.gain.weights;
  let total = 0;
  for (const k in W) total += W[k];
  let r = Math.random() * total;
  for (const k in W) {
    r -= W[k];
    if (r <= 0) return k;
  }
  return 'speed5';
}

/** 抽 3 个（每个框独立随机，允许重复） */
export function rollThree() {
  // 调试用：固定组合（config.gain.debugFixedRoll）
  // 设成 null 就走正常随机。测试三种不同增益时很方便。
  const fixed = CONFIG.gain.debugFixedRoll;
  if (Array.isArray(fixed) && fixed.length === 3) {
    return fixed.slice();
  }
  return [pickOne(), pickOne(), pickOne()];
}

// ---------------------------------------------------------------- 运行时状态
// 立即生效的持续效果：{ id, remain, total }
const effects = [];
// 待触发的（2 / 3）：{ id }
const pendings = [];
// 主动技能队列（阶段 3 才真正使用）：[{ id, charges }]
const skills = [];

/** 新一局开始时清空（含第一次抽取前的初始态） */
export function resetGains() {
  effects.length = 0;
  pendings.length = 0;
  skills.length = 0;
  pickTimer = 0;
  pickCount = 0;
}

// 抽取计时（秒）—— 由 main.js 每帧推进
let pickTimer = 0;
let pickCount = 0;

/** 抽取计时：返回 true 表示这一帧该弹出抽取界面了 */
export function tickPickTimer(dt) {
  pickTimer += dt;
  const G = CONFIG.gain;
  const need = pickCount === 0 ? G.firstDelaySec : G.intervalSec;
  if (pickTimer >= need) {
    pickTimer = 0;
    pickCount++;
    return true;
  }
  return false;
}

/** 下一次抽取还剩多少秒（HUD 可能用得上） */
export function getNextPickIn() {
  const G = CONFIG.gain;
  const need = pickCount === 0 ? G.firstDelaySec : G.intervalSec;
  return Math.max(0, need - pickTimer);
}

// ---------------------------------------------------------------- 生效
/**
 * 应用一个增益。
 * @param {string} id
 * @param {object} host 宿主：{ addMelon(n), pushSkill(id, charges) } —— 由 main.js 注入
 */
export function applyGain(id, host = {}) {
  const G = CONFIG.gain;

  switch (id) {
    // ---- 阶段 1 已实现 ----
    case 'speed5':
    case 'speed3': {
      const dur = id === 'speed5' ? G.speedDurLong : G.speedDurShort;
      // ⚠️ 1（疾风 5s）和 6（轻快 3s）**共用同一条计时**，时长直接相加。
      //   用户明确要求：先选 1 再叠加 6 → 总时长 8 秒，而不是各跑各的。
      //   所以内部统一用 id 'speed'，另外记一个 `icon` 决定显示哪个图标（取最近一次的）。
      const ex = effects.find((e) => e.id === 'speed');
      if (ex) {
        ex.remain += dur;
        ex.total += dur;
        ex.icon = id;                 // 图标跟着最后一次获得的那种走
        ex.stacks = (ex.stacks || 1) + 1;
      } else {
        effects.push({ id: 'speed', icon: id, remain: dur, total: dur, stacks: 1 });
      }
      break;
    }
    case 'melon':
      host.addMelon?.(1);
      break;
    case 'takeAll':
      // 由 gain-ui 在"全拿"时调用，直接对另外两个调用 applyGain
      break;

    // ---- 阶段 2 待实现（先登记，不影响抽取流程）----
    case 'envImmune': {
      // 重复获得时**时长累加**（"全都要"拿到两个环境免疫 ⇒ 10 + 10 = 20 秒）。
      // 和 speed / speed3 的处理一致：合并成一条，不产生两个重复图标。
      const ex = effects.find((e) => e.id === 'envImmune');
      if (ex) {
        ex.remain += G.envImmuneSec;
        ex.total += G.envImmuneSec;
      } else {
        effects.push({ id, remain: G.envImmuneSec, total: G.envImmuneSec });
      }
      break;
    }
    case 'invulnDash':
    case 'dashDouble':
      if (!pendings.find((p) => p.id === id)) pendings.push({ id });
      break;

    // ---- 阶段 3 待实现（主动技能）----
    case 'freeze':
    case 'timeStop':
      host.pushSkill?.(id, 1);
      break;
    case 'block3':
      // 需求：一次抽取给 **3 个**（blockCharges），每次施放只放 1 个障碍物，
      //   所以是 3 发弹药、没有冷却、可以连按 C。
      //   「全都要」时如果另外两个也是 block3 → 3+3+3 = 9？不是：
      //   takeAll 只额外应用另外两个，所以是 3(自己的) + 3 + 3 = 9。
      //   ⚠️ 但需求写的是"数量叠加到 6" —— takeAll 本身不给自己，
      //      它只是"把另外两个也拿了"，所以是另外两个的 3+3 = 6。
      //   这里按"每个 block3 = 3 发"入队，与需求一致。
      host.pushSkill?.(id, G.blockCharges);
      break;

    default:
      break;
  }
}

/** 每帧推进持续效果，过期的自动移除 */
export function updateGains(dt) {
  for (let i = effects.length - 1; i >= 0; i--) {
    const e = effects[i];
    e.remain -= dt;
    if (e.remain <= 0) effects.splice(i, 1);
  }
}

/** 移速倍率（供 main.js 的 getCurrentSpeed 乘进去） */
export function getGainSpeedMul() {
  let m = 1;
  for (const e of effects) {
    // 1 / 6 合并成一条 'speed'，所以这里只看有没有这条（有就是 ×1.5）
    if (e.id === 'speed') m *= CONFIG.gain.speedMul;
  }
  return m;
}

/** 是否处于"环境免疫"中 */
export function isEnvImmune() {
  return effects.some((e) => e.id === 'envImmune');
}

/** 当前所有持续效果（UI 画图标 + 倒计时用） */
export function getActiveEffects() {
  return effects.slice();
}

/** 当前待触发的（2 / 3）—— 用来让冲刺图标发光 */
export function hasPending(id) {
  return pendings.some((p) => p.id === id);
}

/** 消耗一个待触发增益（冲刺用掉后调用） */
export function consumePending(id) {
  const i = pendings.findIndex((p) => p.id === id);
  if (i >= 0) { pendings.splice(i, 1); return true; }
  return false;
}

/** 全清待触发（新一次抽取时，未使用的 2 / 3 要移除） */
export function clearPendings() {
  pendings.length = 0;
}

/** 主动技能队列（阶段 3 用） */
export function getSkills() {
  return skills.slice();
}

// ---------------------------------------------------------------- 外部临时效果
/**
 * 让外部系统（比如冲刺后的无敌）也能往 HUD 上挂一条带倒计时效果。
 * 和 applyGain 的区别：不触发任何"授予"逻辑，只是登记一条会自己倒计时的效果。
 * 重复调用取**较长**的剩余时间（不会因为连续冲刺把时间刷短）。
 * @param {string} id 效果 id（也用这个 id 找图标）
 * @param {number} dur 持续秒数
 */
export function setTimedEffect(id, dur) {
  const ex = effects.find((e) => e.id === id);
  if (ex) {
    ex.remain = Math.max(ex.remain, dur);
    ex.total = Math.max(ex.total, dur);
  } else {
    effects.push({ id, icon: id, remain: dur, total: dur, stacks: 1 });
  }
}

/** 某个效果是否正在生效（比如无敌） */
export function hasEffect(id) {
  return effects.some((e) => e.id === id);
}

/** 读某个效果的剩余秒数（没有就返回 0） */
export function getTimedEffectRemain(id) {
  const ex = effects.find((e) => e.id === id);
  return ex ? ex.remain : 0;
}
