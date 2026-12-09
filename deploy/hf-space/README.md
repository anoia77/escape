---
title: Melon Escape Online
emoji: 🍈
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# 蜜瓜大逃亡 · 联机服务

《蜜瓜大逃亡》的 WebSocket 联机后端，跑在 Hugging Face Spaces 的 Docker 里。

- 大厅：房间列表 / 创建 / 加入 / 座位 / 准备 / 开局
- 游戏内：位置同步、动作转发、投降、结算
- 协议与本地 Node 版完全一致，前端只需把 `VITE_WS_URL` 指到这里

健康检查：浏览器直接打开本 Space 的地址，返回 `{"ok":true,...}` 即正常。
