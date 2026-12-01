# 部署与提交流程

两个目标，各管一件事：

| 目标 | 作用 | 地址 |
|---|---|---|
| **Gitee 仓库** | 代码托管、交参赛材料 | https://gitee.com/anoia1/escape |
| **Netlify** | 线上可玩版本（别人点开就能玩）| https://melon-escape.netlify.app |

**两者独立**：只 push 不 deploy，线上还是旧版；只 deploy 不 push，Git 里没记录。要同步就得两个都做。

---

## 日常开发

### 提交代码到 Gitee

```bash
cd D:\gametest
git add -A
git commit -m "改了什么"
git push
```

几秒钟完成。建议每改完一个功能就提交一次，方便回退。

### 部署到 Netlify

```bash
cd D:\gametest
npm run build
npx netlify-cli deploy --prod --dir=dist
```

1~2 分钟。**只在想更新线上版本时做**，不必每次改代码都跑。

---

## 一键脚本

在项目根目录建 `release.sh`：

```bash
#!/bin/bash
set -e
git add -A
git commit -m "${1:-更新}"
git push
npm run build
npx netlify-cli deploy --prod --dir=dist
```

用法：

```bash
./release.sh "加了排行榜"
```

四步全做：提交 + 推送 + 构建 + 部署。

---

## 关键数字

| 项 | 值 | 说明 |
|---|---|---|
| 地图 `map.glb` | 78 MB | Draco 几何压缩 + WebP 贴图 |
| `dist/` 总体积 | 116 MB | 部署上传的就是它 |
| 首次加载 | 10~30 秒 | 取决于网速，页面有进度条 |
| Netlify 带宽 | 100 GB/月 | 约 1280 次完整加载 |
| Gitee 单文件上限 | 100 MB | 78MB 的地图刚好能过 |

---

## 踩过的坑（重要）

### 1. Gitee 免费版不支持 Git LFS

试过用 LFS 传 164MB 的原始地图，报错：

```
lfs batch error: LFS only supported repository in paid or trial enterprise
```

**结论**：免费个人仓库不能用 LFS。必须把文件压到 100MB 以内。

### 2. 地图压缩方案

原始 164MB → 78MB，两步：

```bash
npx @gltf-transform/cli draco map.glb _draco.glb     # 几何 69.6MB → 约 10MB
npx @gltf-transform/cli webp _draco.glb map.glb      # 贴图 93.5MB → 约 65MB
```

压缩后**必须**在 `map3d.js` 里挂 Draco 解码器：

```js
const draco = new DRACOLoader();
draco.setDecoderPath('/draco/');
loader.setDRACOLoader(draco);
```

解码器文件在 `public/draco/`，随项目分发。

### 3. `public/` 里的东西都会被复制进 dist

原始地图备份 `map.original.glb`（164MB）曾放在 `public/models/`，导致 dist 变成 280MB。

**现在它在 `_backup_map/`**（public 之外），不会被打包。

### 4. Vercel 在国内不可用

```
api.vercel.com  ❌ 超时
api.netlify.com ✅ 可达
api.github.com  ✅ 可达
```

Vercel 的部署 API 被墙，CLI 登录会报 `Couldn't reach api.vercel.com`。改用 Netlify。

### 5. Netlify 项目默认可能是「私人」

私人状态下所有访问返回 **401**，页面跳转到 `app.netlify.com/edge-access`。

**解决**：项目页点「公开」按钮。切换可逆，链接不变。

---

## 以后想上线到更快的平台

国内访问 Netlify 首屏有 1~3 秒延迟（CDN 在境外）。如果之后想加速：

| 方案 | 单文件限制 | 代价 |
|---|---|---|
| 腾讯云 COS / 阿里云 OSS | 无硬限 | 需实名 + 几毛钱/月 |
| 腾讯云 EdgeOne Pages | **25 MB** | 地图要压到 25MB，画质明显下降 |
| Cloudflare Pages | **25 MB** | 同上 |

78MB 的地图决定了只有云存储方案可行。

---

## 常见操作

**查看线上部署记录**

https://app.netlify.com/projects/melon-escape/deploys

**回滚到上一个版本**

在部署记录里点任意历史版本 → 「Publish deploy」。

**查看 Git 历史**

```bash
git log --oneline
git show <commit-id>
```
