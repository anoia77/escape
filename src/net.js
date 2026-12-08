// ===================== 联机网络层（客户端） =====================
//
// 职责单一：维护一条 WebSocket，负责"发自己 / 收别人"。
// 不碰 three、不碰游戏逻辑 —— 上层拿到回调自己决定怎么用。
//
// 开关：CONFIG.net.enabled（默认 false）。关闭时本模块完全不介入，
//       现有本地模拟（AI 占位）继续按原样工作。

import { CONFIG } from './config.js';

let ws = null;
let myId = null;
let roomId = null;
let connected = false;

/** 远端玩家：id -> { name, role, pos: {x,y,z}, yaw, act, lastSeen } */
const peers = new Map();        // 独立游戏连接用（保留兼容）
const lobbyPeers = new Map();   // 大厅连接下的游戏内远端玩家：id -> { seat, pos, yaw, act, lastSeen }

// ---- 大厅（房间列表）----
let lobbyWs = null;
let lobbyRooms = [];          // 服务端推来的房间摘要
let lobbyRoom = null;         // 自己当前所在房间的完整数据
let lobbySelfId = null;
let lobbyConnected = false;

const lobbyListeners = {
  rooms: null,      // (rooms) => void
  room: null,       // (room) => void
  startGame: null,  // (msg) => void  全员就绪，服务端下发开始
  enterReady: null, // (room) => void 房主发起准备，所有人进准备卡
  swapRequest: null,// ({fromId,fromName,...}) => void 有人申请和我换位
  swapResult: null, // ({accepted,byName}) => void 我的换位申请有结果了
  error: null       // (msg) => void
};

const listeners = {
  joined: null,      // ({ id, peers }) => void
  peerJoin: null,    // ({ id, name, role }) => void
  peerPos: null,     // ({ id, x, y, z, yaw, act }) => void
  peerLeave: null,   // ({ id }) => void
  action: null,      // ({ id, kind, data }) => void
  open: null,
  close: null
};

export function isNetEnabled() {
  // 运行时以 state.netEnabled 为准（main.js 会写一个全局开关），
  // 配置项只是默认值。
  return !!(CONFIG.net && CONFIG.net.enabled);
}

export function isConnected() {
  return connected;
}

export function getMyId() {
  return myId;
}

export function getPeers() {
  // 联机实际用的是大厅连接里的远端
  return lobbyPeers.size ? lobbyPeers : peers;
}

// ===================== 大厅 =====================

export function isLobbyConnected() {
  return lobbyConnected;
}

export function getRoomsCache() {
  return lobbyRooms;
}

export function getRoomCache(id) {
  if (lobbyRoom && (!id || lobbyRoom.id === String(id))) return lobbyRoom;
  return null;
}

export function getLobbySelfId() {
  return lobbySelfId;
}

