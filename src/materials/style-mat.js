// ===================== 自研材质（StyleMaterial）=====================
// 目的：摆脱 three 的 MeshStandardMaterial（PBR），换成一套**只为这个游戏服务**的光照模型。
//
// 【为什么不用 PBR】
//   PBR 追求物理正确（能量守恒 / 菲涅尔 / GGX 粗糙度 / IBL），代价是：
//     · fragment 开销大（98 万面 + 满屏像素时是瓶颈）
//     · 对比度是物理决定的，**调不动**（"阴影要多暗"不由你说了算）
//   我们要的是"偷跑午后"——硬光、暖阳、轮廓光、暗部偏冷。这些恰好是
//   PBR 表达不好、手写一句话就能做到的东西。
//
// 【这套光照模型（三+一项）】
//   ① 太阳直射：smoothstep 做硬边分界 → 光"硬"
//   ② 半球环境光：朝上取天空色、朝下取地面反弹色 → 有明暗层次但不脏
//   ③ 边缘光（Rim）：逆光时轮廓发亮 → 角色从背景里跳出来
//   ④ 线性雾：远处融进空气
//
// 【和 three 的关系】
//   three 只负责：把三角形交给 GPU、提供内置矩阵/attribute、最后的颜色空间转换。
//   光照、贴图、雾、alpha —— 全部由本文件的 GLSL 决定。
//
// ⚠️ 阶段 0 的适用范围：**不透明 / 无蒙皮 / 不接收阴影**的单贴图物体。
//    蒙皮见阶段 3，阴影见阶段 2。

import * as THREE from 'three';
import { CONFIG } from '../config.js';

// ---------------------------------------------------------------- 着色器

const VERT = /* glsl */ `
  #include <common>
  #include <skinning_pars_vertex>
  #include <shadowmap_pars_vertex>

  varying vec2 vUv;
  varying vec3 vNormalW;   // 世界空间法线
  varying vec3 vPosW;      // 世界空间位置

  void main() {
    vUv = uv;

    // ---- 法线（骨骼蒙皮在这里生效）----
    //   beginnormal_vertex → 取几何法线
    //   skinbase_vertex    → 取每根骨骼的矩阵
    //   skinnormal_vertex  → 用权重把法线也按骨骼变形
    //   三个 chunk 的顺序不能换：skinnormal 依赖 skinbase 里的 boneMatX/Y/Z/W。
    #include <beginnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>

    // ---- 顶点位置（骨骼蒙皮在这里生效）----
    #include <begin_vertex>
    #include <skinning_vertex>

    // ---- 转到世界空间 ----
    vec4 worldPos = modelMatrix * vec4( transformed, 1.0 );
    vPosW = worldPos.xyz;
    vNormalW = normalize( mat3( modelMatrix ) * objectNormal );

    gl_Position = projectionMatrix * viewMatrix * worldPos;

    // ---- 阴影坐标 ----
    // ⚠️ three 的 shadowmap_vertex 期望 transformedNormal 是**视图空间**的法线
    //    （它内部会用 transformNormalByInverseViewMatrix 转回世界空间算 bias）。
    //    之前这里传的是世界空间法线，等于转了两次，normalBias 方向是错的。
    vec3 transformedNormal = normalize( normalMatrix * objectNormal );
    vec4 worldPosition = worldPos;
    vec4 mvPosition = viewMatrix * worldPos;
    #include <shadowmap_vertex>
  }
`;

