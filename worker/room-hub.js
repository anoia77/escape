// ===================== RoomHub：房间中枢（Durable Object） =====================
//
// 这是把 server/logic.js 搬到 Cloudflare 的边缘版本。协议完全一致，
// 客户端（src/net.js）不需要任何改动，只要把连接地址指到这里。
//
// 设计要点（为什么这么写）：
//   ① 所有连接进同一个 DO —— 房间数据在内存里，天然强一致，不会出现
//      "两个实例各自维护一半房间、玩家互相看不到"
//   ② 用 Hibernation API（state.acceptWebSocket）—— 空闲时不烧 active duration，
//      但连接仍然挂着；有消息时 Cloudflare 会把实例唤醒并调用下面的回调
//   ③ 有 WebSocket 连接时实例不会被回收 ⇒ 内存里的房间状态是可靠的；
//      没人连接时实例被回收、房间消失，正好符合"空房间自动回收"
//   ④ 连接级状态（cid / 所在房间）用 serializeAttachment 落地，
//      实例重建后能惰性恢复
//
// 与 Node 版唯一的差别：
//   · 没有全局 allClients，改用 this.state.getWebSockets()
//   · 没有 setInterval 统计日志（Workers 里不常驻）
//   · 断线走 webSocketClose 回调，而不是 ws.on('close')

const SEAT_CAP = { escape: 4, hunter: 1, ready: 5 };
const MAX_ROOM_PLAYERS = 5;

// 与 index.html 的 #mapPick 一一对应
const WEATHER_MAPS = [
  'clear|day', 'rain|day', 'snow|day', 'haze|day', 'hail|day',
  'clear|night', 'rain|night', 'snow|night', 'haze|night', 'hail|night'
];

function newCid() {
  return crypto.randomUUID().slice(0, 8);
}

