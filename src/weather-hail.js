// ===================== 天气「冰雹」的视觉 + 命中判定 =====================
// 三样东西：
//   ① 天上持续下落的小冰块（Points，跟随镜头用"取模环绕"）
//   ② 落点预警黄圈（InstancedMesh —— 全部圈只占 1 次 draw call）
//   ③ 命中减速（只判定玩家；结果给 main.js 的 getCurrentSpeed() 读）
//
// 【为什么冰块存"世界坐标"而不是"相对镜头的偏移"】
//   落点要能被提前 0.5 秒标出来。如果冰块位置跟着镜头漂（像雨/雪那样），
//   预警圈就会永远贴在玩家脚边 —— 既不真实，也没法躲。
//   所以冰块的世界坐标**固定**，跟随镜头靠取模环绕（和雾团同一套写法）。
//
// 【预警圈的取舍】
//   1000 块冰全画圈的话，地面全是黄圈、玩家无处可躲。
//   所以只给"落点在玩家 warnRadius 内"的冰块画圈 ——
//   远处的冰块照常下落（视觉上的"大量"不减），只是不预警。
//   公平性由另一个事实兜底：**命中判定用的就是 hitRadius**，
//   离玩家很远的冰块本来就砸不到，不需要预警。
//
// ⚠️ 这个文件**不 import world.js / player.js**（顶层 new WebGLRenderer / 循环依赖），
//   需要的东西（玩家位置、画布高度、场景雾）全部由 weather.js 每帧喂进来。

import * as THREE from 'three';
// [新] 增益 4「环境免疫」：冰雹不减速
import { isEnvImmune } from './gain.js';
import { CONFIG } from './config.js';
import { heightAt } from './terrain.js';

const H = () => CONFIG.weather.hail;

// ---------- 冰块 ----------
let icePoints = null;
let iceMat = null;
let iceAttr = null;        // 位置缓冲（每块 3 个顶点值）
let iceSizeAttr = null;    // 逐点尺寸（aSize）
let iceData = null;        // 每块 5 个值：[x(世界), z(世界), groundY, y(离地高度), size]
let iceCount = 0;
let spawnedOnce = false;   // 第一次 update 时才知道相机在哪，那之前不摆

// ---------- 黄圈预警 ----------
let warnMesh = null;

// ---------- 命中减速 ----------
let slowTimer = 0;         // 剩余减速秒数；> 0 时 getHailSlowMul() 返回 slowMul

// ---------- 通用 ----------
let sceneRef = null;
let ready = false;
let wantVisible = false;   // setHailVisible 的意图；updateHail 摆好位置后才真正露出
let elapsed = 0;

const _m4 = new THREE.Matrix4();

/**
 * 把距离 d 取模收进 [-span/2, span/2) —— 和雾团同一套。
 * 用"先减后取模"而不是"越界了挪一格"：瞬移时一帧就能归位。
 */
function wrap(d, span) {
  const half = span * 0.5;
  return d - Math.floor((d + half) / span) * span;
}

/**
 * 把 0xRRGGBB 按 **sRGB 数值**（不是 linear）写进 vec3。
 *
 * ⚠️ 色彩管理说明（和雾团同一套口径）：
 *   three 里 THREE.Color 存的是 linear 分量，内置材质输出时会做 linear→sRGB 转换；
 *   而自定义 ShaderMaterial **不做**这个转换（除非自己 include chunk）。
 *   所以自定义 shader 要"看起来和内置材质一样"，就得全程用 sRGB 数值直出：
 *     · uniform 颜色：hex / 255 直接写（本函数）
 *     · 贴图：**不设 colorSpace**（默认就是不做转换；设了 SRGB 反而会被解码偏暗）
 *     · 片元最后：直接 gl_FragColor = ...
 */
