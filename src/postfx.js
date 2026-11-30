// ===================== 后处理：辉光 + 色彩分级 =====================
//
// 【为什么需要后处理】
//   辉光（Bloom）要读取**邻近像素**——一个像素会不会发光，取决于它周围亮不亮。
//   材质着色器只管"当前这个三角形上的这个点"，拿不到邻居，所以做不到。
//   这是物理限制，不是实现取巧：任何引擎的 Bloom 都在后处理阶段。
//
// 【三步管线】
//   ① 场景 → sceneRT（全分辨率，HalfFloat）
//   ② 亮度提取（降到 1/4）+ 横纵两次高斯 → bloomRT
//   ③ 合成：sceneRT + bloomRT，顺便做暖调/饱和/暗角，最后转 sRGB → 屏幕
//
// 【几个关键点】
//   · RT 必须是 HalfFloat：8-bit 会把 >1.0 的高光截断，Bloom 就没东西可提取了
//   · RT 开 samples:4 替代失效的 antialias（渲染到纹理后 MSAA 不再生效）
//   · 最后一步必须做 sRGB 转换，否则整个画面暗一档
//   · 中间两个 pass 只有 1/4 分辨率，成本很低

import * as THREE from 'three';
import { CONFIG } from './config.js';

// ---------------------------------------------------------------- 全屏 quad
const FS_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    // 直接输出裁剪空间坐标（PlaneGeometry(2,2) 的 position 正好是 [-1,1]）
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// 亮度提取：只保留超过阈值的高光
const FS_BRIGHT = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform float uThreshold;
  uniform float uKnee;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tDiffuse, vUv).rgb;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    // 软阈值：阈值附近平滑过渡，避免高光边缘出现硬边
    float k = smoothstep(uThreshold - uKnee, uThreshold + uKnee, l);
    gl_FragColor = vec4(c * k, 1.0);
  }
`;

// 9-tap 高斯模糊（横/纵由 uDirection 决定）
const FS_BLUR = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec2 uDirection;
  varying vec2 vUv;
  void main() {
    vec3 sum = texture2D(tDiffuse, vUv).rgb * 0.2270270270;
    sum += texture2D(tDiffuse, vUv + uDirection * 1.3846153846).rgb * 0.3162162162;
    sum += texture2D(tDiffuse, vUv - uDirection * 1.3846153846).rgb * 0.3162162162;
    sum += texture2D(tDiffuse, vUv + uDirection * 3.2307692308).rgb * 0.0702702703;
    sum += texture2D(tDiffuse, vUv - uDirection * 3.2307692308).rgb * 0.0702702703;
    gl_FragColor = vec4(sum, 1.0);
  }
`;

// 合成：叠辉光 + 暖调 + 饱和 + 暗角
const FS_COMPOSITE = /* glsl */ `
  uniform sampler2D tScene;
  uniform sampler2D tBloom;
  uniform float uBloomStrength;
  uniform float uSaturation;
  uniform vec3  uWarm;
  uniform float uVignette;
  varying vec2 vUv;

  void main() {
    vec3 base = texture2D(tScene, vUv).rgb;
    vec3 glow = texture2D(tBloom, vUv).rgb;

    // ① 叠加辉光
    base += glow * uBloomStrength;

    // ② 暖调偏移（"偷跑午后"的基调）
    base *= uWarm;

    // ③ 提饱和
    float l = dot(base, vec3(0.299, 0.587, 0.114));
    base = mix(vec3(l), base, uSaturation);

    // ④ 暗角（只是聚焦，不压抑）
    float v = smoothstep(1.0, 0.35, length(vUv - 0.5) * 1.42);
    base *= mix(1.0, v, uVignette);

    gl_FragColor = vec4(base, 1.0);
    #include <colorspace_fragment>   // 线性 → sRGB（漏了画面暗一档）
  }
`;

// ---------------------------------------------------------------- 状态

let rendererRef = null;
let sceneRT = null;                 // 全分辨率
let bloomA = null, bloomB = null;   // 1/4 分辨率，ping-pong
let quadScene = null, quadCam = null, quadMesh = null;

let matBright = null, matBlur = null, matComposite = null;

let sizeW = 1, sizeH = 1;
let bloomW = 1, bloomH = 1;

// 当前生效参数 与 目标参数（每帧插值，天气切换不会跳变）
const P = {
  bloomStrength: 0.18,
  saturation: 1.08,
  warm: new THREE.Vector3(1.04, 1.0, 0.96),
  vignette: 0.10
};
const T = {
  bloomStrength: 0.18,
  saturation: 1.08,
  warm: new THREE.Vector3(1.04, 1.0, 0.96),
  vignette: 0.10
};

// ---------------------------------------------------------------- 初始化

export function initPostFX(renderer) {
  rendererRef = renderer;

  const PF = CONFIG.postfx;
  if (!PF || PF.enabled === false) return;

  quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  matBright = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: null },
      uThreshold: { value: PF.bloom.threshold },
      uKnee: { value: PF.bloom.knee }
    },
    vertexShader: FS_VERT,
    fragmentShader: FS_BRIGHT,
    depthTest: false,
    depthWrite: false
  });

  matBlur = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: null },
      uDirection: { value: new THREE.Vector2(1, 0) }
    },
    vertexShader: FS_VERT,
    fragmentShader: FS_BLUR,
    depthTest: false,
    depthWrite: false
  });

  matComposite = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: null },
      tBloom: { value: null },
      uBloomStrength: { value: P.bloomStrength },
      uSaturation: { value: P.saturation },
      uWarm: { value: P.warm.clone() },
      uVignette: { value: P.vignette }
    },
    vertexShader: FS_VERT,
    fragmentShader: FS_COMPOSITE,
    depthTest: false,
    depthWrite: false
  });

  quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), matComposite);
  quadMesh.frustumCulled = false;
  quadScene = new THREE.Scene();
  quadScene.add(quadMesh);

  // 初始参数
  P.bloomStrength = T.bloomStrength = PF.bloom.strength;
  P.saturation = T.saturation = PF.grade.saturation;
  P.warm.set(...PF.grade.warm);
  T.warm.set(...PF.grade.warm);
  P.vignette = T.vignette = PF.grade.vignette;

  resizePostFX(window.innerWidth, window.innerHeight);
}

