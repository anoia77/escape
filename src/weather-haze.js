// ===================== 天气「雾霾」=====================
// 两件事：
//   ① 能见度（距离雾）—— 白天 20 → 40 米、夜晚 10 → 25 米
//   ② 空气中的雾气 —— 漂流的雾团
//
// ⚠️ ①**不在这里做**，由 weather.js 在「叠具体天气」那一步调 applyHazeFog()。
//    原因是调用时机有讲究：scene.fog 会被"夜晚层"改（weather.js 的 applyNightScenery），
//    两层写的都是**绝对值**，后写的赢。雾霾必须**排在它之后**才能盖住它 ——
//    放前面就会被夜晚那层直接覆盖掉（夜晚自己写死 10 / 57，跟雾霾一点关系都没有）。
//    所以这个文件只**提供** applyHazeFog()，什么时候调由 weather.js 负责。
//
// 【这个文件里没有任何玩法判定】纯表现，和 weather-rain.js 一样的定位。
//
// ⚠️ 刻意**不 import world.js**（那边顶层就 new WebGLRenderer，一 import 就必须有显卡）
//    —— 保持这个文件能在没有浏览器的环境里被 import 出来做离线验证。

import * as THREE from 'three';
import { CONFIG } from './config.js';

const H = () => CONFIG.weather.haze;

// ---------- 空气中的雾团 ----------
let mistPoints = null;
let mistMat = null;
let mistPosAttr = null;
let mistData = null;          // Float32Array，每团 6 个值：x, y, z, 直径, 透明度, 浮动相位
const STRIDE = 6;

let mistCount = 0;
let elapsed = 0;
let ready = false;

// 想不想显示（setHazeVisible 写的） vs 能不能显示（摆好位置了没有）。
// ⚠️ 分开是因为：雾团的位置是"以镜头为中心环绕"算出来的，第一帧之前还停在原点附近。
//    好在开局那一瞬间漏一眼错位的雾，所以**先摆好位置再露脸**。
let wantVisible = false;
let placed = false;

/** 上次按哪种天气（白天/夜晚）上的雾 —— 调试快照要看它 */
let isNight = false;

/**
 * 线性雾的着色器实现。
 *
 * ⚠️ 为什么自己算雾、不用 three 的 `fog: true`：
 *   ShaderMaterial 不会自动带上雾的那套 chunk，要手工 #include 一堆东西，
 *   而且 chunk 的名字/内容在 three 各版本之间会动。这里只需要**线性雾**一行公式，
 *   自己写反而更短、更稳。
 *
 * ⚠️ 为什么颜色用 vec3 而不是 THREE.Color：
 *   three 默认开了色彩管理，THREE.Color 里存的是**线性**分量。直接当 sRGB 输出会偏暗。
 *   干脆在这里传 sRGB 分量、直接写进 gl_FragColor —— 和内置材质的输出口径一致。
 */
const MIST_VERT = `
attribute float aSize;
attribute float aAlpha;
varying float vAlpha;
varying float vDepth;
uniform float uViewportH;      // 画布高度（设备像素），gl_PointSize 的单位就是它
uniform float uMaxPointPx;     // 显卡允许的单点最大边长
void main() {
  vAlpha = aAlpha;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;

  // 把"世界尺寸（米）"换成"屏幕像素"：
  //   深度 z 处，屏幕竖直方向能看到的世界高度 = 2z / P[1][1]  （P[1][1] = 1/tan(fov/2)）
  //   于是 1 米 = uViewportH * P[1][1] / (2z) 像素
  // 不用 three 内部那个 scale 系数 —— 那是实现细节，版本之间会变。
  float px = aSize * uViewportH * projectionMatrix[1][1] / ( 2.0 * max( 0.2, vDepth ) );
  gl_PointSize = clamp( px, 1.0, uMaxPointPx );
}
`;