/** 连接大厅（只订阅房间列表，不进游戏） */
export function connectLobby(url, cb = {}) {
  Object.assign(lobbyListeners, cb);
  if (lobbyWs && lobbyWs.readyState === 1) {
    sendLobby({ t: 'lobby' });
    return Promise.resolve();
  }

  // 联机服务地址优先级：
  //   ① 显式传入（调试用）
  //   ② 构建期环境变量 VITE_WS_URL（部署到 Netlify/Vercel 时填公网地址）
  //   ③ 本地开发：当前主机的 8081
  //   ④ HTTPS 页面必须用 wss://，否则浏览器直接拦
  const envUrl = (typeof import.meta !== 'undefined' && import.meta.env)
    ? import.meta.env.VITE_WS_URL
    : undefined;
  const u = url || envUrl || (location.protocol === 'https:'
    ? `wss://${location.hostname}`
    : `ws://${location.hostname}:8081`);
  return new Promise((resolve, reject) => {
    let settled = false;
    lobbyWs = new WebSocket(u);

    // [改] 5s → 90s：云端服务（Render 等）冷启动要 30~60 秒，5 秒必然误判超时。
    //   连上之前如果超过 3 秒，通知界面显示"正在唤醒服务器"，避免用户以为卡死。
    const slowTimer = setTimeout(() => {
      if (settled) return;
      if (lobbyListeners.status) lobbyListeners.status('slow');
    }, 3000);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(slowTimer);
      reject(new Error('大厅连接超时（90 秒）'));
    }, 90000);

    lobbyWs.onopen = () => {
      clearTimeout(slowTimer);
      if (lobbyListeners.status) lobbyListeners.status('open');
      lobbyConnected = true;
      sendLobby({ t: 'lobby' });
      if (!settled) { settled = true; clearTimeout(timer); resolve(); }
    };

    lobbyWs.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }

      if (m.t === 'rooms') {
        lobbyRooms = m.rooms || [];
        if (lobbyListeners.rooms) lobbyListeners.rooms(lobbyRooms);
        return;
      }
      if (m.t === 'room') {
        lobbyRoom = m.room;
        // 服务端按"查看者"标记 isSelf —— 这里记下自己的 id，
        // 后面 startGame 判断"哪一行是我"要用（技能发放靠它）
        const meInRoom = (lobbyRoom.players || []).find((p) => p.isSelf);
        if (meInRoom) lobbySelfId = meInRoom.id;
        if (lobbyListeners.room) lobbyListeners.room(lobbyRoom);
        return;
      }
      if (m.t === 'swapRequest') {
        if (lobbyListeners.swapRequest) lobbyListeners.swapRequest(m);
        return;
      }
      if (m.t === 'swapResult') {
        if (lobbyListeners.swapResult) lobbyListeners.swapResult(m);
        return;
      }
      if (m.t === 'enterReady') {
        if (m.room) {
          lobbyRoom = m.room;
          const me = (m.room.players || []).find((p) => p.isSelf);
          if (me) lobbySelfId = me.id;
        }
        if (lobbyListeners.enterReady) lobbyListeners.enterReady(m.room);
        return;
      }
      if (m.t === 'pos') {
        // 游戏内位置（走大厅连接）
        if (!lobbyPeers.get(m.id)) {
          lobbyPeers.set(m.id, {
            name: '(远端)', seat: m.seat || 'escape',
            pos: null, yaw: 0, pitch: 0, spd: 0, act: '', lastSeen: performance.now()
          });
        }
        const q = lobbyPeers.get(m.id);
        if (q) {
          q.pos = { x: m.x, y: m.y, z: m.z };
          q.yaw = m.yaw;
          q.pitch = m.pitch || 0;
          q.spd = +m.spd || 0;
          q.act = m.act;
          q.seat = m.seat || q.seat;
          q.lastSeen = performance.now();
        }
        if (lobbyListeners.peerPos) lobbyListeners.peerPos(m);
        return;
      }

      if (m.t === 'surrender') {
        if (lobbyListeners.surrender) lobbyListeners.surrender(m);
        return;
      }

      if (m.t === 'kicked') {
        if (lobbyListeners.kicked) lobbyListeners.kicked(m);
        return;
      }

      if (m.t === 'matchEnded') {
        if (lobbyListeners.matchEnded) lobbyListeners.matchEnded(m);
        return;
      }

      if (m.t === 'peerLeave') {
        lobbyPeers.delete(m.id);
        if (lobbyListeners.peerLeave) lobbyListeners.peerLeave(m);
        return;
      }

      if (m.t === 'action') {
        if (lobbyListeners.action) lobbyListeners.action(m);
        return;
      }

      if (m.t === 'startGame') {
        if (lobbyListeners.startGame) lobbyListeners.startGame(m);
        return;
      }
      if (m.t === 'error') {
        if (lobbyListeners.error) lobbyListeners.error(m.msg);
        return;
      }
    };

    lobbyWs.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('大厅连接失败'));
    };

    lobbyWs.onclose = () => {
      lobbyConnected = false;
      lobbyWs = null;
      lobbyRooms = [];
      lobbyPeers.clear();
    };
  });
}

let _dropLogged = 0;
function sendLobby(obj) {
  if (!lobbyWs || lobbyWs.readyState !== 1) {
    if (_dropLogged < 5) {
      _dropLogged++;
      console.warn('[net] 消息被丢弃', obj.t,
        '| lobbyWs:', lobbyWs ? 'readyState=' + lobbyWs.readyState : 'null',
        '| lobbyConnected:', lobbyConnected);
    }
    return;
  }
  try { lobbyWs.send(JSON.stringify(obj)); } catch { /* 忽略 */ }
}

export function createRoomReq(name, cb) {
  if (cb) lobbyListeners.room = cb;
  sendLobby({ t: 'createRoom', name });
}

export function joinRoomReq(roomId, name, cb) {
  if (cb) lobbyListeners.room = cb;
  sendLobby({ t: 'joinRoom', roomId, name });
}

export function setSeatReq(seat) {
  sendLobby({ t: 'setSeat', seat });
}

export function addBotsReq(count = 4) {
  sendLobby({ t: 'addBots', count });
}

export function renameReq(name) {
  sendLobby({ t: 'rename', name });
}

export function leaveRoomReq() {
  sendLobby({ t: 'leaveLobbyRoom' });
  lobbyRoom = null;
}

export function backToRoomReq() {
  sendLobby({ t: 'backToRoom' });
}

export function surrenderReq() {
  sendLobby({ t: 'surrender' });
}

export function roomSettingsReq(patch) {
  sendLobby({ t: 'roomSettings', ...patch });
}

export function requestSwapReq(targetId) {
  sendLobby({ t: 'requestSwap', targetId });
}

export function resolveSwapReq(fromId, accept) {
  sendLobby({ t: 'resolveSwap', fromId, accept });
}

export function beginReadyReq() {
  sendLobby({ t: 'beginReady' });
}

export function setReadyReq(skill) {
  sendLobby({ t: 'setReady', skill });
}

