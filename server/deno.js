// ===================== Deno Deploy 入口 =====================
//
// 把 Deno 的原生 WebSocket 适配成 Node `ws` 的用法（send / on / readyState），
// 然后复用 server/index.js 里的 handleConnection —— 业务逻辑一行都不用改。
//
// 部署：
//   deployctl deploy --project=melon-escape server/deno.js
//
// 或连 GitHub 仓库，入口文件填 server/deno.js。

import { handleConnection } from './logic.js';

/** 把 Deno 的 WebSocket 包装成 ws 风格的对象 */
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

  socket.onmessage = (e) => {
    if (w._onMessage) w._onMessage(e.data);
  };
  socket.onclose = () => {
    w.readyState = 3;
    if (w._onClose) w._onClose();
  };
  socket.onerror = () => {
    w.readyState = 3;
    if (w._onError) w._onError(new Error('socket error'));
  };

  return w;
}

Deno.serve((req) => {
  const upgrade = req.headers.get('upgrade') || '';
  if (upgrade.toLowerCase() !== 'websocket') {
    // 健康检查 / 浏览器直接访问时给个提示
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
