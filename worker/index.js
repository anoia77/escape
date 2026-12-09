// ===================== Cloudflare Worker 入口 =====================
//
// 只做三件事：
//   ① 普通 HTTP 请求 → 返回健康检查 JSON
//   ② WebSocket 升级请求 → 转给单例 Durable Object（RoomHub）
//   ③ 所有房间逻辑都在 RoomHub 里（见 room-hub.js）
//
// 为什么所有连接进同一个 DO：
//   · 房间数据放在 DO 内存里，单实例 = 单线程 = 强一致，不会出现"两个实例互相看不到"
//   · DO 用 Hibernation API，空闲时不计 active duration，只按消息数计费
//   · 有 WebSocket 连接时实例不会被回收，内存里的房间状态是可靠的
//   · 2~5 人的场景完全够用；将来要扩展再拆成「一房间一 DO」

export { RoomHub } from './room-hub.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();

    if (upgrade !== 'websocket') {
      // 浏览器直接打开 / 健康检查
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'melon-escape-online',
          hint: 'WebSocket 入口就是这个地址，用 wss:// 连接'
        }),
        { headers: { 'content-type': 'application/json; charset=utf-8' } }
      );
    }

    const id = env.ROOM_HUB.idFromName('main');
    return env.ROOM_HUB.get(id).fetch(request);
  }
};