function setSrgb(vec3, hex) {
  vec3.set(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
}

/** 生成一张"小冰块"贴图：不规则六边形 + 一条切面分割线（暗示两个面） */
function makeIceTexture() {
  const S = 24;
  const cv = document.createElement('canvas');
  cv.width = S;
  cv.height = S;
  const g = cv.getContext('2d');
  const cx = S / 2;
  const cy = S / 2;

  // 确定性伪随机（线性同余）—— 每次生成的形状一致，方便复现/调试
  let s = 20261011;
  const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };

  const n = 6;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const r = S * (0.36 + rnd() * 0.08);        // 半径抖一抖 → 不规则
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }

  const path = () => {
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
  };

  // 主体：冷白（略偏蓝）
  path();
  g.fillStyle = 'rgba(238,246,255,1)';
  g.fill();

  // 左上半个面稍微提亮（假高光）
  g.save();
  path();
  g.clip();
  g.fillStyle = 'rgba(255,255,255,1)';
  g.beginPath();
  g.moveTo(cx - S, cy - S);
  g.lineTo(cx + S * 0.2, cy - S);
  g.lineTo(cx - S, cy + S * 0.35);
  g.closePath();
  g.fill();
  g.restore();

  // 切面分割线（两个"面"的棱）
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  g.lineTo(pts[3][0], pts[3][1]);
  g.strokeStyle = 'rgba(176,208,238,0.9)';
  g.lineWidth = 1.3;
  g.stroke();

  // 外轮廓：淡蓝描边（冰块边棱的冷色）
  path();
  g.strokeStyle = 'rgba(158,198,236,1)';
  g.lineWidth = 1.7;
  g.stroke();

  const tex = new THREE.CanvasTexture(cv);
  // ⚠️ 刻意**不设** colorSpace —— 见 setSrgb 上面的色彩说明。
  //    设定成 SRGBColorSpace 的话，采样会被硬件解码成 linear，直出就偏暗。
  tex.needsUpdate = true;
  return tex;
}

/** 建冰块（Points + ShaderMaterial：逐点尺寸 + 贴图 + 手写线性雾） */
function buildIces(scene) {
  const c = H();
  iceCount = c.iceCount;

  iceData = new Float32Array(iceCount * 5);   // 先全 0，第一次 updateHail 按相机位置重排

  const geo = new THREE.BufferGeometry();
  const arr = new Float32Array(iceCount * 3);
  iceAttr = new THREE.BufferAttribute(arr, 3);
  iceAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', iceAttr);

  const sizes = new Float32Array(iceCount);
  iceSizeAttr = new THREE.BufferAttribute(sizes, 1);
  iceSizeAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aSize', iceSizeAttr);

  iceMat = new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: makeIceTexture() },
      uFogColor: { value: new THREE.Vector3(1, 1, 1) },
      uFogNear: { value: 45 },
      uFogFar: { value: 95 },
      uOpacity: { value: c.opacity },
      uViewportH: { value: 1080 },
      uMaxPointPx: { value: c.maxPointPx }
    },
    vertexShader: `
      attribute float aSize;
      varying float vDepth;
      uniform float uViewportH;
      uniform float uMaxPointPx;
      void main() {
        vec4 mv = modelViewMatrix * vec4( position, 1.0 );
        vDepth = -mv.z;
        gl_Position = projectionMatrix * mv;
        // 米 → 屏幕像素（和雾团同一套换算：不依赖 three 内部的 scale 系数）
        float px = aSize * uViewportH * projectionMatrix[1][1] / ( 2.0 * max( 0.2, vDepth ) );
        gl_PointSize = clamp( px, 1.0, uMaxPointPx );
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      uniform vec3 uFogColor;
      uniform float uFogNear;
      uniform float uFogFar;
      uniform float uOpacity;
      varying float vDepth;
      void main() {
        vec4 tex = texture2D( uMap, gl_PointCoord );
        if ( tex.a < 0.05 ) discard;
        vec3 rgb = mix( tex.rgb, uFogColor, smoothstep( uFogNear, uFogFar, vDepth ) );
        gl_FragColor = vec4( rgb, tex.a * uOpacity );
      }
    `,
    transparent: true,
    depthWrite: false,      // 半透明颗粒不写深度，避免互相遮挡出黑边
    depthTest: true
    // ⚠️ 不设 fog: true —— ShaderMaterial 不会自动加雾的 chunk，雾是上面手写的
  });

  icePoints = new THREE.Points(geo, iceMat);
  icePoints.frustumCulled = false;   // 顶点每帧都在变，包围盒会失效
  icePoints.renderOrder = 2;
  icePoints.visible = false;         // 位置没摆好前不露出
  scene.add(icePoints);
}

/** 建黄圈预警：InstancedMesh + 躺平的圆环，全部圈共用一次 draw call */
function buildWarnRings(scene) {
  const c = H();
  const inner = c.hitRadius * c.warnRingInnerRatio;
  const geo = new THREE.RingGeometry(inner, c.hitRadius, c.warnRingSegments);
  geo.rotateX(-Math.PI / 2);        // RingGeometry 默认在 XY 平面（朝 +Z）→ 转成躺平

  const mat = new THREE.MeshBasicMaterial({
    color: c.warnColor,
    transparent: true,
    opacity: c.warnOpacity,
    depthWrite: false,
    side: THREE.DoubleSide,         // 地形有起伏，从任何角度都要能看到
    fog: true                       // 远处的圈被雾吃掉，和场景保持一致
  });

  warnMesh = new THREE.InstancedMesh(geo, mat, c.warnMaxInstances);
  warnMesh.count = 0;               // ⚠️ 必须置 0：否则未使用的实例会在原点画出 128 个圈
  warnMesh.frustumCulled = false;
  warnMesh.renderOrder = 4;         // 压在地面/积水贴花之上
  warnMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  warnMesh.visible = false;
  scene.add(warnMesh);
}

