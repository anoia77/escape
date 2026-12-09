# Hugging Face Spaces · Docker 运行时
#
# 只跑联机服务，不装前端依赖（three / vite / playwright 全跳过）。
# HF 要求容器监听 app_port（见 README.md 的 app_port: 7860）。

FROM node:20-slim

WORKDIR /app

# 先装依赖（只有 ws），利用镜像层缓存
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 业务代码
COPY server ./server

ENV PORT=7860
EXPOSE 7860

CMD ["node", "server/index.js"]