export function refreshRoomsReq() {
  sendLobby({ t: 'listRooms' });
}

export function closeLobby() {
  if (lobbyWs) { try { lobbyWs.close(); } catch { /* 忽略 */ } }
  lobbyWs = null;
  lobbyConnected = false;
  lobbyRooms = [];
  lobbyRoom = null;
}

/**
 * 连接并加入房间。
 * @param {string} rid 房间号
 * @param {string} name 自己的名字
 * @param {'hunter'|'escape'} role 自己的角色
 * @param {object} cb 回调集合（可选）
 */
export function connect(rid, name, role, cb = {}) {
  if (ws) disconnect();

  Object.assign(listeners, cb);

  const url = (CONFIG.net && CONFIG.net.url) || `ws://${location.hostname}:8081`;
  roomId = rid;

  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      reject(err);
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* 忽略 */ }
      reject(new Error('连接超时'));
    }, 5000);

    ws.onopen = () => {
      connected = true;
      send({ t: 'join', roomId: rid, name, role });
      if (listeners.open) listeners.open();
    };

    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }

      if (m.t === 'joined') {
        myId = m.id;
        peers.clear();
        for (const p of m.peers || []) {
          if (p.id === myId) continue;
          peers.set(p.id, { name: p.name, role: p.role, pos: null, yaw: 0, act: '', lastSeen: performance.now() });
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ id: myId, peers: [...peers.entries()].map(([id, p]) => ({ id, ...p })) });
        }
        if (listeners.joined) listeners.joined(m);
        return;
      }

      if (m.t === 'peerJoin') {
        if (m.id === myId) return;
        peers.set(m.id, { name: m.name, role: m.role, pos: null, yaw: 0, act: '', lastSeen: performance.now() });
        if (listeners.peerJoin) listeners.peerJoin(m);
        return;
      }

      if (m.t === 'surrender') {
        if (lobbyListeners.surrender) lobbyListeners.surrender(m);
        return;
      }

      if (m.t === 'kicked') {
        if (lobbyListeners.kicked) lobbyListeners.kicked(m);
        return;
      }

      if (m.t === 'matchEnded') {
        if (lobbyListeners.matchEnded) lobbyListeners.matchEnded(m);
        return;
      }

      if (m.t === 'peerLeave') {
        peers.delete(m.id);
        if (listeners.peerLeave) listeners.peerLeave(m);
        return;
      }

      if (m.t === 'action') {
        if (listeners.action) listeners.action(m);
      }
    };

    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('连接失败'));
    };

    ws.onclose = () => {
      connected = false;
      ws = null;
      myId = null;
      peers.clear();
      if (listeners.close) listeners.close();
    };
  });
}

export function disconnect() {
  if (ws) {
    try { ws.close(); } catch { /* 忽略 */ }
    ws = null;
  }
  connected = false;
  myId = null;
  peers.clear();
}

/** 发一条消息（未连接时静默丢弃） */
function send(obj) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(obj)); } catch { /* 忽略 */ }
}

/** 上报自己的位置（走大厅连接，不需要再开第二条 WebSocket） */
let _posSent = 0;
export function sendPos(x, y, z, yaw, act, pitch = 0, speed = 0) {
  if (!lobbyConnected) {
    if (_posSent === 0) { _posSent = -1; console.warn('[net] sendPos 被丢弃：大厅未连接'); }
    return;
  }
  if (_posSent >= 0 && _posSent < 3) {
    _posSent++;
    console.log('[net] sendPos #' + _posSent, x.toFixed(1), z.toFixed(1), act);
  }
  sendLobby({
    t: 'pos',
    x: +x.toFixed(2),
    y: +y.toFixed(2),
    z: +z.toFixed(2),
    yaw: +yaw.toFixed(3),
    pitch: +pitch.toFixed(3),
    spd: +(+speed).toFixed(2),
    act: act || ''
  });
}

/** 发一次攻击事件 */
export function sendAction(kind, data) {
  if (!lobbyConnected) return;
  sendLobby({ t: 'action', kind, data });
}

/** 清理超时未更新的远端（3 秒没消息就当掉线） */
// 调试：控制台可调 window.__netPeers() 查看远端状态
if (typeof window !== 'undefined') {
  window.__netPeers = () => [...getPeers().entries()].map(([id, p]) => ({
    id: id.slice(0, 6), seat: p.seat, pos: p.pos,
    age: Math.round(performance.now() - p.lastSeen)
  }));
  window.__netInfo = () => ({
    lobbyConnected, lobbyRooms: lobbyRooms.length,
    lobbyRoom: lobbyRoom ? lobbyRoom.id : null, peers: getPeers().size
  });
}

export function pruneStalePeers(maxAgeMs = 3000) {
  const now = performance.now();
  let changed = false;
  for (const map of [peers, lobbyPeers]) {
    for (const [id, p] of map) {
      if (now - p.lastSeen > maxAgeMs) {
        map.delete(id);
        changed = true;
      }
    }
  }
  return changed;
}