const FRAG = /* glsl */ `
  #include <common>
  #include <packing>
  #include <lights_pars_begin>
  // 阴影相关的三个 chunk 分工（three r186）：
  //   shadowmap_pars_fragment  → 声明 directionalShadowMap / DirectionalLightShadow / getShadow()
  //   shadowmask_pars_fragment → 提供 getShadowMask()（内部循环所有方向光）
  //   lights_pars_begin        → 光照结构体，上面两者引用它
  #include <shadowmap_pars_fragment>
  #include <shadowmask_pars_fragment>

  // ---- 贴图 ----
  uniform sampler2D uMap;
  uniform float uHasMap;      // 0 = 没有贴图，用 uColor 纯色
  uniform vec3  uColor;       // 无贴图时的固有色
  uniform float uAlbedoSat;   // 固有色饱和度（<1 = 向灰度靠，用来压平地块之间的色差）
  uniform vec3  uTintColor;   // 色相覆盖色（金色蜜瓜用）
  uniform float uTintAmount;  // 覆盖强度：0 = 不覆盖，1 = 完全替换色相、保留明暗
  uniform float uAlphaTest;   // >0 时做 alpha 裁剪（树叶、栅栏这类 MASK 材质）

  // ---- 法线贴图 ----
  uniform sampler2D uNormalMap;
  uniform float uHasNormalMap;
  uniform float uNormalScale;

  // ---- 自发光（招牌） ----
  uniform sampler2D uEmissiveMap;
  uniform float uHasEmissiveMap;
  uniform vec3  uEmissive;

  // ---- 光照 ----
  uniform vec3  uSunDir;      // 世界空间，从表面指向太阳（已归一化）
  uniform vec3  uSunColor;    // 太阳颜色 × 强度
  uniform vec3  uSkyColor;    // 半球光：朝上的环境色（天空）
  uniform vec3  uGroundColor; // 半球光：朝下的环境色（地面反弹）
  uniform float uSunHardness; // 明暗分界宽度，越小光越硬

  // ---- 边缘光 ----
  uniform vec3  uRimColor;
  uniform float uRim;

  // ---- 阴影距离淡出（见下方 shadowDistanceFade）----
  uniform float uShadowFadeNear;
  uniform float uShadowFadeFar;
  uniform float uShadowOn;      // 0 = 完全忽略阴影（诊断用）
  uniform float uShadowFadeOn;  // 0 = 不做距离淡出（诊断用）

  // ---- 雾 ----
  uniform vec3  uFogColor;
  uniform float uFogNear;
  uniform float uFogFar;

  // ---- 曝光 ----
  uniform float uExposure;

  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vPosW;

  // ---------------------------------------------------------------
  // 无切线的法线贴图扰动
  //   GLTF 的 normal 贴图只有 RGB、没有 tangent attribute，
  //   所以用**屏幕空间导数**现场构造 TBN —— 算法取自 three 自己的
  //   normal_fragment_maps chunk（同样的公式，只是搬过来）。
  //   ⚠️ 依赖 dFdx/dFdy，需要 WebGL2（three r186 默认就是 WebGL2）。
  // ---------------------------------------------------------------
  vec3 perturbNormal(vec3 N, vec2 uv) {
    vec3 dp1 = dFdx(vPosW);
    vec3 dp2 = dFdy(vPosW);
    vec2 du1 = dFdx(uv);
    vec2 du2 = dFdy(uv);

    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * du1.x + dp1perp * du2.x;
    vec3 B = dp2perp * du1.y + dp1perp * du2.y;

    float maxLen = max(dot(T, T), dot(B, B));
    if (maxLen < 1e-12) return N;          // 退化情况（面积极小）
    float invmax = inversesqrt(maxLen);

    mat3 TBN = mat3(T * invmax, B * invmax, N);
    vec3 n = texture2D(uNormalMap, uv).xyz * 2.0 - 1.0;
    n.xy *= uNormalScale;
    return normalize(TBN * n);
  }

  // ---------------------------------------------------------------
  // 阴影距离淡出
  //
  //   问题：three 的 shadow map 是**正交投影的一个方盒**，盒子的 4 个侧面
  //   是**竖直平面**（从地面一直到天空）。盒子外一律算"没有阴影"。
  //   → 玩家看向远处时，侧面会在画面里形成一条从地面竖到天空的分界线，
  //     **抬头低头都不会变**（竖直平面嘛），**左右转视角时它会横移**。
  //
  //   之前的做法是拿 shadow 坐标做渐变 —— 那只能柔化方盒的"正面/背面"，
  //   侧面照样是硬的。这里改成**按到玩家的水平距离**淡出：
  //     近处 shadowMask 原样保留，快到 shadowRange 时平滑退化成 1（无阴影）。
  //   于是真正起作用的是距离，方盒边界**永远落在 fade = 0 的区域里**，
  //   视觉上就没有那条线了。
  //
  //   ⚠️ 代价：远处（约 2/3 shadowRange 以外）的影子会逐渐变淡直至消失。
  //      这是用"远处少一点影子"换"没有硬边"，当前 30 米范围下看不出来。
  // ---------------------------------------------------------------
  float shadowDistanceFade() {
    if ( uShadowFadeOn < 0.5 ) return 1.0;   // 诊断用：关掉淡出
    float d = length( cameraPosition.xz - vPosW.xz );
    // 用**线性**而不是 smoothstep：
    //   smoothstep 两端平、中间陡，中间那一段斜率最大，在俯视视角下
    //   正好被压成一条看得出来的"带"。线性衰减的斜率处处相同，不会凸显某一段。
    float span = max( uShadowFadeFar - uShadowFadeNear, 1e-4 );
    return clamp( ( uShadowFadeFar - d ) / span, 0.0, 1.0 );
  }

  void main() {
    // ---------- 1. 表面固有色 ----------
    vec4 texel = texture2D(uMap, vUv);

    // alpha 裁剪：树叶、铁栅栏这类"镂空"贴图靠这个挖洞
    //   uAlphaTest = 0 时永远不成立，等于不做裁剪
    if (texel.a < uAlphaTest) discard;

    // uColor 是"乘法色"：有贴图时和贴图相乘（对应 GLTF 的 baseColorFactor），
    // 没贴图时就是固有色。写成乘法而不是 mix，否则贴图会把 baseColorFactor 吃掉。
    vec3 albedo = uColor * mix(vec3(1.0), texel.rgb, uHasMap);

    // 轻微统一色调
    //   这张地图的地面由 19 块不同材质拼成（马路/砖地/水泥/红瓦/杂地…），
    //   各自贴图的固有色差很大。PBR 时有一张统一的环境贴图把差异抹平了，
    //   纯漫反射之后就全部暴露出来 —— 表现为地面上一条"两种颜色交界"的直线。
    //   这里往灰度拉一点点，压平色差，同时保留明暗和纹理。
    //   1.0 = 完全不处理；0.85 = 轻微；0.7 = 明显变灰。
    float _lum = dot(albedo, vec3(0.299, 0.587, 0.114));
    albedo = mix(vec3(_lum), albedo, uAlbedoSat);

    // 色相覆盖（金色蜜瓜）
    //   只替换色相、保留原贴图的明暗结构 —— 贴图纹路还在，但整体变成金色。
    //   用 uColor 乘不出这个效果：绿色 × 金色 = 暗黄绿，越乘越脏。
    if (uTintAmount > 0.001) {
      // 0.45 是保底亮度：贴图暗部（网纹的阴影）也保持金色，
      //   否则只有亮部发金、暗部发黑，看起来像"脏黄"而不是"镀金"。
      //   参考对象是 melon-shot.js 里那个纯金球（无贴图，整体 0xffd76a）。
      vec3 tinted = uTintColor * clamp(0.45 + _lum * 1.0, 0.0, 1.5);
      albedo = mix(albedo, tinted, uTintAmount);
    }

    // ---------- 2. 几何量 ----------
    vec3 N = normalize(vNormalW);
    vec3 V = normalize(cameraPosition - vPosW);   // cameraPosition 由 three 自动提供

    // 法线贴图扰动：让砖缝、浮雕、招牌立体感保留下来
    if (uHasNormalMap > 0.5) {
      N = perturbNormal(N, vUv);
    }

    // ---------- 3. 太阳直射（硬光） ----------
    // smoothstep 的下界给一点点负数：让"刚好侧对光"的面不至于全黑，
    // 上界 uSunHardness 越小，明暗过渡越窄 → 光越硬。
    float ndl = dot(N, uSunDir);
    float sunMask = smoothstep(-0.05, uSunHardness, ndl);
    vec3 direct = uSunColor * sunMask;

    // ---------- 4. 半球环境光 ----------
    // N.y = +1（朝上）取天空色，-1（朝下）取地面色。
    // 这比"一个常数环境光"多一层上下差异，是画面不扁平的关键。
    float upness = N.y * 0.5 + 0.5;
    vec3 ambient = mix(uGroundColor, uSkyColor, upness);

    // ---------- 5. 阴影 ----------
    // getShadowMask() 来自 three 的 shadowmask_pars_fragment：
    //   内部按 NUM_DIR_LIGHT_SHADOWS 循环做 PCF，没有阴影时返回 1.0。
    //   ⚠️ 只乘在**直射光**上，环境光不乘 —— 否则影子里会全黑，反而假。
    //   外面再套一层 shadowEdgeFade：把 shadow map 方框的硬边界糊成渐变。
    float shadowMask = mix(1.0, getShadowMask(), uShadowOn * shadowDistanceFade());

    // ---------- 6. 合成 ----------
    vec3 color = albedo * (direct * shadowMask + ambient);

    // ---------- 7. 边缘光 ----------
    // 视线与法线越垂直（轮廓处），值越大。pow 3 次让亮边只集中在边缘。
    float rim = pow(1.0 - max(dot(N, V), 0.0), 3.0);

    // ⚠️⚠️ 只给**竖直表面**加边缘光，水平面上必须屏蔽 ⚠️⚠️
    //   踩过的坑：原来不分法线方向，地面上就会出现一条"近处暗、远处亮"的分界线。
    //   原因：站在平地上，脚下 dot(N,V)≈1 → rim=0；往远处看视线越来越平
    //        → dot(N,V)→0 → rim→1，边缘光在某个距离上突然拉满
    //        → 地面上浮出一条以玩家为圆心的亮暗过渡带。
    //   边缘光本来是给角色轮廓、建筑立面用的，平地不该有。
    //   abs(N.y)：墙面 ≈0（正常发光）、平地 ≈1（完全屏蔽）、坡道按比例衰减。
    float rimMask = 1.0 - smoothstep(0.30, 0.70, abs(N.y));
    color += uRimColor * rim * uRim * rimMask;

    // ---------- 8. 自发光（招牌、灯箱） ----------
    // 不参与光照，直接加在结果上 —— 所以它不受"光硬不硬"影响，夜里也是亮的。
    vec3 emissive = uEmissive;
    if (uHasEmissiveMap > 0.5) {
      emissive *= texture2D(uEmissiveMap, vUv).rgb;
    }
    color += emissive;

    // ---------- 9. 线性雾 ----------
    float dist = length(cameraPosition - vPosW);
    float fogFactor = smoothstep(uFogNear, uFogFar, dist);
    color = mix(color, uFogColor, fogFactor);
    // 硬钳制：超过 far 直接锁成雾色，杜绝 smoothstep 的浮点残留
    //   （远处明明该"全糊"，却还能看出一点点轮廓，就是这零点几的残差造成的）
    if (dist > uFogFar) color = uFogColor;

    // ---------- 10. 曝光 + 输出 ----------
    color *= uExposure;

    gl_FragColor = vec4(color, 1.0);

    // 线性 → sRGB。漏了这句整个画面会暗一档。
    // （three 的 ShaderMaterial 不会自动做这一步，必须显式 include）
    #include <colorspace_fragment>
  }
`;