// ---------------------------------------------------------------- 尺寸

export function resizePostFX(w, h) {
  if (!rendererRef) return;
  sizeW = Math.max(1, Math.floor(w));
  sizeH = Math.max(1, Math.floor(h));

  const PF = CONFIG.postfx;
  const scale = (PF && PF.bloom && PF.bloom.scale) || 4;
  bloomW = Math.max(1, Math.floor(sizeW / scale));
  bloomH = Math.max(1, Math.floor(sizeH / scale));

  const dispose = (rt) => { if (rt) rt.dispose(); };

  // ⚠️ HalfFloat：保留 HDR 高光，否则 Bloom 提取不到东西
  // ⚠️ samples:4：渲染到纹理后 renderer 的 antialias 失效，用 MSAA 补回来
  const opts = {
    type: THREE.HalfFloatType,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: true,
    stencilBuffer: false
  };

  dispose(sceneRT);
  sceneRT = new THREE.WebGLRenderTarget(sizeW, sizeH, { ...opts, samples: 4 });

  dispose(bloomA);
  dispose(bloomB);
  const bloomOpts = { ...opts, depthBuffer: false, samples: 0 };
  bloomA = new THREE.WebGLRenderTarget(bloomW, bloomH, bloomOpts);
  bloomB = new THREE.WebGLRenderTarget(bloomW, bloomH, bloomOpts);
}

// ---------------------------------------------------------------- 每帧更新参数

/**
 * @param {number} dt
 * @param {string} weatherId  'clear' | 'rain' | 'snow' | 'haze' | 'hail'
 * @param {boolean} isNight
 */
export function updatePostFX(dt, weatherId, isNight) {
  const PF = CONFIG.postfx;
  if (!PF || PF.enabled === false || !matComposite) return;

  // 基础值 × 天气倍率 × 时段倍率
  const w = (PF.byWeather && PF.byWeather[weatherId]) || {};
  const t = (PF.byTime && PF.byTime[isNight ? 'night' : 'day']) || {};

  T.bloomStrength = PF.bloom.strength * (w.bloom ?? 1) * (t.bloom ?? 1);
  T.saturation = PF.grade.saturation * (w.saturation ?? 1) * (t.saturation ?? 1);
  T.vignette = PF.grade.vignette * (t.vignette ?? 1);

  // 暖调按倍率缩放"偏离 1.0 的量"，保持中性色不动
  const warmK = (w.warm ?? 1) * (t.warm ?? 1);
  T.warm.set(
    1 + (PF.grade.warm[0] - 1) * warmK,
    1 + (PF.grade.warm[1] - 1) * warmK,
    1 + (PF.grade.warm[2] - 1) * warmK
  );

  // 平滑过渡（天气切换是瞬时的，参数慢半拍跟上反而自然）
  const k = Math.min(1, dt * 4);
  P.bloomStrength += (T.bloomStrength - P.bloomStrength) * k;
  P.saturation += (T.saturation - P.saturation) * k;
  P.vignette += (T.vignette - P.vignette) * k;
  P.warm.lerp(T.warm, k);

  matComposite.uniforms.uBloomStrength.value = P.bloomStrength;
  matComposite.uniforms.uSaturation.value = P.saturation;
  matComposite.uniforms.uVignette.value = P.vignette;
  matComposite.uniforms.uWarm.value.copy(P.warm);
}

// ---------------------------------------------------------------- 渲染

/**
 * 渲染一帧。
 * @returns {boolean} 是否真的走了后处理（false 时调用方应回退到 renderer.render）
 */
export function renderPostFX(scene, camera) {
  if (!rendererRef || !sceneRT || !matComposite) return false;

  // ---- ① 场景 → sceneRT ----
  rendererRef.setRenderTarget(sceneRT);
  rendererRef.render(scene, camera);

  // ---- ② 亮度提取 → bloomA ----
  quadMesh.material = matBright;
  matBright.uniforms.tDiffuse.value = sceneRT.texture;
  rendererRef.setRenderTarget(bloomA);
  rendererRef.render(quadScene, quadCam);

  // ---- ③ 横向模糊 bloomA → bloomB ----
  quadMesh.material = matBlur;
  matBlur.uniforms.tDiffuse.value = bloomA.texture;
  matBlur.uniforms.uDirection.value.set(1 / bloomW, 0);
  rendererRef.setRenderTarget(bloomB);
  rendererRef.render(quadScene, quadCam);

  // ---- ④ 纵向模糊 bloomB → bloomA ----
  matBlur.uniforms.tDiffuse.value = bloomB.texture;
  matBlur.uniforms.uDirection.value.set(0, 1 / bloomH);
  rendererRef.setRenderTarget(bloomA);
  rendererRef.render(quadScene, quadCam);

  // ---- ⑤ 合成 → 屏幕 ----
  quadMesh.material = matComposite;
  matComposite.uniforms.tScene.value = sceneRT.texture;
  matComposite.uniforms.tBloom.value = bloomA.texture;
  rendererRef.setRenderTarget(null);
  rendererRef.render(quadScene, quadCam);

  return true;
}
