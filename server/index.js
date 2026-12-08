// ===================== Node 入口（本地开发 / VPS / Render） =====================
//
// 只负责建 WebSocket 服务，业务逻辑全在 logic.js ——
// 这样 Deno 入口可以复用同一份逻辑，不用改代码。

import { WebSocketServer } from 'ws';
import { handleConnection } from './logic.js';

const DEFAULT_PORT = Number(process.env.PORT || 8081);

/**
 * 启动联机服务。
 * @param {number} port
 * @returns {WebSocketServer}
 */
export function startServer(port = DEFAULT_PORT) {
  const wss = new WebSocketServer({ port });
  wss.on('connection', handleConnection);
  console.log(`[联机服务] 已启动  ws://localhost:${port}`);
  return wss;
}

// 直接用 node 跑才自动启动；被 vite 插件 import 时由插件决定端口
import { fileURLToPath } from 'url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startServer();
}
