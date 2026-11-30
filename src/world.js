// ===================== 场景 / 渲染器 / 灯光 / 地面 / 地图边界 =====================

import * as THREE from 'three';
import { CONFIG, MAP_LIMIT } from './config.js';
import { initTerrain } from './terrain.js';

export const scene = new THREE.Scene();

// 环境光 / 方向光的**配比**决定影子的深浅：
//   影子自身对比度 = 方向光 / (环境光 + 方向光)
//   —— 环境光越弱，影子里的"底色"越暗、影子就越明显。
// ⚠️ 但 `light.shadow.intensity` 最大只有 1.0（晴天已经用满），所以"让影子整体更深"
//    **只能靠调这个配比**，不能再靠放大 depth。
// [调] 0.6/0.8 → 0.45/0.90 → **0.30/0.95**（用户要求"白天夜晚建筑的光影都加深"）。
//   对比度 0.571 → 0.667 → **0.760**（累计 +33%），而总光量 1.40 → 1.35 → **1.25**
//   ⇒ 亮面反而比最初更不过曝（最大亮度 1.25 < 1.40），只有明暗反差变大。
//   ⚠️ 再加就得靠 shadowMapSize 提清晰度，别把环境光压到 0.25 以下 —— 背光面会黑成一片、丢细节。
//  用完还原的基准（天气系统读的就是这两个常量），改这里会自动传播。
export const AMBIENT_BASE = 0.30;
export const ambientLight = new THREE.AmbientLight(0xffffff, AMBIENT_BASE);

// [改] 渲染器选项挪到 config，不用为了调抗锯齿改代码。
//   默认 antialias: true —— 和以前完全一样，画面不会有任何变化。
//   powerPreference 让双显卡笔记本明确用独显（以前没设，可能被分到核显上跑 98 万面）。
const RC = CONFIG.scene.renderer || {};
export const renderer = new THREE.WebGLRenderer({
  antialias: RC.antialias !== false,
  powerPreference: RC.powerPreference || 'high-performance'
});

// [改] 导出 dirLight + 基础强度 —— 天气系统（夜晚）需要压暗它，用完还原。
export const SUN_BASE = 0.95;                // 太阳的基础强度（0.8 → 0.90 → 0.95，和 AMBIENT_BASE 配套：压低环境光、抬高方向光 ⇒ 明暗反差更大）
export const dirLight = new THREE.DirectionalLight(0xffffff, SUN_BASE);
// 光源的**水平**偏移（XZ）固定，只改高度 ⇒ 影子方向不变、**长度**随高度角变。
// 原值 (10, 20, 10)：水平距离 √(10²+10²) ≈ 14.14、高度 20 ⇒ 高度角 ≈ 54.7°（= 原有观感，别改）。
const SUN_XZ = { x: 10, z: 10 };
const SUN_HORIZONTAL = Math.hypot(SUN_XZ.x, SUN_XZ.z);   // ≈ 14.14
let sunAltitudeDeg = 55;                                  // 当前高度角（度），天气系统会改它

/**
 * [新] 设置光源高度角（度）。**越小影子越长**。
 *   天气系统用它做"白天正午的短影 / 夜晚月光的长影"。
 *   ⚠️ 夹在 8~85 度：低于 8° 影子会长到 20 米阴影范围之外（反而被裁掉、看起来像没影子），
 *      高于 85° 接近顶光，影子缩成一个点。
 */
export function setSunAltitude(deg) {
  sunAltitudeDeg = THREE.MathUtils.clamp(deg, 8, 85);
}
const resizeHandlers = [];