const MIST_FRAG = `
uniform vec3 uColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uOpacity;
varying float vAlpha;
varying float vDepth;
void main() {
  // 点精灵默认是方块。用 gl_PointCoord 到中心的距离切一个圆出来，
  // 再用 smoothstep 曲线把边缘化开 —— 得到一团中间浓、边上淡的雾。
  float r = length( gl_PointCoord - vec2( 0.5 ) ) * 2.0;
  if ( r >= 1.0 ) discard;
  float f = 1.0 - r;
  f = f * f * ( 3.0 - 2.0 * f );

  // 被雾吃掉：否则几十米外的雾团会挂在灰蒙蒙的背景上变成一个个亮斑
  float fogK = smoothstep( uFogNear, uFogFar, vDepth );

  // ⚠️ 关键：只把颜色混成雾色是不够的。
  //   这个材质是 AdditiveBlending（加色混合），哪怕颜色等于雾色，
  //   只要 alpha 还在，就会在雾上**再叠一层亮度** —— 远处建筑周围那圈发白的"轮廓"
  //   就是这么来的（雾团密集在楼边，叠加后形成一圈亮边）。
  //   所以远处不仅要混色，还要把 alpha 掉到 0。
  if ( fogK >= 0.995 ) discard;
  vec3 rgb = mix( uColor, uFogColor, fogK );
  gl_FragColor = vec4( rgb, f * vAlpha * uOpacity * ( 1.0 - fogK ) );
}
`;

/** 十六进制 → sRGB 分量（0~1）。**不做线性化** —— 见 MIST_VERT 上面的说明 */
function setSrgb(target, hex) {
  target.set(
    ((hex >> 16) & 0xff) / 255,
    ((hex >> 8) & 0xff) / 255,
    (hex & 0xff) / 255
  );
}

/** 建雾团（Points + 自定义着色器，一共 1 次 draw call） */
function buildMist(scene) {
  const h = H();
  mistCount = Math.max(1, h.mistCount | 0);

  mistData = new Float32Array(mistCount * STRIDE);
  const half = h.mistAreaXZ / 2;
  for (let i = 0; i < mistCount; i++) {
    const o = i * STRIDE;
    mistData[o + 0] = (Math.random() * 2 - 1) * half;                      // x
    mistData[o + 1] = h.mistMinY + Math.random() * (h.mistMaxY - h.mistMinY); // y
    mistData[o + 2] = (Math.random() * 2 - 1) * half;                      // z
    mistData[o + 3] = h.mistSizeMin + Math.random() * (h.mistSizeMax - h.mistSizeMin);
    mistData[o + 4] = h.mistAlphaMin + Math.random() * (h.mistAlphaMax - h.mistAlphaMin);
    mistData[o + 5] = Math.random() * Math.PI * 2;                         // 浮动相位
  }

  const geo = new THREE.BufferGeometry();

  const pos = new Float32Array(mistCount * 3);
  const posAttr = new THREE.BufferAttribute(pos, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  mistPosAttr = posAttr;

  const sizeArr = new Float32Array(mistCount);
  const alphaArr = new Float32Array(mistCount);
  for (let i = 0; i < mistCount; i++) {
    sizeArr[i] = mistData[i * STRIDE + 3];
    alphaArr[i] = mistData[i * STRIDE + 4];
  }
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizeArr, 1));
  geo.setAttribute('aAlpha', new THREE.BufferAttribute(alphaArr, 1));

  mistMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Vector3(1, 1, 1) },
      uFogColor: { value: new THREE.Vector3(1, 1, 1) },
      uFogNear: { value: 1 },
      uFogFar: { value: 100 },
      uOpacity: { value: h.mistOpacity ?? 1 },
      uViewportH: { value: 1080 },
      uMaxPointPx: { value: h.mistMaxPointPx ?? 260 }
    },
    vertexShader: MIST_VERT,
    fragmentShader: MIST_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending
    // 注意：**不设 fog: true** —— 雾在片元着色器里自己算完了
  });

  mistPoints = new THREE.Points(geo, mistMat);
  mistPoints.frustumCulled = false;     // 顶点每帧都在动，包围盒没意义
  mistPoints.renderOrder = 1;
  mistPoints.visible = false;           // 等 updateHaze 摆好位置再露脸
  scene.add(mistPoints);
}

