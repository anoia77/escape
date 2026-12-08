// ===================== 联机大厅（本地模拟层）=====================
//
// ⚠️ 现在没有服务端，房间数据存在**本机 localStorage**：
//    同一浏览器能看到自己创建的房间，换浏览器看不到。
//    这是一个可替换的"假后端" —— 等接上真服务端（WebSocket / Supabase），
//    只要把下面这几个函数换成网络请求，UI 完全不用改。
//
// 数据结构刻意按"服务端会长什么样"设计，避免以后大改。

const ROOMS_KEY = 'melon.lobby.rooms.v1';
const ROOM_KEY = (id) => `melon.lobby.room.${id}.v1`;

export const PAGE_SIZE = 6;      // 每页房间数
export const MAX_PAGES = 10;     // 最多页数
export const MAX_ROOM_PLAYERS = 5;

/** 房间内座位 */
export const SEAT = {
  ESCAPE: 'escape',   // 逃脱者（最多 4）
  HUNTER: 'hunter',   // 追捕者（最多 1）
  READY: 'ready'      // 预备区（最多 5）
};

export const SEAT_CAPS = {
  escape: 4,
  hunter: 1,
  ready: 5
};

// ---------------------------------------------------------------- 存取

function readRooms() {
  try {
    const raw = localStorage.getItem(ROOMS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeRooms(list) {
  try {
    localStorage.setItem(ROOMS_KEY, JSON.stringify(list));
  } catch (e) {
    console.warn('[联机] 写入房间列表失败：', e);
  }
}

function readRoom(id) {
  try {
    const raw = localStorage.getItem(ROOM_KEY(id));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeRoom(id, room) {
  try {
    localStorage.setItem(ROOM_KEY(id), JSON.stringify(room));
  } catch (e) {
    console.warn('[联机] 写入房间失败：', e);
  }
}

// ---------------------------------------------------------------- 房间号

/** 6 位随机房间号（不重复） */
function genRoomId(existing) {
  for (let i = 0; i < 50; i++) {
    const id = String(Math.floor(100000 + Math.random() * 900000));
    if (!existing.some((r) => r.id === id)) return id;
  }
  return String(Date.now()).slice(-6);
}

// ---------------------------------------------------------------- 大厅

/** 全部房间（按创建时间正序 —— 页码要用下标算，不能乱序）
 *
 *  读取时顺手做一次**空房清理**：
 *    列表里的 players 只是缓存，可能因为异常退出（直接关标签页、崩溃）而没被更新，
 *    所以以房间文件里的真实 players 为准 —— 0 人就销毁，别让死房间占着列表位置。
 */
export function listRooms() {
  const all = readRooms();
  const alive = [];
  let removed = 0;

  for (const r of all) {
    const room = readRoom(r.id);
    if (!room || !Array.isArray(room.players) || room.players.length === 0) {
      try { localStorage.removeItem(ROOM_KEY(r.id)); } catch { /* 忽略 */ }
      removed++;
      continue;
    }
    // [联机] 房间里只剩 AI（真人都走了）→ 自动清除，不再占着大厅
    if (room.players.every((p) => p.isBot)) {
      try { localStorage.removeItem(ROOM_KEY(r.id)); } catch { /* 忽略 */ }
      removed++;
      continue;
    }
    r.players = room.players.length;      // 用真实值刷新缓存
    alive.push(r);
  }

  if (removed) {
    writeRooms(alive);
    console.log(`[联机] 清理了 ${removed} 个空房间/纯 AI 房间`);
  }

  return alive.sort((a, b) => a.createdAt - b.createdAt);
}

/** 第 page 页的房间（page 从 1 开始） */
export function roomsOnPage(page) {
  const all = listRooms();
  const start = (page - 1) * PAGE_SIZE;
  return all.slice(start, start + PAGE_SIZE);
}

/** 总页数（至少 1 页） */
export function totalPages() {
  const n = listRooms().length;
  return Math.max(1, Math.min(MAX_PAGES, Math.ceil(n / PAGE_SIZE)));
}

/**
 * 创建房间。
 * @returns {{ ok:boolean, id?:string, reason?:string }}
 */
export function createRoom(selfName = '玩家1') {
  const all = readRooms();
  if (all.length >= PAGE_SIZE * MAX_PAGES) {
    return { ok: false, reason: 'full-lobby' };   // 最多 60 个房间
  }

  const id = genRoomId(all);
  const now = Date.now();

  const room = {
    id,
    createdAt: now,
    hostId: 'self',
    map: 'random',
    mode: '1v1',            // '1v1' | '1vN'
    started: false,
    players: [
      // 房主先进预备区：座位由玩家自己点（点空位就换过去）
      { id: 'self', name: selfName, seat: SEAT.READY, isSelf: true, isHost: true }
    ]
  };

  writeRoom(id, room);
  all.push({ id, createdAt: now, players: 1, map: 'random', mode: '1v1' });
  writeRooms(all);

  console.log(`[联机] 已创建房间 ${id}`);
  return { ok: true, id };
}

/**
 * 搜索房间号。
 * @returns {{ found:boolean, page?:number, room?:object }}
 */
export function searchRoom(id) {
  const all = listRooms();
  const idx = all.findIndex((r) => r.id === String(id));
  if (idx < 0) return { found: false };
  return {
    found: true,
    page: Math.floor(idx / PAGE_SIZE) + 1,
    room: all[idx]
  };
}

// ---------------------------------------------------------------- 房间内

/** 读房间（不存在返回 null） */
export function getRoom(id) {
  const r = readRoom(id);
  if (!r) return null;
  // 人数按 players 实时算，避免和列表里的缓存值不一致
  r.playerCount = r.players.length;
  return r;
}

/** 改名（只允许改自己） */
export function renameSelf(roomId, newName) {
  const room = readRoom(roomId);
  if (!room) return false;
  const me = room.players.find((p) => p.isSelf);
  if (!me) return false;
  const clean = Array.from(String(newName || '').trim()).slice(0, 6).join('');
  if (!clean) return false;
  me.name = clean;
  writeRoom(roomId, room);
  return true;
}

/**
 * 换座位（自己是预备区 / 目标座位有空位就换过去）。
 * ⚠️ 换位申请（对方同意/拒绝）要服务端转发，这里只做本地即时切换，
 *    先把 UI 跑通，逻辑等联机时替换。
 */
export function switchSeat(roomId, seat) {
  const room = readRoom(roomId);
  if (!room) return { ok: false, reason: 'no-room' };

  const me = room.players.find((p) => p.isSelf);
  if (!me) return { ok: false, reason: 'not-in-room' };

  const used = room.players.filter((p) => p.seat === seat).length;
  if (used >= SEAT_CAPS[seat]) return { ok: false, reason: 'seat-full' };

  me.seat = seat;
  writeRoom(roomId, room);
  return { ok: true };
}

/**
 * 当前玩家离开房间。
 *
 * 规则（按需求）：
 *   ① 离开的是房主 → 房主身份**随机转给**房间内剩下的一名玩家
 *   ② 所有人离开 → **销毁房间**（列表里也一并移除）
 */
export function leaveRoom(roomId) {
  const room = readRoom(roomId);
  if (!room) return { destroyed: false };

  const me = room.players.find((p) => p.isSelf);
  if (!me) return { destroyed: false };

  const wasHost = !!me.isHost;
  room.players = room.players.filter((p) => p.id !== me.id);

  // ① 房主离开：随机挑一个剩下的人当房主
  if (wasHost && room.players.length > 0) {
    const idx = Math.floor(Math.random() * room.players.length);
    const next = room.players[idx];
    next.isHost = true;
    room.hostId = next.id;
    console.log(`[联机] 房主离开，房主转给「${next.name}」`);
  }

  // ② 房间空了：销毁
  if (room.players.length === 0) {
    try { localStorage.removeItem(ROOM_KEY(roomId)); } catch { /* 忽略 */ }
    writeRooms(readRooms().filter((r) => r.id !== roomId));
    console.log(`[联机] 房间 ${roomId} 已无人，销毁`);
    return { destroyed: true };
  }

  writeRoom(roomId, room);

  // 同步大厅列表里的人数
  const all = readRooms();
  const item = all.find((r) => r.id === roomId);
  if (item) {
    item.players = room.players.length;
    writeRooms(all);
  }
  return { destroyed: false };
}

/**
 * 尝试进入房间（把自己加进玩家列表）。
 *
 * 规则：房间已满 5 人时**不能再进**（包括房主之外的任何人）。
 *   已经在这个房间里的人（比如从游戏返回房间）不算新增，直接放行。
 *
 * @returns {{ ok:boolean, reason?:string, room?:object }}
 */
export function joinRoom(roomId, selfName = '玩家1') {
  const room = readRoom(roomId);
  if (!room) return { ok: false, reason: 'no-room' };

  const already = room.players.find((p) => p.isSelf);
  if (already) return { ok: true, room };

  if (room.players.length >= MAX_ROOM_PLAYERS) {
    console.log(`[联机] 房间 ${roomId} 已满（${room.players.length}/${MAX_ROOM_PLAYERS}），拒绝进入`);
    return { ok: false, reason: 'full' };
  }

  room.players.push({
    id: 'self',
    name: selfName,
    seat: SEAT.READY,     // 新进来的人先落预备区
    isSelf: true,
    isHost: false
  });
  writeRoom(roomId, room);

  const all = readRooms();
  const item = all.find((r) => r.id === roomId);
  if (item) {
    item.players = room.players.length;
    writeRooms(all);
  }

  return { ok: true, room };
}

/**
 * 往**逃脱者**区塞 AI 玩家（占位模拟联机）。
 * @returns {{ ok:boolean, added:number, reason?:string }}
 */
export function addBotsToEscape(roomId, count = 4) {
  const room = readRoom(roomId);
  if (!room) return { ok: false, added: 0, reason: 'no-room' };

  const escapeNow = room.players.filter((p) => p.seat === SEAT.ESCAPE).length;
  const roomLeft = SEAT_CAPS.escape - escapeNow;
  if (roomLeft <= 0) return { ok: false, added: 0, reason: 'full' };

  const totalLeft = MAX_ROOM_PLAYERS - room.players.length;
  const n = Math.min(count, roomLeft, totalLeft);
  if (n <= 0) return { ok: false, added: 0, reason: 'full' };

  // 名字接着现有玩家数往后排：玩家2、玩家3…
  let seq = room.players.length + 1;

  for (let i = 0; i < n; i++) {
    room.players.push({
      id: `bot-${Date.now()}-${i}`,
      name: `玩家${seq++}`,
      seat: SEAT.ESCAPE,
      isSelf: false,
      isHost: false,
      isBot: true
    });
  }

  writeRoom(roomId, room);

  const all = readRooms();
  const item = all.find((r) => r.id === roomId);
  if (item) {
    item.players = room.players.length;
    writeRooms(all);
  }

  console.log(`[联机] 房间 ${roomId} 加入 ${n} 个 AI 到逃脱者区`);
  return { ok: true, added: n };
}

// ===================== 换位申请 =====================
//
// 规则（按需求）：
//   · 申请人 10 秒内只能申请一次
//   · 被申请人同一时间只能挂着一张申请卡（被别人申请时，再有人来申请会被拒）
//   · 申请卡 6 秒未处理 → 自动拒绝
//   · 同意 → 两人座位互换；拒绝 → 申请人收到"对方拒绝"提示
//
// ⚠️ 现在是**单机模拟**：申请对象只有 AI，AI 会在 1.5~3 秒后随机答复。
//    接服务端时，这里改成"发消息 → 等服务端回执"，UI 层不用动。

export const SWAP_COOLDOWN_MS = 10000;
export const SWAP_TIMEOUT_MS = 6000;

const swap = {
  pending: null,       // { fromId, toId, targetName, at, timer }
  lastReqAt: 0,
  lastRejectName: ''   // 最近一次被拒绝的对方名字（给"对方拒绝"卡片用）
};

/** 现在是否有待处理的申请 */
export function hasPendingSwap() {
  return !!swap.pending;
}

/** 距离上次申请还剩多少毫秒（0 = 可以申请） */
export function swapCooldownLeft() {
  const left = SWAP_COOLDOWN_MS - (Date.now() - swap.lastReqAt);
  return left > 0 ? left : 0;
}

/**
 * 发起换位申请。
 * @returns {{ ok:boolean, reason?:string, left?:number, targetName?:string }}
 */
export function requestSwap(roomId, targetId) {
  const left = swapCooldownLeft();
  if (left > 0) {
    return { ok: false, reason: 'cooldown', left };
  }
  if (swap.pending) {
    return { ok: false, reason: 'busy' };
  }

  const room = readRoom(roomId);
  if (!room) return { ok: false, reason: 'no-room' };

  const me = room.players.find((p) => p.isSelf);
  const target = room.players.find((p) => p.id === targetId);
  if (!me || !target || target.isSelf) return { ok: false, reason: 'no-target' };

  swap.pending = {
    fromId: me.id,
    toId: target.id,
    targetName: target.name,
    at: Date.now()
  };
  swap.lastReqAt = Date.now();

  console.log(`[联机] 已向「${target.name}」发起换位申请`);
  return { ok: true, targetName: target.name };
}

/**
 * 处理申请（同意 / 拒绝）。
 * @returns {{ ok:boolean, accepted?:boolean, targetName?:string }}
 */
export function resolveSwap(roomId, accept) {
  const p = swap.pending;
  if (!p) return { ok: false };

  const room = readRoom(roomId);
  const name = p.targetName;
  swap.pending = null;

  if (!room) return { ok: false };

  const a = room.players.find((x) => x.id === p.fromId);
  const b = room.players.find((x) => x.id === p.toId);
  if (!a || !b) return { ok: false };

  if (accept) {
    const t = a.seat;
    a.seat = b.seat;
    b.seat = t;
    writeRoom(roomId, room);
    console.log(`[联机] 「${name}」同意了换位`);
    return { ok: true, accepted: true, targetName: name };
  }

  swap.lastRejectName = name;
  console.log(`[联机] 「${name}」拒绝了换位`);
  return { ok: true, accepted: false, targetName: name };
}

/** 清掉申请状态（离开房间 / 换房间时调用） */
export function clearSwapState() {
  swap.pending = null;
  swap.lastReqAt = 0;
  swap.lastRejectName = '';
}

/** 更新房间的地图 / 模式（仅房主） */
export function updateRoomSettings(roomId, patch) {
  const room = readRoom(roomId);
  if (!room) return false;
  if (patch.map) room.map = patch.map;
  if (patch.mode) room.mode = patch.mode;
  writeRoom(roomId, room);

  // 列表里的缓存也同步
  const all = readRooms();
  const item = all.find((r) => r.id === roomId);
  if (item) {
    item.map = room.map;
    item.mode = room.mode;
    writeRooms(all);
  }
  return true;
}

/** 调试：清空所有房间 */
export function clearLobby() {
  const all = readRooms();
  for (const r of all) {
    try { localStorage.removeItem(ROOM_KEY(r.id)); } catch { /* 忽略 */ }
  }
  try { localStorage.removeItem(ROOMS_KEY); } catch { /* 忽略 */ }
}
