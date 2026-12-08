// ===================== 存档系统 =====================
//
// 设计要点：
//   · 5 个槽位，每个槽位一个独立的 localStorage key（melon.save.slotN.v1）
//     —— 不放在一个大 JSON 里，避免"写一个槽位时把别的槽位一起覆盖"，
//        也让数据隔离变成结构上的保证，而不是靠代码自觉。
//   · 每个存档自带 v（版本号），以后改结构可以据此迁移或重置。
//   · 所有读写都 try/catch：隐私模式 / 配额满时 localStorage 会抛异常，
//     存不了就静默降级（不影响游玩），绝不因为存档失败把游戏卡死。
//   · 玩家可能不用这个存档（比如在标题页直接关掉），所以所有接口都要能返回 null。

const SLOT_COUNT = 5;
const KEY = (n) => `melon.save.slot${n}.v1`;
const ACTIVE_KEY = 'melon.save.active.v1';
const SAVE_VERSION = 1;

/** 一个新存档的初始结构 */
function blankSlot(id) {
  const now = Date.now();
  return {
    v: SAVE_VERSION,
    id,
    name: `存档${id}`,
    createdAt: now,
    updatedAt: now,
    points: 0,            // 当前**剩余**积分（可消耗）
    level: 0,             // 角色等级 = 总升级次数，初始 0
    perks: { speed: 0, stamina: 0 },   // 永久增益已升级次数
    stats: {
      games: 0,
      totalTime: 0,
      totalMelon: 0,
      caught: 0,
      bestTime: 0,
      bestMelon: 0,
      byWeather: {},      // { 'clear|day': 最长生存秒数 }
      byDifficulty: {}    // { hard: 最长生存秒数 }
    },
    settings: {
      weather: 'random',
      difficulty: 'normal'
    }
  };
}

// ---------------------------------------------------------------- 底层读写

function readRaw(id) {
  try {
    const raw = localStorage.getItem(KEY(id));
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object') return null;
    // 版本不符：暂时当作没有存档（以后要迁移就在这里改）
    if (d.v !== SAVE_VERSION) {
      console.warn(`[存档] 槽位 ${id} 版本 ${d.v} ≠ ${SAVE_VERSION}，已忽略`);
      return null;
    }
    return d;
  } catch (e) {
    console.warn(`[存档] 读取槽位 ${id} 失败：`, e);
    return null;
  }
}

function writeRaw(id, data) {
  try {
    data.updatedAt = Date.now();
    localStorage.setItem(KEY(id), JSON.stringify(data));
    return true;
  } catch (e) {
    console.warn(`[存档] 写入槽位 ${id} 失败（可能是隐私模式或配额已满）：`, e);
    return false;
  }
}

// ---------------------------------------------------------------- 对外接口

/**
 * 列出 5 个槽位。
 * @returns {Array<{id:number, empty:boolean, name:string, points:number, level:number,
 *                  games:number, bestTime:number, updatedAt:number}>}
 */
export function listSlots() {
  const out = [];
  for (let i = 1; i <= SLOT_COUNT; i++) {
    const d = readRaw(i);
    if (!d) {
      out.push({ id: i, empty: true, name: '', points: 0, level: 0, games: 0, bestTime: 0, updatedAt: 0 });
    } else {
      out.push({
        id: i,
        empty: false,
        name: d.name,
        points: d.points,
        level: d.level,
        games: d.stats.games,
        bestTime: d.stats.bestTime,
        updatedAt: d.updatedAt
      });
    }
  }
  return out;
}

/**
 * 新建存档：找第一个空槽，创建并返回槽位号。
 * @returns {number|null} 槽位号；5 个都满了返回 null
 */
export function createSlot() {
  for (let i = 1; i <= SLOT_COUNT; i++) {
    if (!readRaw(i)) {
      const d = blankSlot(i);
      if (!writeRaw(i, d)) return null;     // 写不进去（配额满）也算失败
      console.log(`[存档] 已创建「${d.name}」（槽位 ${i}）`);
      return i;
    }
  }
  return null;
}

/**
 * 读取某个槽位的完整存档（副本，改它不影响存储）。
 * @returns {object|null}
 */
export function loadSlot(id) {
  const d = readRaw(id);
  if (!d) return null;
  // 深拷贝，避免调用方直接改到缓存对象
  return JSON.parse(JSON.stringify(d));
}

/** 写回某个槽位 */
export function saveSlot(id, data) {
  if (!data || !id) return false;
  data.id = id;
  return writeRaw(id, data);
}

// ---------------------------------------------------------------- 当前存档

export function setActiveSlot(id) {
  try {
    localStorage.setItem(ACTIVE_KEY, String(id));
    return true;
  } catch (e) {
    console.warn('[存档] 记录当前槽位失败：', e);
    return false;
  }
}