/** 准备（开局前调一次，重复调无副作用） */
export function initHaze(scene) {
  if (ready) return;
  if (!H() || H().mistEnabled === false) {
    console.warn('⚠️ 雾霾：空气中的雾团已关闭（config.weather.haze.mistEnabled = false）');
    ready = true;
    return;
  }
  buildMist(scene);
  ready = true;
  console.log(
    `✅ 雾霾：雾团 ${mistCount} 个 / ${H().mistAreaXZ} 米盒子 / ` +
    `直径 ${H().mistSizeMin}~${H().mistSizeMax} 米 / 单团透明度 ${H().mistAlphaMin}~${H().mistAlphaMax}`
  );
}

/**
 * 把雾霾的**能见度**盖到场景上。
 *
 * ⚠️ 调用时机**必须**在 weather.js 的 applyNightScenery() **之后** ——
 *    这里写的是绝对值（20/40 或 10/25），不是比例。先铺夜晚那层再让雾霾覆盖，
 *    反过来会被夜晚按 0.6 再缩一次。
 *
 * ⚠️ 还原不用管：weather.js 换天气时 deactivate() → applyNightScenery(false)
 *    会把 scene.fog 和 scene.background 一起还原成首次进入天气前的样子。
 *    （captureDayScenery 抓的那一份，必然早于这里的任何修改。）
 *
 * @param scene 场景
 * @param night 本局是不是夜晚
 * @returns 实际用上的那一组参数（调试用）
 */
export function applyHazeFog(scene, night) {
  const h = H();
  if (!h) return null;
  const s = (night ? h.night : h.day) || h.day;
  if (!s) return null;

  isNight = !!night;

  // ① 距离雾
  if (scene.fog) {
    scene.fog.near = s.fogNear;
    scene.fog.far = s.fogFar;
    scene.fog.color.setHex(s.fogColor);
    // [调试] showFogDebug(scene.fog, night);  —— 雾霾参数角标已关，需要时取消注释
  } else {
    console.warn('[雾霾诊断] scene.fog 为空，雾霾无法生效');
  }

  // ② 天空。必须跟着雾色走 —— 否则远处被雾染成灰、天上还是蓝的，一眼穿帮
  const sky = s.skyColor == null ? s.fogColor : s.skyColor;
  scene.background = new THREE.Color(sky);

  // ③ 雾团自己的颜色 + 供着色器用的雾参数
  //    （雾和雾团都只有这一个函数在写，所以两边不会脱节，不需要每帧同步）
  if (mistMat) {
    setSrgb(mistMat.uniforms.uColor.value, s.mistColor == null ? 0xffffff : s.mistColor);
    setSrgb(mistMat.uniforms.uFogColor.value, s.fogColor);
    mistMat.uniforms.uFogNear.value = s.fogNear;
    mistMat.uniforms.uFogFar.value = s.fogFar;
    mistMat.uniforms.uOpacity.value = h.mistOpacity ?? 1;
  }

  console.log(`🌫️ 雾霾（${night ? '夜晚' : '白天'}）：起雾 ${s.fogNear} 米 → ${s.fogFar} 米全糊`);
  return { ...s, skyColor: sky, night };
}

/**
 * 每帧更新雾团。
 *
 * @param dt        帧间隔（秒）
 * @param camPos    镜头位置 —— 雾团盒子跟着它走
 * @param viewportH 画布高度（**设备像素**），用来把米换算成屏幕像素。
 *                  由 weather.js 从 renderer 拿进来传 —— 这个文件不想碰 renderer。
 */
