#!/bin/bash
# 一键：提交 → 推送 → 构建 → 部署
# 用法: ./release.sh "改了什么"
set -e
cd "$(dirname "$0")"

MSG="${1:-更新}"

echo "=== 1/4 提交 ==="
git add -A
git commit -m "$MSG" || echo "（没有改动，跳过提交）"

echo "=== 2/4 推送 Gitee ==="
git push

echo "=== 3/4 构建 ==="
npm run build

echo "=== 4/4 部署 Netlify ==="
npx netlify-cli deploy --prod --dir=dist
