// ===================== 蜜瓜大逃亡 · 联机服务（Deno Deploy 单文件版） =====================
//
// 部署：https://dash.deno.com → New Project → Playground → 粘贴本文 → Deploy
// 部署后拿到 https://xxx.deno.dev，前端用 wss://xxx.deno.dev 连接。
//
// 结构：业务逻辑（房间 / 位置 / 广播）在前，Deno 的 WebSocket 入口在后。

// ===================== 联机服务（本地开发用） =====================
//
// 极简 WebSocket 房间服务：
//   · join   → 加入房间，回发现有玩家列表，并通知其他人
//   · pos    → 位置/朝向/动作，直接转发给房间内其他人（不落库）
//   · action → 攻击等一次性事件，转发
//   · 断线   → 广播 peerLeave，房间空了就回收
//
// 启动：node server/index.js
// 端口：8081（和 vite 的 5173 不冲突）
//
// ⚠️ 这是开发用的"信任客户端"版本：不做校验、不做判定、不防作弊。
//    正式上线需要把命中判定搬到服务端，见《联机待做清单.md》P3-14。

// 不 import 'ws'：这个文件只放业务逻辑，Node / Deno 两个入口各自负责建连接。
const randomUUID = () => crypto.randomUUID();

const DEFAULT_PORT = Number(process.env.PORT || 8081);

/** roomId -> { players: Map<clientId, { ws, name, role }> }  ← 游戏内房间（位置广播用） */
const rooms = new Map();

/** roomId -> { id, createdAt, hostId, map, mode, players: [{ id, name, seat, isSelf, isBot }] } ← 大厅房间 */
const lobbyRooms = new Map();
let roomSeq = 1000;

const SEAT_CAP = { escape: 4, hunter: 1, ready: 5 };
const MAX_ROOM_PLAYERS = 5;

function genRoomId() {
  roomSeq += 1;
  return String(roomSeq);
}

/** 所有连接（含大厅订阅和游戏内） */
const allClients = new Set();

/**
 * 序列化房间。
 * @param {object} r
 * @param {string} viewerId 谁在看 —— isSelf 按这个视角标记（每个客户端只"自己"是高亮）
 */
function serializeRoom(r, viewerId) {
  return {
    id: r.id,
    createdAt: r.createdAt,
    hostId: r.hostId,
    map: r.map,
    mode: r.mode,
    surrenderBy: r.surrenderBy || null,
    players: r.players.map((p) => ({
      id: p.id,
      name: p.name,
      seat: p.seat,
      isSelf: !p.isBot && p.id === viewerId,
      isBot: !!p.isBot,
      inGame: !!p.inGame,
      skill: p.skill || null,
      ready: !!p.ready,
      isHost: r.hostId === p.id
    }))
  };
}

/** 房主不在房间（退出/掉线）时，转给下一个真人 */
function ensureHost(room) {
  if (!room) return;
  const host = room.players.find((p) => p.id === room.hostId && !p.isBot);
  if (host) return;
  const next = room.players.find((p) => !p.isBot);
  room.hostId = next ? next.id : null;
  if (next) console.log(`[房间 ${room.id}] 房主转给 ${next.name}(${next.id})`);
}

/** 把最新的房间数据推给房间内所有真人 */
function broadcastRoom(rid) {
  const r = lobbyRooms.get(rid);
  if (!r) return;
  for (const ws of allClients) {
    if (ws.lobbyRoomId !== rid) continue;
    if (ws.readyState !== 1) continue;
    send(ws, { t: 'room', room: serializeRoom(r, ws.cid) });
  }
}

function roomSummaries() {
  return [...lobbyRooms.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      players: r.players.length,
      map: r.map,
      mode: r.mode,
      hostName: (r.players.find((p) => p.isSelf) || {}).name || '玩家'
    }));
}

/** 房间一旦没有任何真人，就删掉（纯 AI 房间不保留） */
function gcRoom(rid) {
  const r = lobbyRooms.get(rid);
  if (!r) return;
  if (r.players.every((p) => p.isBot)) {
    lobbyRooms.delete(rid);
    console.log(`[大厅] 房间 ${rid} 只剩 AI，已回收`);
  }
}