export function initWorld() {
  scene.background = new THREE.Color(CONFIG.scene.bgColor);

  // [修] 原来没设 pixelRatio，默认是 1，在高分屏上整个画面是糊的。
  //      上限取 2，避免 3x 屏白白烧性能。
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  // [新] 必须指定 PCFSoft —— three 默认是 PCFShadowMap，**那种模式下 `shadow.radius` 不生效**，
  //   而"影子随天气变糊"（雨天/霾天的漫射感）正是靠 radius 做的，不设这个参数就白调了。
  //   ⚠️ 副作用：影子整体会比以前略软一点。radius=1 时依然算锐利，不影响"晴天清晰短影"。
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  document.body.appendChild(renderer.domElement);

  // [改] 环境光提到模块级并导出 —— 天气系统（暴雨的"地面湿反光"）需要动态调它的强度，
  //      用完再还原。基础强度 0.6 是原来的值，没变。
  scene.add(ambientLight);

  // [改] 原来这里是 `dirLight.position.copy(SUN_OFFSET)`。
  //   SUN_OFFSET 已拆成"水平固定 + 高度按角度算"，不再有这个常量 ——
  //   ⚠️ 这里曾经漏改，直接导致启动报 `SUN_OFFSET is not defined`（`node --check` 查不出未定义变量）。
  //   现在给一个初始位置即可：主循环每帧都会调 updateSun() 重新算，这里只是避免第一帧停在原点。
  const initAlt = THREE.MathUtils.degToRad(sunAltitudeDeg);
  dirLight.position.set(SUN_XZ.x, SUN_HORIZONTAL * Math.tan(initAlt), SUN_XZ.z);
  dirLight.castShadow = true;
  dirLight.shadow.mapSize.set(CONFIG.scene.shadowMapSize, CONFIG.scene.shadowMapSize);

  // [修] 阴影相机原来用默认的 ±5 米 —— 只有玩家身边 5 米内有影子，跑远影子就消失。
  //      改成跟随玩家、半径 shadowRange 的区域：范围小、同样分辨率下更清晰。
  const r = CONFIG.scene.shadowRange;
  const shadowCam = dirLight.shadow.camera;
  shadowCam.left = -r;
  shadowCam.right = r;
  shadowCam.top = r;
  shadowCam.bottom = -r;
  shadowCam.near = 1;
  shadowCam.far = 120;
  shadowCam.updateProjectionMatrix();
  dirLight.shadow.bias = -0.0005;
  dirLight.shadow.normalBias = 0.02;

  scene.add(dirLight);
  scene.add(dirLight.target);   // target 必须在场景里，它的矩阵才会被每帧更新

  // [新] 地面雾：地图 160 米 + 有起伏之后，远处的地图边缘会很突兀，雾能把它糊掉。
  //   颜色跟天空一致，所以远景是"淡出到天空"，而不是看到一条硬边。
  //   ⚠️ 3D 地图模式下这套会被 map3d.js 覆盖成另一套更紧的（见那里的说明）——
  //      改雾时要两处一起看。
  scene.fog = new THREE.Fog(CONFIG.scene.bgColor, CONFIG.scene.fogNear, CONFIG.scene.fogFar);

  // 地面改由 terrain.js 负责（程序化起伏高度图）。
  // 原先这里是一块 PlaneGeometry 平面；换成地形后玩家/敌人/障碍物都会跟着贴合地形。
  initTerrain(scene);

  window.addEventListener('resize', handleResize);
}

/**
 * 让阴影区域跟着玩家走。
 * [注意] 只跟 XZ，不跟 Y —— 跳跃时如果连 Y 一起跟，阴影贴图会上下抖。
 *
 * [改] 高度改成按 `sunAltitudeDeg` 算：水平距离固定 14.14，高度 = 14.14 × tan(高度角)。
 *      原来的写法是高度写死 20（= 54.7°），现在既能保持原观感、又能让天气系统调出长影。
 */
export function updateSun(targetPosition) {
  const h = SUN_HORIZONTAL * Math.tan(THREE.MathUtils.degToRad(sunAltitudeDeg));

  // [新] shadowFollowPlayer = false 时，阴影相机钉在原点，
  //   配合够大的 shadowRange 一次覆盖整张地图。
  //   好处：玩家走到哪都有影子，阴影贴图也不会随走动重新采样（边缘不闪）。
  //   非地图模式（程序化地形）同样适用 —— 那块地形也是以原点为中心的。
  const follow = CONFIG.scene.shadowFollowPlayer !== false;
  const ax = follow ? targetPosition.x : 0;
  const az = follow ? targetPosition.z : 0;

  dirLight.position.set(ax + SUN_XZ.x, h, az + SUN_XZ.z);
  dirLight.target.position.set(ax, 0, az);
}

/**
 * [新] 把位置限制在地图内。
 * 原来地面只有 80×80 没有任何边界，玩家和敌人都能直接走出地图掉进虚空。
 */
export function clampToMap(position) {
  position.x = THREE.MathUtils.clamp(position.x, -MAP_LIMIT, MAP_LIMIT);
  position.z = THREE.MathUtils.clamp(position.z, -MAP_LIMIT, MAP_LIMIT);
  return position;
}

/** 注册窗口尺寸变化回调（相机宽高比等由调用方处理） */
export function onResize(handler) {
  resizeHandlers.push(handler);
}

/**
 * 窗口尺寸变化。
 * [改] 加了 rAF 节流：拖窗口时 resize 是高频触发的，
 *   每次都 setPixelRatio + setSize 会**重建 drawing buffer**，纯属浪费。
 *   合并到一帧最多处理一次 —— 行为完全等价，只是不再重复做同一件事。
 */
let resizePending = false;
function handleResize() {
  if (resizePending) return;
  resizePending = true;
  requestAnimationFrame(() => {
    resizePending = false;
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h);
    resizeHandlers.forEach((fn) => fn(w, h));
  });
}