export function getActiveSlot() {
  try {
    const n = parseInt(localStorage.getItem(ACTIVE_KEY) || '', 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function clearActiveSlot() {
  try {
    localStorage.removeItem(ACTIVE_KEY);
  } catch { /* 忽略 */ }
}

/** 当前存档对象（没有就返回 null） */
export function getActiveSave() {
  const id = getActiveSlot();
  return id ? loadSlot(id) : null;
}

// ---------------------------------------------------------------- 记录一局

/**
 * 一局结束后更新统计。
 * @param {number} id 槽位号
 * @param {{ time:number, melon:number, caught:boolean, weather:string, difficulty:string }} r
 * @returns {{ isBestTime:boolean, isBestMelon:boolean, gainedPoints:number }}
 */
export function recordGame(id, r) {
  const d = loadSlot(id);
  if (!d) {
    return {
      isBestTime: false, isBestMelon: false,
      isDiffBestTime: false, isDiffBestMelon: false,
      diffBestTime: 0, diffBestMelon: 0, gainedPoints: 0
    };
  }

  const s = d.stats;
  s.games += 1;
  s.totalTime += r.time;
  s.totalMelon += r.melon;
  if (r.caught) s.caught += 1;

  // 全局纪录
  const isBestTime = r.time > s.bestTime;
  const isBestMelon = r.melon > s.bestMelon;
  if (isBestTime) s.bestTime = r.time;
  if (isBestMelon) s.bestMelon = r.melon;

  // 该难度下的纪录（结算界面用这个判断"新纪录"）
  const diffRec = s.byDifficulty[r.difficulty] || { bestTime: 0, bestMelon: 0 };
  const isDiffBestTime = r.time > diffRec.bestTime;
  const isDiffBestMelon = r.melon > diffRec.bestMelon;
  if (isDiffBestTime) diffRec.bestTime = r.time;
  if (isDiffBestMelon) diffRec.bestMelon = r.melon;
  if (r.difficulty) s.byDifficulty[r.difficulty] = diffRec;

  // 分维度最佳
  if (r.weather) {
    const prev = s.byWeather[r.weather] || 0;
    if (r.time > prev) s.byWeather[r.weather] = r.time;
  }

  // 难度纪录：每个难度单独存 { bestTime, bestMelon }
  //   ⚠️ 旧存档里 byDifficulty[diff] 可能是个数字（早期只记时间），这里做兼容迁移
  if (r.difficulty) {
    const cur = s.byDifficulty[r.difficulty];
    if (typeof cur === 'number' || !cur) {
      s.byDifficulty[r.difficulty] = {
        bestTime: typeof cur === 'number' ? cur : 0,
        bestMelon: 0
      };
    }
  }

  // 积分：按难度决定"多少秒 1 积分"
  //   简单 12s / 普通 9s / 困难 6s
  const SEC_PER_POINT = { easy: 12, normal: 9, hard: 6 };
  const secPer = SEC_PER_POINT[r.difficulty] ?? 9;
  const gainedPoints = Math.max(0, Math.floor(r.time / secPer));
  d.points += gainedPoints;

  saveSlot(id, d);
  return {
    isBestTime, isBestMelon,
    isDiffBestTime, isDiffBestMelon,
    diffBestTime: diffRec.bestTime,       // 本难度最高生存时长（已含本局）
    diffBestMelon: diffRec.bestMelon,
    gainedPoints
  };
}

// ===================== 升级 =====================

/** 升级消耗：首次 15，之后每升一级 +5（15 / 20 / 25 / 30 …）*/
export const UPGRADE_BASE_COST = 15;
export const UPGRADE_STEP = 5;
export function upgradeCost(level) {
  return UPGRADE_BASE_COST + level * UPGRADE_STEP;
}

/** 升级项定义（id → 显示信息、每次的增益） */
export const UPGRADES = [
  { id: 'speed',   name: '移动速度', desc: '+0.1 m/s', gainPerLevel: 0.1, maxLevel: 10 },
  { id: 'stamina', name: '体力',     desc: '+1 点',    gainPerLevel: 1,   maxLevel: 10 }
];

/**
 * 花积分升一级。
 * @returns {{ ok:boolean, reason?:string, points?:number, level?:number }}
 */
export function upgrade(id, perkId) {
  const d = loadSlot(id);
  if (!d) return { ok: false, reason: 'no-save' };

  const def = UPGRADES.find((u) => u.id === perkId);
  const owned = (d.perks && d.perks[perkId]) || 0;
  if (def && owned >= def.maxLevel) {
    return { ok: false, reason: 'maxed', maxLevel: def.maxLevel };
  }

  const cost = upgradeCost(d.level);
  if (d.points < cost) return { ok: false, reason: 'no-points', cost, points: d.points };

  d.points -= cost;
  d.level += 1;
  if (d.perks[perkId] == null) d.perks[perkId] = 0;
  d.perks[perkId] += 1;

  saveSlot(id, d);
  return { ok: true, cost, points: d.points, level: d.level };
}

/** 重命名存档（长度由调用方限制） */
export function renameSlot(id, name) {
  const d = loadSlot(id);
  if (!d) return false;
  const clean = String(name || '').trim();
  if (!clean) return false;
  d.name = clean.slice(0, 6);   // 兜底：最多 6 个字符
  return saveSlot(id, d);
}

/** 清空某个槽位（UI 上的"删除存档"用，目前没接） */
export function deleteSlot(id) {
  try {
    localStorage.removeItem(KEY(id));
    return true;
  } catch {
    return false;
  }
}

/** 清空全部存档（调试用） */
export function clearAllSlots() {
  for (let i = 1; i <= SLOT_COUNT; i++) deleteSlot(i);
  clearActiveSlot();
}

export { SLOT_COUNT, SAVE_VERSION };

/** 名称最大长度（字符数，一个汉字算 1） */
export const NAME_MAX = 6;