/** 房间数据变了，推给所有连了大厅的人 */
function pushRooms() {
  const msg = JSON.stringify({ t: 'rooms', rooms: roomSummaries() });
  for (const c of lobbyClients) {
    if (c.ws.readyState === 1) {
      try { c.ws.send(msg); } catch { /* 忽略 */ }
    }
  }
}

/**
 * 所有参战者（逃脱者 + 追捕者）都就绪 → 广播开始。
 * 预备区的人不参与，也不阻塞开局。
 */
// 与 index.html 的 #mapPick 一一对应
const WEATHER_MAPS = [
  'clear|day', 'rain|day', 'snow|day', 'haze|day', 'hail|day',
  'clear|night', 'rain|night', 'snow|night', 'haze|night', 'hail|night'
];

function maybeStart(room) {
  if (room.started) return;
  const fighters = room.players.filter((p) => p.seat === 'escape' || p.seat === 'hunter');
  if (!fighters.length) return;
  if (!fighters.every((p) => p.ready)) return;

  room.started = true;
  // 只有真正下场的人算"在游戏中"；预备区观战的人不阻塞下一局
  for (const p of room.players) {
    p.inGame = (p.seat === 'hunter' || p.seat === 'escape');
  }

  // 「随机」在开局这一刻定下来，所有人都用同一张图/同一种天气
  const fixedMap = (room.map && room.map !== 'random')
    ? room.map
    : WEATHER_MAPS[(Math.random() * WEATHER_MAPS.length) | 0];
  room.map = fixedMap;

  const base = {
    t: 'startGame',
    roomId: room.id,
    map: fixedMap,
    mode: room.mode,
    seed: Date.now() & 0xffff,
    goldenIndex: (Math.random() * 8) | 0,
    players: fighters.map((p) => ({ id: p.id, name: p.name, seat: p.seat, skill: p.skill }))
  };

  // 每人单独发：预备区的人标记观战，让他们进游戏后只看不打
  for (const ws of allClients) {
    if (ws.lobbyRoomId !== room.id || ws.readyState !== 1) continue;
    const me = room.players.find((p) => p.id === ws.cid);
    const spectator = !me || (me.seat !== 'hunter' && me.seat !== 'escape');
    try {
      ws.send(JSON.stringify({ ...base, spectator }));
    } catch { /* 忽略 */ }
  }
  console.log(`[房间 ${room.id}] 全员就绪 → 开始游戏｜地图 ${fixedMap}`);
}

/** 只订阅大厅、不进游戏的连接 */
const lobbyClients = new Set();
const posStats = { count: 0, window: 0, last: null };

// 每 2 秒报告一次位置流量，便于确认"有没有在同步"
setInterval(() => {
  const n = posStats.window;
  posStats.window = 0;
  if (n > 0) {
    console.log(`[pos] 近 2 秒收到 ${n} 条位置消息`);
  } else if (posStats.count > 0) {
    console.log('[pos] 近 2 秒**没有**位置消息（发送端停了或连接断了）');
  }
}, 2000).unref?.();

function send(ws, obj) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch { /* 忽略 */ }
  }
}

function broadcast(room, obj, exceptId) {
  const s = JSON.stringify(obj);
  for (const [id, p] of room.players) {
    if (id === exceptId) continue;
    if (p.ws.readyState === 1) {
      try { p.ws.send(s); } catch { /* 忽略 */ }
    }
  }
}

/**
 * 启动联机服务。
 * @param {number} port 监听端口（vite 插件里用 8081，独立运行时也用同一个）
 * @returns {WebSocketServer}
 */
/**
 * 一条连接的完整生命周期处理。
 * 抽成函数是为了同时支持 Node（ws 包）和 Deno（Deno.upgradeWebSocket）：
 * 两种运行时只需要把 socket 适配成"有 send / on / readyState"的对象即可。
 */