// ---------------------------------------------------------------- 共享 uniform
//
// 所有 StyleMaterial **引用同一批对象**。
// 只要改 STYLE_UNIFORMS.uSunColor.value，全场下一帧一起变 —— 这就是
// "全局光照参数"的实现方式，不需要遍历 280 个材质。

// ---------------------------------------------------------------- 基准色
// 这几组是"满强度、白天"下的颜色。运行时会被天气系统按比例缩放：
//   · 太阳色 = 方向光的颜色 × (当前强度 / SUN_BASE)
//   · 天空/地面色按环境光强度等比缩放
// 这样夜晚、暴雨、霾天切换时，地图的明暗会自动跟着变，不用另写一套逻辑。
const SUN_GAIN = 1.15;
const SKY_GAIN = 0.55;
const GROUND_GAIN = 0.45;

const BASE_SUN = new THREE.Color(0xffe9c4);
const BASE_SKY = new THREE.Color(0x9cc4e0);
const BASE_GROUND = new THREE.Color(0x8a7f6a);

// 光照基准强度：第一次同步时记录。
//   为什么不从 world.js import SUN_BASE/AMBIENT_BASE —— 那会把整个 world.js
//   （含 WebGLRenderer 的创建）拖进来，离线测试环境跑不起来，也没必要。
//   第一次同步发生在 animate() 第一帧，那时天气还没应用，读到的就是基准值。
let _baseSun = 0;
let _baseAmb = 0;

