# 蜜瓜大逃亡

第一人称 3D 追逐游戏。玩家趁上班溜出来摸鱼，在六分街收集蜜瓜，限时 300 秒，被「月城柳」抓到就回去上班。

Three.js + Vite，**自研着色器 + 手写后处理管线**，不依赖 three 内置的 PBR 材质。

---

## 运行方式

```bash
npm install
npm run dev
```

浏览器打开终端提示的地址（默认 `http://localhost:5173`）。

### 模型说明

所有模型都在 `public/models/` 下，克隆后直接 `npm run dev` 就能跑。

地图 `map.glb` 已从原始 164MB 压缩到 78MB：

- **几何**：Draco 压缩（69.6MB → 约 10MB）
- **贴图**：转 WebP（93.5MB → 约 65MB）

加载器已配置 `DRACOLoader`（解码器在 `public/draco/`），WebP 由 three 的 `EXT_texture_webp` 原生支持。

---

## 玩法

| 操作 | 按键 |
|---|---|
| 移动 | WASD |
| 跳跃 | 空格 |
| 视角 | 鼠标 |
| 射击蜜瓜 | 鼠标左键 |
| 技能 | E |

- 收集蜜瓜，撑满 300 秒
- 敌人撞碎障碍物会减速 10%，1.5 秒内线性恢复
- 天气系统：晴 / 雨 / 雪 / 霾 / 冰雹 + 昼夜

---

## 技术实现

### 自研材质系统（`src/materials/`）

不用 `MeshStandardMaterial`，自己写光照：

- **光照模型**：太阳硬光（smoothstep 硬边分界）+ 半球环境光 + 边缘轮廓光
- **法线贴图**：无切线 TBN（屏幕空间导数构造）
- **阴影**：接入 three 的 shadow map，8192 贴图覆盖整张地图
- **蒙皮**：`skinning_pars_vertex` + `skinbase` + `skinnormal` + `skinning_vertex`
- **天气联动**：太阳色/环境光随 `dirLight`、`ambientLight` 强度自动缩放

### 后处理（`src/postfx.js`）

自己写的三步管线，不依赖 `EffectComposer`：

```
场景 → HalfFloat RT
     → 亮度提取（1/4 分辨率）
     → 横/纵高斯模糊（ping-pong）
     → 合成（辉光 + 暖调 + 饱和 + 暗角）→ sRGB
```

- RT 用 `HalfFloatType` 保留 HDR 高光
- `samples: 4` 替代失效的 MSAA
- 辉光强度按天气和昼夜自动调整（霾天 ×0.4，夜晚 ×0.65）

### 天气系统（`src/weather-*.js`）

五档天气，各自独立模块：雨丝、积水、雾团、冰雹、落雷。

---

## 目录结构

```
src/
├── materials/            自研材质（着色器、转换器）
├── postfx.js             后处理管线
├── map3d.js              3D 地图加载与材质转换
├── world.js              场景、光照、阴影相机
├── player.js / enemy.js  角色与 AI
├── obstacles.js          障碍物（可被撞碎）
├── items.js              蜜瓜道具
├── weather-*.js          天气模块
└── ui.js                 HUD
```

---

## 资源声明

地图与角色模型提取自第三方游戏，**仅用于个人学习与技术演示，不作商业用途**，版权归原权利方所有。如需商用请联系版权方获取授权。
