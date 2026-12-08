import { defineConfig } from 'vite';
import { startServer } from './server/index.js';

/**
 * 把联机 WebSocket 服务嵌进 vite 开发服务器。
 *
 * 好处：`npm run dev` 一条命令就同时有前端 + 联机服务，
 *      不再需要单独开一个终端跑 node server/index.js，
 *      也就不会出现"那个窗口关了 → 大厅连不上"。
 *
 * ⚠️ 只在 dev 生效（build 出来的静态包不带服务端）。
 */
function onlineServerPlugin() {
  return {
    name: 'online-ws-server',
    apply: 'serve',
    configureServer() {
      startServer(8081);
    }
  };
}

/**
 * 构建配置。
 *
 * 只有一个目的：把 three.js 拆成独立的 chunk。
 *
 * 原因：不拆的话整个应用（业务代码 + three）会被压进同一个文件 ——
 * 实测 654 kB / gzip 167 kB，其中业务代码只占 24 kB，剩下 630 kB 全是 three。
 * 后果是**每改一行游戏逻辑，用户都要重新下载整个 three**。
 *
 * 拆开之后（实测）：
 *   dist/assets/index-*.js   23.91 kB │ gzip   9.13 kB   ← 会随业务代码变动
 *   dist/assets/three-*.js  629.71 kB │ gzip 157.78 kB   ← 长期不变，走浏览器缓存
 * 也就是发版后老用户只需重下 ~9 kB，而不是 167 kB。
 */
export default defineConfig({
  plugins: [onlineServerPlugin()],
  build: {
    rolldownOptions: {
      output: {
        // 注：旧的 advancedChunks 写法已被 Vite 标记废弃，用 codeSplitting
        codeSplitting: {
          groups: [{ name: 'three', test: /node_modules[\\/]three[\\/]/ }]
        }
      }
    },
    // three 本体就是 630 kB，超过默认 500 kB 的告警线，那条警告属于噪音。
    // 调高到 700 kB：以后如果"业务代码"自己膨胀到 700 kB 以上，仍然会被警告到。
    chunkSizeWarningLimit: 700
  }
});