export const STYLE_UNIFORMS = {
  // 太阳方向：世界空间，从表面指向太阳。
  //   默认值对应 world.js 的 SUN_XZ=(10,10) + 高度角 55°，
  //   运行时会由 syncStyleUniforms() 每帧刷新。
  uSunDir: { value: new THREE.Vector3(10, 14.14 * Math.tan(55 * Math.PI / 180), 10).normalize() },

  uSunColor: { value: BASE_SUN.clone().multiplyScalar(SUN_GAIN) },
  uSkyColor: { value: BASE_SKY.clone().multiplyScalar(SKY_GAIN) },
  uGroundColor: { value: BASE_GROUND.clone().multiplyScalar(GROUND_GAIN) },

  uSunHardness: { value: 0.20 },     // 明暗分界宽度（越小光越硬）
  uRimColor: { value: new THREE.Color(0xffd9a0) },
  uRim: { value: 0.28 },

  uFogColor: { value: new THREE.Color(0x87ceeb) },
  uFogNear: { value: 55 },
  uFogFar: { value: 150 },

  // 阴影距离淡出：这两个值由 syncStyleUniforms 按 CONFIG.scene.shadowRange 推导，
  // 保证淡出**一定发生在 shadow map 方盒边界之前**（否则侧面硬边又会露出来）。
  uShadowFadeNear: { value: 20 },
  uShadowFadeFar: { value: 29 },
  uShadowOn: { value: 1 },
  uShadowFadeOn: { value: 1 },

  uAlbedoSat: { value: 0.85 },   // 固有色饱和度（压平地块色差）
  uExposure: { value: 1.0 }
};