function handleConnection(ws) {
  allClients.add(ws);
  ws.cid = randomUUID().slice(0, 8);
  ws.roomId = null;
  ws.name = '玩家';
  ws.role = 'escape';

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    // ================= 大厅（房间列表）=================
    if (m.t === 'lobby') {
      lobbyClients.add({ ws });
      send(ws, { t: 'rooms', rooms: roomSummaries() });
      return;
    }

    if (m.t === 'listRooms') {
      send(ws, { t: 'rooms', rooms: roomSummaries() });
      return;
    }

    if (m.t === 'createRoom') {
      const rid = genRoomId();
      const room = {
        id: rid,
        createdAt: Date.now(),
        hostId: ws.cid,
        map: m.map || 'random',
        mode: m.mode || '1v1',
        players: [{
          id: ws.cid,
          name: (m.name || '玩家1').slice(0, 6),
          seat: 'ready',
          isSelf: true,
          isBot: false
        }]
      };
      lobbyRooms.set(rid, room);
      ws.lobbyRoomId = rid;
      broadcastRoom(rid);
      pushRooms();
      console.log(`[大厅] ${ws.name || '玩家'} 创建房间 ${rid}`);
      return;
    }

    if (m.t === 'joinRoom') {
      const room = lobbyRooms.get(String(m.roomId));
      if (!room) {
        send(ws, { t: 'error', msg: '房间不存在' });
        return;
      }
      const already = room.players.find((p) => p.id === ws.cid);
      if (!already) {
        if (room.players.length >= MAX_ROOM_PLAYERS) {
          send(ws, { t: 'error', msg: '房间已满' });
          return;
        }
        room.players.push({
          id: ws.cid,
          name: (m.name || `玩家${room.players.length + 1}`).slice(0, 6),
          seat: 'ready',
          isSelf: true,
          isBot: false
        });
      }
      ws.lobbyRoomId = room.id;
      broadcastRoom(room.id);
      pushRooms();
      console.log(`[大厅] ${ws.name || '玩家'} 进入房间 ${room.id}`);
      return;
    }

    if (m.t === 'setSeat') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === ws.cid);
      if (!me) return;
      const seat = ['escape', 'hunter', 'ready'].includes(m.seat) ? m.seat : 'ready';
      if (seat !== 'ready') {
        const used = room.players.filter((p) => p.seat === seat && p.id !== ws.cid).length;
        if (used >= SEAT_CAP[seat]) {
          send(ws, { t: 'error', msg: '该位置已满' });
          return;
        }
      }
      me.seat = seat;
      broadcastRoom(room.id);
      pushRooms();
      return;
    }

    if (m.t === 'addBots') {
      // [禁] 只支持真人 1v1，不提供 AI 占位
      send(ws, { t: 'error', msg: '当前模式不支持添加 AI' });
      return;

      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const escNow = room.players.filter((p) => p.seat === 'escape').length;
      const n = Math.min(
        Number(m.count) || 4,
        Math.max(0, SEAT_CAP.escape - escNow),
        Math.max(0, MAX_ROOM_PLAYERS - room.players.length)
      );
      for (let i = 0; i < n; i++) {
        const skills = ['freeze', 'timeStop', 'block3'];
        room.players.push({
          id: `bot-${Date.now()}-${i}`,
          name: `AI${room.players.length + 1}`,
          seat: 'escape',
          isSelf: false,
          isBot: true,
          skill: skills[(Math.random() * skills.length) | 0],
          ready: true            // AI 不用真人点确定
        });
      }
      broadcastRoom(room.id);
      pushRooms();
      return;
    }

    if (m.t === 'rename') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      const me = room && room.players.find((p) => p.id === ws.cid);
      if (me) {
        const clean = Array.from(String(m.name || '').trim()).slice(0, 6).join('');
        if (clean) me.name = clean;
        broadcastRoom(room.id);
        pushRooms();
      }
      return;
    }

    if (m.t === 'backToRoom') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === ws.cid);
      if (me) me.inGame = false;
      // 所有人都回房间了 → 这一局正式结束，可以再开始
      if (room.players.every((p) => !p.inGame)) {
        room.started = false;
        room.surrenderBy = null;
        console.log(`[房间 ${room.id}] 全员已回房间，可以重新开始`);
        // 通知观战者：这局结束了，回房间
        for (const c of allClients) {
          if (c.lobbyRoomId !== room.id || c.readyState !== 1) continue;
          try { c.send(JSON.stringify({ t: 'matchEnded' })); } catch { /* 忽略 */ }
        }
      }
      broadcastRoom(room.id);
      pushRooms();
      return;
    }

    if (m.t === 'surrender') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      console.log(`[房间 ${ws.lobbyRoomId}] ${ws.cid} 投降`);
      if (!room) { console.log('[投降] 找不到房间，丢弃'); return; }
      // 投降方认输，另一方胜利
      const msg = JSON.stringify({ t: 'surrender', id: ws.cid });
      for (const c of allClients) {
        if (c === ws || c.lobbyRoomId !== room.id || c.readyState !== 1) continue;
        try { c.send(msg); } catch { /* 忽略 */ }
      }
      room.surrenderBy = ws.cid;     // 记录：谁投降的（客户端兜底用）
      broadcastRoom(room.id);
      console.log(`[房间 ${room.id}] 投降已转发（房间内 ${room.players.length} 人）`);
      return;
    }

    if (m.t === 'roomSettings') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      // 只有房主能改
      if (room.hostId !== ws.cid) {
        send(ws, { t: 'error', msg: '只有房主可以修改设置' });
        return;
      }
      if (typeof m.map === 'string') room.map = m.map;
      if (m.mode === '1v1' || m.mode === '1vN') room.mode = m.mode;
      broadcastRoom(room.id);
      pushRooms();
      return;
    }

    if (m.t === 'requestSwap') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === ws.cid);
      const target = room.players.find((p) => p.id === String(m.targetId));
      if (!me || !target || target.isBot) {
        send(ws, { t: 'error', msg: '无法向该玩家申请换位' });
        return;
      }
      // 转发给被申请的玩家
      for (const c of allClients) {
        if (c.cid !== target.id || c.readyState !== 1) continue;
        send(c, {
          t: 'swapRequest',
          fromId: me.id,
          fromName: me.name,
          fromSeat: me.seat,
          toSeat: target.seat
        });
      }
      console.log(`[房间 ${room.id}] ${me.name} 申请换位 → ${target.name}`);
      return;
    }

    if (m.t === 'resolveSwap') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const from = room.players.find((p) => p.id === String(m.fromId));
      const me = room.players.find((p) => p.id === ws.cid);
      if (!from || !me) return;

      // 通知申请者结果
      for (const c of allClients) {
        if (c.cid !== from.id || c.readyState !== 1) continue;
        send(c, { t: 'swapResult', accepted: !!m.accept, byName: me.name });
      }

      if (m.accept) {
        const t = from.seat;
        from.seat = me.seat;
        me.seat = t;
        broadcastRoom(room.id);
        pushRooms();
        console.log(`[房间 ${room.id}] ${me.name} 同意换位`);
      } else {
        console.log(`[房间 ${room.id}] ${me.name} 拒绝换位`);
      }
      return;
    }

    if (m.t === 'beginReady') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      // 上一局还有人没回房间 → 不能开新局
      if (room.players.some((p) => p.inGame)) {
        send(ws, { t: 'error', msg: '有玩家还在上一局游戏里，等所有人回到房间' });
        return;
      }
      // 只有房主能发起
      if (room.hostId !== ws.cid) {
        send(ws, { t: 'error', msg: '只有房主可以开始游戏' });
        return;
      }
      room.started = false;
      // 清掉上一轮的就绪状态，重新来过
      for (const p of room.players) if (!p.isBot) p.ready = false;

      // [联机] 预备区的人不能进游戏：直接请出房间并告知
      const benchPlayers = room.players.filter(
        (p) => !p.isBot && p.seat !== 'hunter' && p.seat !== 'escape'
      );
      for (const bp of benchPlayers) {
        room.players = room.players.filter((p) => p.id !== bp.id);
        for (const c of allClients) {
          if (c.cid !== bp.id || c.readyState !== 1) continue;
          send(c, { t: 'kicked', msg: '游戏已开始，你不在本局阵容中' });
          c.lobbyRoomId = null;
        }
        console.log(`[房间 ${room.id}] 预备区玩家 ${bp.name} 被请出`);
      }
      if (benchPlayers.length) ensureHost(room);

      broadcastRoom(room.id);
      pushRooms();
      // 让房间里剩下的（阵容内）人进入准备卡
      for (const c of allClients) {
        if (c.lobbyRoomId !== room.id || c.readyState !== 1) continue;
        send(c, { t: 'enterReady', room: serializeRoom(room, c.cid) });
      }
      console.log(`[房间 ${room.id}] 房主发起准备`);
      return;
    }

    if (m.t === 'setReady') {
      const room = lobbyRooms.get(ws.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === ws.cid);
      if (!me) return;
      if (m.skill) me.skill = String(m.skill).slice(0, 16);
      me.ready = true;
      broadcastRoom(room.id);
      pushRooms();
      maybeStart(room);
      return;
    }

    if (m.t === 'leaveLobbyRoom') {
      const rid = ws.lobbyRoomId;
      console.log(`[房间 ${rid}] ${ws.cid} 主动离开`);
      for (const c of allClients) {
        if (c === ws || c.lobbyRoomId !== rid || c.readyState !== 1) continue;
        send(c, { t: 'peerLeave', id: ws.cid });
      }
      ws.lobbyRoomId = null;          // ⚠️ 先清标记，否则广播会把自己也带上
      const room = lobbyRooms.get(rid);
      if (room) {
        room.players = room.players.filter((p) => p.id !== ws.cid);
        ensureHost(room);
        broadcastRoom(rid);           // 只发给还留在房间里的人
        gcRoom(rid);
        pushRooms();
      }
      return;
    }

    // ---------------- 加入 ----------------
    if (m.t === 'join') {
      const rid = String(m.roomId || 'default').slice(0, 12);
      ws.roomId = rid;
      ws.name = String(m.name || '玩家').slice(0, 8);
      ws.role = m.role === 'hunter' ? 'hunter' : 'escape';

      let room = rooms.get(rid);
      if (!room) {
        room = { players: new Map() };
        rooms.set(rid, room);
      }

      // 先通知房里的人
      broadcast(room, { t: 'peerJoin', id: ws.cid, name: ws.name, role: ws.role }, ws.cid);

      room.players.set(ws.cid, { ws, name: ws.name, role: ws.role });

      // 回发：自己的 id + 现有玩家（含自己）
      const peers = [...room.players.entries()].map(([id, p]) => ({
        id, name: p.name, role: p.role
      }));
      send(ws, { t: 'joined', id: ws.cid, roomId: rid, peers });

      console.log(`[${rid}] ${ws.name}(${ws.cid}) 加入，共 ${room.players.size} 人`);
      return;
    }

    // ---------------- 位置（走大厅连接，不需要 ws.roomId）----------------
    if (m.t === 'pos') {
      const rid = ws.lobbyRoomId;
      if (!rid) {
        posStats.count++;
        if (posStats.count <= 5) console.log(`[pos] ${ws.cid} 无 lobbyRoomId，丢弃（第${posStats.count}次）`);
        return;
      }
      const lroom = lobbyRooms.get(rid);
      if (!lroom) return;

      // 找出这个连接坐在哪个位置（决定对方该用哪个模型）
      const me = lroom.players.find((p) => p.id === ws.cid);
      const seat = me ? me.seat : 'escape';

      const msg = JSON.stringify({
        t: 'pos',
        id: ws.cid,
        seat,
        x: +m.x || 0,
        y: +m.y || 0,
        z: +m.z || 0,
        yaw: +m.yaw || 0,
        pitch: +m.pitch || 0,
        spd: +m.spd || 0,
        act: typeof m.act === 'string' ? m.act : ''
      });
      let sent = 0;
      for (const c of allClients) {
        if (c === ws || c.lobbyRoomId !== rid || c.readyState !== 1) continue;
        try { c.send(msg); sent++; } catch { /* 忽略 */ }
      }
      posStats.count++;
      posStats.window++;
      posStats.last = { rid, from: ws.cid, sent };
      return;
    }

    // ---------------- 一次性事件（攻击 / 拾取 / 破坏）走大厅连接 ----------------
    if (m.t === 'action') {
      const rid = ws.lobbyRoomId;
      if (!rid) return;
      const msg = JSON.stringify({ t: 'action', id: ws.cid, kind: m.kind, data: m.data });
      for (const c of allClients) {
        if (c === ws || c.lobbyRoomId !== rid || c.readyState !== 1) continue;
        try { c.send(msg); } catch { /* 忽略 */ }
      }
      return;
    }
  });

  ws.on('close', () => {
    allClients.delete(ws);
    // 退出大厅房间
    if (ws.lobbyRoomId) {
      console.log(`[房间 ${ws.lobbyRoomId}] ${ws.cid} 连接断开`);
      const lr = lobbyRooms.get(ws.lobbyRoomId);
      if (lr) {
        lr.players = lr.players.filter((p) => p.id !== ws.cid);
        ensureHost(lr);
        // 通知房里其他人：这个远端要移除（模型不能留在场上）
        for (const c of allClients) {
          if (c === ws || c.lobbyRoomId !== ws.lobbyRoomId || c.readyState !== 1) continue;
          send(c, { t: 'peerLeave', id: ws.cid });
        }
        broadcastRoom(ws.lobbyRoomId);
        gcRoom(ws.lobbyRoomId);
        pushRooms();
      }
    }
    for (const c of lobbyClients) if (c.ws === ws) lobbyClients.delete(c);

    if (!ws.roomId) return;
    const room = rooms.get(ws.roomId);
    if (!room) return;
    room.players.delete(ws.cid);
    broadcast(room, { t: 'peerLeave', id: ws.cid });
    console.log(`[${ws.roomId}] ${ws.name}(${ws.cid}) 离开，剩 ${room.players.size} 人`);
    if (room.players.size === 0) rooms.delete(ws.roomId);
  });

  ws.on('error', (err) => {
    console.warn('[ws] 连接错误', err && err.message);
  });
}