/** 让第 i 块冰出现在 (cx, cz) 附近的天上（新落点、重算地面高度、随机尺寸） */
function spawnIce(i, cx, cz) {
  const c = H();
  const half = c.areaXZ / 2;
  const o = i * 5;
  iceData[o + 0] = cx + (Math.random() * 2 - 1) * half;
  iceData[o + 1] = cz + (Math.random() * 2 - 1) * half;
  iceData[o + 2] = heightAt(iceData[o + 0], iceData[o + 1]);   // 落点的地面高度（缓存）
  iceData[o + 3] = c.areaY;
  iceData[o + 4] = c.sizeMin + Math.random() * (c.sizeMax - c.sizeMin);
  iceSizeAttr.array[i] = iceData[o + 4];
}

export function initHail(scene) {
  if (ready) return;
  sceneRef = scene;
  // ⚠️ 和 initSnow 同一个考虑：**先建、成功之后才置 ready** ——
  //    中间抛异常也要能 hide（不然半成品藏不掉）。
  try {
    buildIces(scene);
    buildWarnRings(scene);
    ready = true;
    const c = H();
    console.log(`✅ 冰雹：冰块 ${iceCount} 块（落速 ${c.fallSpeed} m/s / 高 ${c.areaY} 米）`
      + ` / 预警圈上限 ${c.warnMaxInstances} 个（提前 ${c.warnLeadSec}s、半径 ${c.warnRadius} 米内才预警）`
      + ` / 命中 -${Math.round((1 - c.slowMul) * 100)}% 持续 ${c.slowSec}s`);
  } catch (err) {
    ready = true;
    console.error('❌ 冰雹初始化失败（部分表现可能不可用）：', err);
  }
}

/**
 * 每帧更新。
 * @param dt        本帧时长
 * @param camPos    镜头位置（环绕的圆心）
 * @param playerRef 玩家（{ position }）—— 只用来做命中判定；传 null 就不判定
 * @param viewportH 画布高度（**设备像素**）—— 米→像素换算用
 */
export function updateHail(dt, camPos, playerRef, viewportH) {
  if (!ready || !camPos) return;
  const c = H();
  elapsed += dt;

  // 减速计时（没有天气切换时会一直走；切换时 resetHail 清零）
  if (slowTimer > 0) slowTimer = Math.max(0, slowTimer - dt);

  // 第一帧：按相机位置把所有冰块铺开（y 也随机，避免"一整排同时落"）
  if (!spawnedOnce) {
    for (let i = 0; i < iceCount; i++) {
      spawnIce(i, camPos.x, camPos.z);
      iceData[i * 5 + 3] = Math.random() * c.areaY;
    }
    spawnedOnce = true;
  }

  // 雾 + 画布高度：每帧从场景现读 —— 昼夜/天气切换、窗口改大小都不用额外挂钩子
  if (iceMat) {
    if (sceneRef && sceneRef.fog) {
      iceMat.uniforms.uFogNear.value = sceneRef.fog.near;
      iceMat.uniforms.uFogFar.value = sceneRef.fog.far;
      setSrgb(iceMat.uniforms.uFogColor.value, sceneRef.fog.color.getHex());
    }
    if (viewportH) iceMat.uniforms.uViewportH.value = viewportH;
  }

  const posArr = iceAttr.array;
  const warnY = c.fallSpeed * c.warnLeadSec;      // 进入这个高度 = 还有 warnLeadSec 秒落地
  const hitR2 = c.hitRadius * c.hitRadius;
  const warnR2 = c.warnRadius * c.warnRadius;
  const px = playerRef ? playerRef.position.x : 0;
  const pz = playerRef ? playerRef.position.z : 0;

  let warnN = 0;
  let didSpawn = false;

  for (let i = 0; i < iceCount; i++) {
    const o = i * 5;
    let y = iceData[o + 3] - c.fallSpeed * dt;

    // 环绕后的世界坐标：渲染和预警判定**用同一个值**，保证圈画在哪就砸在哪
    const wx = camPos.x + wrap(iceData[o + 0] - camPos.x, c.areaXZ);
    const wz = camPos.z + wrap(iceData[o + 1] - camPos.z, c.areaXZ);

    if (y <= 0) {
      // ---- 落地：判定是否砸中玩家（只打玩家，不影响敌人 —— 硬约束）----
      if (playerRef) {
        const dx = wx - px;
        const dz = wz - pz;
        if (dx * dx + dz * dz <= hitR2) {
          slowTimer = c.slowSec;      // 刷新，不叠加
        }
      }
      spawnIce(i, camPos.x, camPos.z);   // 回收：换个新落点从头顶再来
      didSpawn = true;
      y = iceData[o + 3];
    } else {
      iceData[o + 3] = y;
    }

    // 渲染位置：地面的高度 + 离地高度
    const v = i * 3;
    posArr[v + 0] = wx;
    posArr[v + 1] = iceData[o + 2] + y;
    posArr[v + 2] = wz;

    // ---- 落点预警：还有 warnLeadSec 秒落地、且落点在玩家附近 → 记一个圈 ----
    if (y <= warnY && warnN < c.warnMaxInstances && playerRef) {
      const dx = wx - px;
      const dz = wz - pz;
      if (dx * dx + dz * dz <= warnR2) {
        // t：剩余时间比例 1 → 0；圈从 warnStartScale 倍收缩到实际大小
        const t = y / warnY;
        const s = c.hitRadius * (1 + (c.warnStartScale - 1) * t);
        _m4.makeScale(s, s, s);
        _m4.setPosition(wx, iceData[o + 2] + c.warnY, wz);
        warnMesh.setMatrixAt(warnN, _m4);
        warnN++;
      }
    }
  }

  iceAttr.needsUpdate = true;
  if (didSpawn) iceSizeAttr.needsUpdate = true;   // 尺寸只在重生时变

  // ---- 黄圈的实例数 + 可见性 ----
  // ⚠️ count = 0 时干脆不渲染（省一次 draw call，也顺便覆盖"没预警"的常态）
  warnMesh.count = warnN;
  warnMesh.visible = wantVisible && warnN > 0;
  if (warnN > 0) warnMesh.instanceMatrix.needsUpdate = true;

  // ---- 位置摆好了，按意图露出 ----
  if (wantVisible && !icePoints.visible) icePoints.visible = true;
  if (!wantVisible && icePoints.visible) icePoints.visible = false;
}