// 1×1 白色贴图：没有贴图时占位，让 shader 不用写两个分支
let _whiteTex = null;
function whiteTexture() {
  if (_whiteTex) return _whiteTex;
  const data = new Uint8Array([255, 255, 255, 255]);
  _whiteTex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  _whiteTex.needsUpdate = true;
  return _whiteTex;
}

/**
 * 创建一个自研材质。
 * @param {object} opts
 * @param {THREE.Texture|null} opts.map            固有色贴图
 * @param {number} opts.color                      无贴图时的颜色（或用贴着色的乘法色）
 * @param {number} opts.alphaTest                  >0 时做 alpha 裁剪
 * @param {boolean} opts.transparent               是否走透明混合
 * @param {number} opts.side                       THREE.FrontSide / DoubleSide / BackSide
 * @param {THREE.Texture|null} opts.normalMap      法线贴图
 * @param {number} opts.normalScale                法线强度
 * @param {THREE.Texture|null} opts.emissiveMap    自发光贴图
 * @param {number} opts.emissive                   自发光颜色（0xRRGGBB）
 */
export function createStyleMaterial(opts = {}) {
  const {
    map = null,
    color = 0xffffff,
    alphaTest = 0,
    transparent = false,
    depthWrite = true,
    side = THREE.FrontSide,
    normalMap = null,
    normalScale = 1,
    emissiveMap = null,
    emissive = 0x000000
  } = opts;

  // ⚠️ 必须先并进 three 的 UniformsLib.lights
  //
  //   material.lights = true 之后，three 在 WebGLRenderer.getProgram() 里会执行：
  //     uniforms.ambientLightColor.value = lights.state.ambient;
  //     uniforms.directionalShadowMap.value = lights.state.directionalShadow;
  //     ...（十几个键）
  //   uniforms 就是这里传进去的对象。键不全 → uniforms.xxx 是 undefined
  //   → 直接抛 "Cannot set properties of undefined (setting 'value')"，
  //   **整个渲染循环第一帧就挂掉，表现为启动失败**。
  //
  //   UniformsLib.lights 就是那套模板（ambientLightColor / lightProbe /
  //   directionalLights / directionalShadowMap / ... 全部键都在）。
  //
  // ⚠️ UniformsUtils.merge 是**深克隆**，会把 STYLE_UNIFORMS 也克隆一份 ——
  //   那样"改一次全场生效"就失效了。所以 merge 之后要把共享引用覆盖回去。
  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.lights,
    {
      uMap: { value: null },
      uHasMap: { value: 0 },
      uColor: { value: new THREE.Color(0xffffff) },
      uAlphaTest: { value: 0 },
      // 色相覆盖：逐材质独立，不能放进 STYLE_UNIFORMS
      //   （放进去的话 Object.assign 会让所有材质共享同一个值，
      //    金色蜜瓜会把全场景都染金）
      uTintColor: { value: new THREE.Color(0xffffff) },
      uTintAmount: { value: 0.0 },
      uNormalMap: { value: null },
      uHasNormalMap: { value: 0 },
      uNormalScale: { value: 1 },
      uEmissiveMap: { value: null },
      uHasEmissiveMap: { value: 0 },
      uEmissive: { value: new THREE.Color(0x000000) }
    }
  ]);

  // 共享引用覆盖回来（uSunDir / uFogNear / ... 全场共用同一批对象）
  Object.assign(uniforms, STYLE_UNIFORMS);

  // 本材质特有的值（这些必须每个材质独立，不能共享）
  uniforms.uMap.value = map || whiteTexture();
  uniforms.uHasMap.value = map ? 1 : 0;
  uniforms.uColor.value = new THREE.Color(color);
  uniforms.uAlphaTest.value = alphaTest;
  uniforms.uNormalMap.value = normalMap || whiteTexture();
  uniforms.uHasNormalMap.value = normalMap ? 1 : 0;
  uniforms.uNormalScale.value = normalScale;
  uniforms.uEmissiveMap.value = emissiveMap || whiteTexture();
  uniforms.uHasEmissiveMap.value = emissiveMap ? 1 : 0;
  uniforms.uEmissive.value = new THREE.Color(emissive);

  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent,
    depthWrite,
    side
  });

  // 兼容 three 的通用接口：有些代码会读 material.map / material.color / material.side
  mat.map = map;
  mat.color = mat.uniforms.uColor.value;
  mat.normalMap = normalMap;
  mat.emissiveMap = emissiveMap;

  // ⚠️⚠️ 这一行是关键，不能删 ⚠️⚠️
  //   ShaderMaterial 的 lights 默认是 false，此时 three 的 materialNeedsLights()
  //   会返回 false，**不会上传任何光照/阴影 uniform**：
  //     directionalShadowMap / directionalLightShadows / directionalShadowMatrix ...
  //   shader 里 #include 了这些 chunk、声明了这些 sampler，却拿不到绑定的纹理，
  //   结果是物体整个不渲染（几何和投影还在，因为 depth 材质是独立的）。
  //   置 true 后 three 才会在 setProgram 时把这些 uniform 灌进来。
  mat.lights = true;

  // 给调试用：标明这是自研材质，方便在遍历里快速跳过/统计
  mat.isStyleMaterial = true;

  return mat;
}