export function updateHaze(dt, camPos, viewportH) {
  if (!ready || !mistPoints || !mistData) return;

  if (viewportH > 0) mistMat.uniforms.uViewportH.value = viewportH;

  const h = H();
  elapsed += dt;

  const span = h.mistAreaXZ;
  const half = span / 2;
  const wx = h.mistWindX || 0;
  const wz = h.mistWindZ || 0;
  const rise = h.mistRiseSpeed || 0;
  const bobAmp = h.mistBobAmp || 0;
  const bobW = (Math.PI * 2) / Math.max(0.001, h.mistBobSec || 6);
  const minY = h.mistMinY;
  const spanY = Math.max(0.001, h.mistMaxY - minY);

  const arr = mistPosAttr.array;

  for (let i = 0; i < mistCount; i++) {
    const o = i * STRIDE;

    // 漂移 + 上升（存的是世界坐标，所以风一吹是真的在动）
    let x = mistData[o + 0] + wx * dt;
    let y = mistData[o + 1] + rise * dt;
    let z = mistData[o + 2] + wz * dt;

    // ---- XZ 以镜头为中心环绕 ----
    // ⚠️ 用取模而不是"越界就挪一格"：挪一格的写法遇到瞬移（重开一局坐标跳很远）
    //    要好几帧才追得上，那几帧会看到雾全挤在一侧。取模一次到位。
    let rx = x - camPos.x;
    rx -= Math.floor((rx + half) / span) * span;      // 折进 [-half, half)
    x = camPos.x + rx;

    let rz = z - camPos.z;
    rz -= Math.floor((rz + half) / span) * span;
    z = camPos.z + rz;

    // ---- Y：慢慢升到顶就从底部绕回来 ----
    if (y > minY + spanY) y -= spanY;

    mistData[o + 0] = x;
    mistData[o + 1] = y;
    mistData[o + 2] = z;

    const v = i * 3;
    arr[v + 0] = x;
    arr[v + 1] = y + bobAmp * Math.sin(elapsed * bobW + mistData[o + 5]);
    arr[v + 2] = z;
  }
  mistPosAttr.needsUpdate = true;

  // 位置摆好了，这时露脸才不会看到错位的一帧
  placed = true;
  mistPoints.visible = wantVisible;
}

/** 隐藏 / 显示（换天气、回菜单、暂停时调） */
export function setHazeVisible(v) {
  wantVisible = !!v;
  // 打开时不立刻显示 —— 交给下一帧 updateHaze 摆好位置再露出
  if (!wantVisible && mistPoints) mistPoints.visible = false;
}

/** 调试快照 */
export function getHazeInfo() {
  const h = H() || {};
  const s = (isNight ? h.night : h.day) || h.day || {};
  return {
    ready,
    night: isNight,
    mistEnabled: !!(h.mistEnabled !== false && mistPoints),
    mistCount: mistPoints ? mistCount : 0,
    mistVisible: !!(mistPoints && mistPoints.visible),
    mistPlaced: placed,
    fogNear: s.fogNear ?? null,
    fogFar: s.fogFar ?? null,
    sky: s.skyColor == null ? s.fogColor : s.skyColor,
    viewportH: mistMat ? mistMat.uniforms.uViewportH.value : null
  };
}

/** [临时] 把雾的实际参数写到左下角，方便验证是否真的生效 */
function showFogDebug(fog, night) {
  const el = document.getElementById('fogDebug');
  if (!el) return;
  el.style.display = 'block';
  el.textContent =
    '雾霾参数（实时）\n' +
    'near = ' + fog.near + '\n' +
    'far  = ' + fog.far + '\n' +
    '色   = #' + fog.color.getHexString() + '\n' +
    '时段 = ' + (night ? '夜晚' : '白天');
  // 10 秒后自动收起，避免一直挡着
  clearTimeout(showFogDebug._t);
  showFogDebug._t = setTimeout(() => { el.style.display = 'none'; }, 10000);
}