/** 激活/隐藏（幂等）。打开时**不立刻显示** —— 交给下一帧 updateHail 摆好位置再露出 */
export function setHailVisible(v) {
  wantVisible = !!v;
  if (!ready) return;
  if (!v) {
    if (icePoints) icePoints.visible = false;
    if (warnMesh) warnMesh.visible = false;
  }
  // 打开的情况什么也不做：等 updateHail 把位置摆好（学雾团，避免"闪现一帧错误位置"）
}

/** 清减速状态（换天气时用 —— 不然上一局被砸中的减速会串到下一局） */
export function resetHail() {
  slowTimer = 0;
}

/**
 * 当前的移动速度倍率。main.js 的 getCurrentSpeed() 每帧读它。
 * 没被砸中 = 1.0；被砸中后 slowSec 秒内 = slowMul（0.8）。
 */
export function getHailSlowMul() {
  if (isEnvImmune()) return 1;      // 环境免疫：冰雹砸中也不减速
  return slowTimer > 0 ? (H().slowMul ?? 0.8) : 1;
}

/** 调试快照 */
export function getHailInfo() {
  if (!ready) return { ready: false };
  return {
    ready: true,
    ices: iceCount,
    visible: !!(icePoints && icePoints.visible),
    spawned: spawnedOnce,
    warnActive: warnMesh ? warnMesh.count : 0,
    slowActive: slowTimer > 0,
    slowRemain: +slowTimer.toFixed(2),
    slowMul: +(slowTimer > 0 ? H().slowMul : 1).toFixed(2)
  };
}

/**
 * 调试 / 离线验证用：**隔离**出第 0 块冰 —— 让它出现在 (x, z) 正上方 yRel 高度
 * （默认 = 预警高度），其余所有冰块冻在极高处不参与。
 *
 * ⚠️ 为什么要把其余的"冻住"而不是"搬远一点"：
 *    冰块是取模环绕的 —— 搬到 1000 米外，下一帧 wrap() 就会把它拉回玩家附近。
 *    只有把 y 设为 1e6（下落到地面要 7 万秒）才能真正隔离出单独一块的行为，
 *    否则"命中减速"这类时序验证会被其他 999 块的随机命中干扰。
 * ⚠️ 破坏性：调用后场上的冰雹等于清空了。正常游戏不会调它。
 */
export function debugDropAt(x, z, yRel) {
  if (!ready || !iceData) return false;
  const c = H();
  for (let i = 1; i < iceCount; i++) iceData[i * 5 + 3] = 1e6;
  const o = 0;
  iceData[o + 0] = x;
  iceData[o + 1] = z;
  iceData[o + 2] = heightAt(x, z);
  iceData[o + 3] = yRel != null ? yRel : c.fallSpeed * c.warnLeadSec;
  return true;
}