// ---------------------------------------------------------------- 每帧同步
//
// 太阳方向会随天气变化（world.js 的 sunAltitudeDeg），雾会随天气整体替换，
// 所以这两组参数必须每帧从场景里读回来。

const _sunDirTmp = new THREE.Vector3();
let _syncWarned = false;
let _syncErrLogged = false;

/**
 * 每帧调用一次。从真实的光源/雾状态同步到共享 uniform。
 * @param {THREE.Scene} scene
 * @param {THREE.DirectionalLight} dirLight
 */
export function syncStyleUniforms(scene, dirLight, ambientLight) {
  const U = STYLE_UNIFORMS;

  // [诊断] 万一 STYLE_UNIFORMS 因为模块加载顺序/缓存问题没初始化，
  //   这里给出明确提示，而不是抛 "Cannot set properties of undefined"。
  if (!U || !U.uFogNear) {
    if (!_syncWarned) {
      _syncWarned = true;
      console.error(
        '[自研材质] STYLE_UNIFORMS 不完整，实际 keys =',
        U ? Object.keys(U).join(', ') : String(U)
      );
    }
    return;
  }

  try {
    // 第一次同步时记录基准强度（此时天气尚未应用，读到的就是"白天满强度"）
    if (_baseSun === 0 && dirLight && dirLight.intensity > 0) {
      _baseSun = dirLight.intensity;
    }
    if (_baseAmb === 0 && ambientLight && ambientLight.intensity > 0) {
      _baseAmb = ambientLight.intensity;
    }

    if (dirLight && dirLight.target) {
      // 方向 = 灯位置 − 目标位置。两者都跟随玩家平移，所以差值恒为
      // (SUN_XZ.x, 高度, SUN_XZ.z)，但高度会随太阳角变 → 每帧算。
      _sunDirTmp
        .subVectors(dirLight.position, dirLight.target.position)
        .normalize();
      U.uSunDir.value.copy(_sunDirTmp);

      // 太阳颜色/强度直接跟随 three 的方向光 —— 天气系统改什么我就跟什么
      //   夜晚：dirLight.intensity × 0.35 ⇒ 地图一起变暗
      //   未来若给月光换色，这里也自动生效
      // ⚠️ 用 BASE_SUN 打底再乘光源颜色，不能直接 copy(dirLight.color)：
      //   光源是纯白，直接 copy 会把"暖米色"这个风格基调抹掉，画面变成惨白。
      U.uSunColor.value
        .copy(BASE_SUN)
        .multiply(dirLight.color)
        .multiplyScalar((dirLight.intensity / (_baseSun || 1)) * SUN_GAIN);
    }

    // 半球光没有对应的真实光源，按环境光强度等比缩放
    //   雨天会把 ambientLight 调高（"湿反光"），地图的环境层跟着提亮
    const ambK = ambientLight ? ambientLight.intensity / (_baseAmb || 1) : 1;
    U.uSkyColor.value.copy(BASE_SKY).multiplyScalar(SKY_GAIN * ambK);
    U.uGroundColor.value.copy(BASE_GROUND).multiplyScalar(GROUND_GAIN * ambK);

  if (scene && scene.fog) {
    U.uFogColor.value.copy(scene.fog.color);
    U.uFogNear.value = scene.fog.near;
    U.uFogFar.value = scene.fog.far;
  }

  // 阴影淡出范围跟着 shadowRange 走。
  //   从**脚边**（0.12×range）就开始线性衰减，一直到 0.98×range 归零。
  //   为什么这么宽：范围窄的话（比如 0.62~0.94），那 14 米在俯视角下
  //   只占屏幕不到 10 个像素，看起来就是一条硬线；铺满整个可视距离之后
  //   才是一条真正连续的过渡。
  //   ⚠️ 代价：20 米外的影子会淡到一半左右。想要更实的影子就把
  //      shadowRange 调大（淡出范围会跟着一起变宽）。
  const range = CONFIG.scene.shadowRange || 30;
  U.uShadowFadeNear.value = range * 0.12;
  U.uShadowFadeFar.value = range * 0.98;

  // 诊断开关：config.scene.debugNoShadow = true 时整层阴影摘掉
  U.uShadowOn.value = CONFIG.scene.debugNoShadow ? 0 : 1;
  U.uShadowFadeOn.value = CONFIG.scene.debugShadowFade === false ? 0 : 1;
} catch (e) {
    // 不抛出去，避免整局因为一个参数同步失败而打不开；
    // 只打印一次完整堆栈，方便定位到底是哪个字段出的问题。
    if (!_syncErrLogged) {
      _syncErrLogged = true;
      console.error('[自研材质] syncStyleUniforms 出错：\n' + (e && e.stack ? e.stack : e));
    }
  }
}