export class RoomHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;

    /** roomId -> 大厅房间 { id, createdAt, hostId, map, mode, players: [...], started } */
    this.rooms = new Map();
    /** roomId -> { players: Map<cid, { name, role }> }（游戏内位置广播用） */
    this.gameRooms = new Map();
    this.roomSeq = 1000;

    /** WebSocket -> 连接元数据（内存缓存；重建后从 attachment 惰性恢复） */
    this.conns = new Map();
  }

  // ---------------------------------------------------------------- 连接元数据
  meta(ws) {
    let m = this.conns.get(ws);
    if (m) return m;
    let a = null;
    try { a = ws.deserializeAttachment(); } catch { a = null; }
    a = a || {};
    m = {
      cid: a.cid || newCid(),
      lobbyRoomId: a.lobbyRoomId || null,
      roomId: a.roomId || null,
      name: a.name || '玩家',
      role: a.role || 'escape'
    };
    this.conns.set(ws, m);
    this.saveMeta(ws, m);
    return m;
  }

  saveMeta(ws, m) {
    try {
      ws.serializeAttachment({
        cid: m.cid,
        lobbyRoomId: m.lobbyRoomId,
        roomId: m.roomId,
        name: m.name,
        role: m.role
      });
    } catch { /* 忽略：连接刚关闭时可能失败 */ }
  }

  // ---------------------------------------------------------------- 发送工具
  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* 忽略 */ }
  }

  allSockets() {
    try { return this.state.getWebSockets() || []; } catch { return []; }
  }

  // ---------------------------------------------------------------- 房间序列化
  serializeRoom(r, viewerCid) {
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
        isSelf: !p.isBot && p.id === viewerCid,
        isBot: !!p.isBot,
        inGame: !!p.inGame,
        skill: p.skill || null,
        ready: !!p.ready,
        isHost: r.hostId === p.id
      }))
    };
  }

  ensureHost(room) {
    if (!room) return;
    const host = room.players.find((p) => p.id === room.hostId && !p.isBot);
    if (host) return;
    const next = room.players.find((p) => !p.isBot);
    room.hostId = next ? next.id : null;
  }

  broadcastRoom(rid) {
    const r = this.rooms.get(rid);
    if (!r) return;
    for (const ws of this.allSockets()) {
      const m = this.meta(ws);
      if (m.lobbyRoomId !== rid) continue;
      this.send(ws, { t: 'room', room: this.serializeRoom(r, m.cid) });
    }
  }

  roomSummaries() {
    return [...this.rooms.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({
        id: r.id,
        createdAt: r.createdAt,
        players: r.players.length,
        map: r.map,
        mode: r.mode,
        hostName: (r.players.find((p) => p.id === r.hostId) || {}).name || '玩家'
      }));
  }

  pushRooms() {
    const payload = JSON.stringify({ t: 'rooms', rooms: this.roomSummaries() });
    for (const ws of this.allSockets()) this.sendRaw(ws, payload);
  }

  sendRaw(ws, str) {
    try { ws.send(str); } catch { /* 忽略 */ }
  }

  gcRoom(rid) {
    const r = this.rooms.get(rid);
    if (!r) return;
    if (r.players.every((p) => p.isBot)) this.rooms.delete(rid);
  }

  genRoomId() {
    this.roomSeq += 1;
    return String(this.roomSeq);
  }

  // ---------------------------------------------------------------- 开局判定
  maybeStart(room) {
    if (room.started) return;
    const fighters = room.players.filter((p) => p.seat === 'escape' || p.seat === 'hunter');
    if (!fighters.length) return;
    if (!fighters.every((p) => p.ready)) return;

    room.started = true;
    for (const p of room.players) {
      p.inGame = (p.seat === 'hunter' || p.seat === 'escape');
    }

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

    for (const ws of this.allSockets()) {
      const m = this.meta(ws);
      if (m.lobbyRoomId !== room.id) continue;
      const me = room.players.find((p) => p.id === m.cid);
      const spectator = !me || (me.seat !== 'hunter' && me.seat !== 'escape');
      this.send(ws, { ...base, spectator });
    }
  }

  // ---------------------------------------------------------------- DO 入口
  async fetch(request) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // Hibernation：连接交给平台托管，空闲时本实例可以被回收
    this.state.acceptWebSocket(server);

    const m = this.meta(server);
    this.saveMeta(server, m);

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------- 消息
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    const meta = this.meta(ws);
    const cid = meta.cid;

    // ================= 大厅 =================
    if (m.t === 'lobby' || m.t === 'listRooms') {
      this.send(ws, { t: 'rooms', rooms: this.roomSummaries() });
      return;
    }

    if (m.t === 'createRoom') {
      const rid = this.genRoomId();
      const room = {
        id: rid,
        createdAt: Date.now(),
        hostId: cid,
        map: m.map || 'random',
        mode: m.mode || '1v1',
        started: false,
        players: [{
          id: cid,
          name: String(m.name || '玩家1').slice(0, 6),
          seat: 'ready',
          isBot: false
        }]
      };
      this.rooms.set(rid, room);
      meta.lobbyRoomId = rid;
      this.saveMeta(ws, meta);
      this.broadcastRoom(rid);
      this.pushRooms();
      return;
    }

    if (m.t === 'joinRoom') {
      const room = this.rooms.get(String(m.roomId));
      if (!room) { this.send(ws, { t: 'error', msg: '房间不存在' }); return; }
      const already = room.players.find((p) => p.id === cid);
      if (!already) {
        if (room.players.length >= MAX_ROOM_PLAYERS) {
          this.send(ws, { t: 'error', msg: '房间已满' });
          return;
        }
        room.players.push({
          id: cid,
          name: String(m.name || `玩家${room.players.length + 1}`).slice(0, 6),
          seat: 'ready',
          isBot: false
        });
      }
      meta.lobbyRoomId = room.id;
      this.saveMeta(ws, meta);
      this.broadcastRoom(room.id);
      this.pushRooms();
      return;
    }

    if (m.t === 'setSeat') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === cid);
      if (!me) return;
      const seat = ['escape', 'hunter', 'ready'].includes(m.seat) ? m.seat : 'ready';
      if (seat !== 'ready') {
        const used = room.players.filter((p) => p.seat === seat && p.id !== cid).length;
        if (used >= SEAT_CAP[seat]) {
          this.send(ws, { t: 'error', msg: '该位置已满' });
          return;
        }
      }
      me.seat = seat;
      this.broadcastRoom(room.id);
      this.pushRooms();
      return;
    }

    if (m.t === 'addBots') {
      // 只支持真人 1v1
      this.send(ws, { t: 'error', msg: '当前模式不支持添加 AI' });
      return;
    }

    if (m.t === 'rename') {
      const room = this.rooms.get(meta.lobbyRoomId);
      const me = room && room.players.find((p) => p.id === cid);
      if (me) {
        const clean = Array.from(String(m.name || '').trim()).slice(0, 6).join('');
        if (clean) me.name = clean;
        meta.name = me.name;
        this.saveMeta(ws, meta);
        this.broadcastRoom(room.id);
        this.pushRooms();
      }
      return;
    }

    if (m.t === 'backToRoom') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === cid);
      if (me) me.inGame = false;
      if (room.players.every((p) => !p.inGame)) {
        room.started = false;
        room.surrenderBy = null;
        // 只给观战者发"本局结束"
        for (const s of this.allSockets()) {
          const sm = this.meta(s);
          if (sm.lobbyRoomId !== room.id) continue;
          const sp = room.players.find((p) => p.id === sm.cid);
          if (!sp || (sp.seat !== 'hunter' && sp.seat !== 'escape')) {
            this.send(s, { t: 'matchEnded' });
          }
        }
      }
      this.broadcastRoom(room.id);
      this.pushRooms();
      return;
    }

    if (m.t === 'surrender') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.lobbyRoomId !== room.id) continue;
        this.send(s, { t: 'surrender', id: cid });
      }
      room.surrenderBy = cid;
      this.broadcastRoom(room.id);
      return;
    }

    if (m.t === 'roomSettings') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      if (room.hostId !== cid) {
        this.send(ws, { t: 'error', msg: '只有房主可以修改设置' });
        return;
      }
      if (typeof m.map === 'string') room.map = m.map;
      if (m.mode === '1v1' || m.mode === '1vN') room.mode = m.mode;
      this.broadcastRoom(room.id);
      this.pushRooms();
      return;
    }

    if (m.t === 'requestSwap') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === cid);
      const target = room.players.find((p) => p.id === String(m.targetId));
      if (!me || !target || target.isBot) {
        this.send(ws, { t: 'error', msg: '无法向该玩家申请换位' });
        return;
      }
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid !== target.id) continue;
        this.send(s, {
          t: 'swapRequest',
          fromId: me.id,
          fromName: me.name,
          fromSeat: me.seat,
          toSeat: target.seat
        });
      }
      return;
    }

    if (m.t === 'resolveSwap') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      const from = room.players.find((p) => p.id === String(m.fromId));
      const me = room.players.find((p) => p.id === cid);
      if (!from || !me) return;

      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid !== from.id) continue;
        this.send(s, { t: 'swapResult', accepted: !!m.accept, byName: me.name });
      }

      if (m.accept) {
        const t = from.seat;
        from.seat = me.seat;
        me.seat = t;
        this.broadcastRoom(room.id);
        this.pushRooms();
      }
      return;
    }

    if (m.t === 'beginReady') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      if (room.players.some((p) => p.inGame)) {
        this.send(ws, { t: 'error', msg: '有玩家还在上一局游戏里，等所有人回到房间' });
        return;
      }
      if (room.hostId !== cid) {
        this.send(ws, { t: 'error', msg: '只有房主可以开始游戏' });
        return;
      }
      room.started = false;
      for (const p of room.players) if (!p.isBot) p.ready = false;

      // 预备区的人请出房间
      const bench = room.players.filter(
        (p) => !p.isBot && p.seat !== 'hunter' && p.seat !== 'escape'
      );
      for (const bp of bench) {
        room.players = room.players.filter((p) => p.id !== bp.id);
        for (const s of this.allSockets()) {
          const sm = this.meta(s);
          if (sm.cid !== bp.id) continue;
          this.send(s, { t: 'kicked', msg: '游戏已开始，你不在本局阵容中' });
          sm.lobbyRoomId = null;
          this.saveMeta(s, sm);
        }
      }
      if (bench.length) this.ensureHost(room);

      this.broadcastRoom(room.id);
      this.pushRooms();
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.lobbyRoomId !== room.id) continue;
        this.send(s, { t: 'enterReady', room: this.serializeRoom(room, sm.cid) });
      }
      return;
    }

    if (m.t === 'setReady') {
      const room = this.rooms.get(meta.lobbyRoomId);
      if (!room) return;
      const me = room.players.find((p) => p.id === cid);
      if (!me) return;
      if (m.skill) me.skill = String(m.skill).slice(0, 16);
      me.ready = true;
      this.broadcastRoom(room.id);
      this.pushRooms();
      this.maybeStart(room);
      return;
    }

    if (m.t === 'leaveLobbyRoom') {
      const rid = meta.lobbyRoomId;
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.lobbyRoomId !== rid) continue;
        this.send(s, { t: 'peerLeave', id: cid });
      }
      meta.lobbyRoomId = null;
      this.saveMeta(ws, meta);
      const room = this.rooms.get(rid);
      if (room) {
        room.players = room.players.filter((p) => p.id !== cid);
        this.ensureHost(room);
        this.broadcastRoom(rid);
        this.gcRoom(rid);
        this.pushRooms();
      }
      return;
    }

    // ================= 游戏内 =================
    if (m.t === 'join') {
      const rid = String(m.roomId || 'default').slice(0, 12);
      meta.roomId = rid;
      meta.name = String(m.name || '玩家').slice(0, 8);
      meta.role = m.role === 'hunter' ? 'hunter' : 'escape';
      this.saveMeta(ws, meta);

      let gr = this.gameRooms.get(rid);
      if (!gr) {
        gr = { players: new Map() };
        this.gameRooms.set(rid, gr);
      }

      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.roomId !== rid) continue;
        this.send(s, { t: 'peerJoin', id: cid, name: meta.name, role: meta.role });
      }

      gr.players.set(cid, { name: meta.name, role: meta.role });

      this.send(ws, {
        t: 'joined',
        id: cid,
        roomId: rid,
        peers: [...gr.players.entries()].map(([id, p]) => ({ id, name: p.name, role: p.role }))
      });
      return;
    }

    if (m.t === 'pos') {
      const rid = meta.lobbyRoomId;
      if (!rid) return;
      const lroom = this.rooms.get(rid);
      if (!lroom) return;
      const me = lroom.players.find((p) => p.id === cid);
      const seat = me ? me.seat : 'escape';

      const payload = JSON.stringify({
        t: 'pos',
        id: cid,
        seat,
        x: +m.x || 0,
        y: +m.y || 0,
        z: +m.z || 0,
        yaw: +m.yaw || 0,
        pitch: +m.pitch || 0,
        spd: +m.spd || 0,
        act: typeof m.act === 'string' ? m.act : ''
      });
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.lobbyRoomId !== rid) continue;
        this.sendRaw(s, payload);
      }
      return;
    }

    if (m.t === 'action') {
      const rid = meta.lobbyRoomId;
      if (!rid) return;
      const payload = JSON.stringify({ t: 'action', id: cid, kind: m.kind, data: m.data });
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.lobbyRoomId !== rid) continue;
        this.sendRaw(s, payload);
      }
      return;
    }

    // 远端心跳 / 未知消息：忽略
  }

  // ---------------------------------------------------------------- 断线
  async webSocketClose(ws) {
    const m = this.meta(ws);
    const cid = m.cid;

    this.conns.delete(ws);

    if (m.lobbyRoomId) {
      const rid = m.lobbyRoomId;
      for (const s of this.allSockets()) {
        const sm = this.meta(s);
        if (sm.cid === cid || sm.lobbyRoomId !== rid) continue;
        this.send(s, { t: 'peerLeave', id: cid });
      }
      const room = this.rooms.get(rid);
      if (room) {
        room.players = room.players.filter((p) => p.id !== cid);
        this.ensureHost(room);
        this.broadcastRoom(rid);
        this.gcRoom(rid);
        this.pushRooms();
      }
    }

    if (m.roomId) {
      const gr = this.gameRooms.get(m.roomId);
      if (gr) {
        gr.players.delete(cid);
        for (const s of this.allSockets()) {
          const sm = this.meta(s);
          if (sm.cid === cid || sm.roomId !== m.roomId) continue;
          this.send(s, { t: 'peerLeave', id: cid });
        }
        if (gr.players.size === 0) this.gameRooms.delete(m.roomId);
      }
    }
  }

  async webSocketError(ws, err) {
    try { ws.close(); } catch { /* 忽略 */ }
  }
}