// ===================== Deno 入口 =====================
// 把 Deno 的原生 WebSocket 适配成 Node `ws` 的用法（send / on / readyState），
// 让上面的业务逻辑一行都不用改。

function wrapSocket(socket) {
  const w = {
    readyState: 1,
    cid: null,
    roomId: null,
    lobbyRoomId: null,
    name: '',
    role: '',
    _onMessage: null,
    _onClose: null,
    _onError: null,

    send(data) {
      try {
        if (socket.readyState === 1) socket.send(data);
      } catch { /* 忽略 */ }
    },
    close() {
      try { socket.close(); } catch { /* 忽略 */ }
    },
    on(evt, fn) {
      if (evt === 'message') w._onMessage = fn;
      else if (evt === 'close') w._onClose = fn;
      else if (evt === 'error') w._onError = fn;
    }
  };

  socket.onmessage = (e) => { if (w._onMessage) w._onMessage(e.data); };
  socket.onclose = () => { w.readyState = 3; if (w._onClose) w._onClose(); };
  socket.onerror = () => { w.readyState = 3; if (w._onError) w._onError(new Error('socket error')); };

  return w;
}

Deno.serve((req) => {
  const upgrade = req.headers.get('upgrade') || '';
  if (upgrade.toLowerCase() !== 'websocket') {
    return new Response(
      JSON.stringify({ ok: true, service: 'melon-escape-online' }),
      { headers: { 'content-type': 'application/json' } }
    );
  }

  const { socket, response } = Deno.upgradeWebSocket(req);
  const ws = wrapSocket(socket);
  handleConnection(ws);
  return response;
});
