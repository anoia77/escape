// ===================== 天气系统：状态与切换 =====================
// 职责：开局随机抽一种天气、把对应的表现开起来、每帧喂给表现层。
//
// 【定位】天气 = 关卡修饰符。一局 300 秒只出一种，整局不变。
//         玩家这辈子的体验是"重开 6 次看到 6 种不同的题"。
//         不做局中变化 —— 那会让玩家来不及建立应对策略。
//
// 【硬约束】天气绝不影响敌人 AI。敌人走碰撞 + 寻路，不依赖视觉；
//         一旦天气能减速或致盲敌人，难度就从"可设计的"变成"看天吃饭"。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { ambientLight, AMBIENT_BASE, dirLight, SUN_BASE, scene, renderer, setSunAltitude } from './world.js';
import { initRain, updateRain, setRainVisible, getRainInfo } from './weather-rain.js';
import { initSnow, updateSnow, clearSnow, setSnowVisible, getSnowInfo } from './weather-snow.js';
import {
  initHaze, applyHazeFog, updateHaze, setHazeVisible, getHazeInfo
} from './weather-haze.js';
// [新] 增益 4「环境免疫」：雾霾时视野恢复成正常
import { isEnvImmune } from './gain.js';
import {
  initHail, updateHail, setHailVisible, resetHail, getHailInfo
} from './weather-hail.js';

/** 天气中文名（HUD 显示用） */
const NAMES = {
  clear: '晴天',
  rain: '暴雨',
  snow: '暴雪',
  haze: '雾霾',
  sandstorm: '沙尘暴',
  hail: '冰雹'
};

/**
 * 已经做完的天气。
 * ⚠️ 抽签只在这几个里抽 —— 否则抽到没实现的，玩家会看到"什么都没发生"。
 *    以后做完一个就往这里加一个。
 *    （沙尘暴已按需求**取消制作**，pool 里的条目也删了。）
 */
const IMPLEMENTED = ['clear', 'rain', 'snow', 'haze', 'hail'];

let sceneRef = null;
let current = { id: 'clear', night: false };
let rainActive = false;
let snowActive = false;
let hazeActive = false;
let hailActive = false;
let applied = false;

export function initWeather(scene) {
  sceneRef = scene;
  console.log('✅ 天气系统就绪（已实现：' + IMPLEMENTED.map((id) => NAMES[id]).join('、') + '）');
}

/** 当前天气 */
export function getWeather() {
  return { ...current, name: NAMES[current.id] || current.id };
}

/** 暴雨是否正在生效（惯性要用它判断）。双条件：当前天气 + 可见性 */
export function isRainActive() {
  return CONFIG.weather.current === 'rain' && rainActive;
}

/** 加权随机抽一种天气 */
function pickWeather() {
  const W = CONFIG.weather;
  // 调试用：forceId 设了就直接用它，跳过抽签
  if (W.forceId) {
    const night = !!W.forceNight;
    return { id: W.forceId, night };
  }
  const pool = W.pool.filter((p) => IMPLEMENTED.includes(p.id));
  const total = pool.reduce((s, p) => s + p.weight, 0);
  if (total <= 0) return { id: 'clear', night: false };

  let roll = Math.random() * total;
  for (const p of pool) {
    roll -= p.weight;
    if (roll <= 0) return { id: p.id, night: p.night };
  }
  return { id: pool[pool.length - 1].id, night: pool[pool.length - 1].night };
}

/** 白天的原始场景参数（首次应用天气前抓一份，用来还原） */
let dayScenery = null;

function captureDayScenery() {
  if (dayScenery) return;
  const bg = scene.background;
  dayScenery = {
    bgColor: bg && bg.isColor ? bg.getHex() : CONFIG.scene.bgColor,
    fogNear: scene.fog ? scene.fog.near : null,
    fogFar: scene.fog ? scene.fog.far : null,
    fogColor: scene.fog ? scene.fog.color.getHex() : null
  };
}

/**
 * 应用"夜晚"这一层光照变化。
 * 夜晚不是独立天气，是叠加在任意天气下面的一层 —— 所以这里只改**全局的光照/天空/雾**，
 * 不碰任何和具体天气有关的东西（雨丝、惯性都归各自管）。
 *
 * ⚠️ **雾的颜色必须一起改** —— 这是"夜晚看起来还是白天"的根因：
 *    远处看不到的东西主要是**被雾盖住的远景**，不是 scene.background。
 *    只把背景改黑、雾色还留着白天的浅蓝，玩家看到的天空就还是蓝的。
 */
function applyNightScenery(on) {
  captureDayScenery();
  const N = CONFIG.weather.night || {};

  if (!on) {
    scene.background = new THREE.Color(dayScenery.bgColor);
    if (scene.fog) {
      scene.fog.near = dayScenery.fogNear;
      scene.fog.far = dayScenery.fogFar;
      if (dayScenery.fogColor !== null) scene.fog.color.setHex(dayScenery.fogColor);
    }
    dirLight.intensity = SUN_BASE;
    return;
  }

  scene.background = new THREE.Color(N.skyColor ?? 0x000000);
  if (scene.fog) {
    // [改] 夜晚的距离雾改成**绝对值**（config.weather.night.fogNear / fogFar）——
    //   原来是两个方向共用一个 fogScale 0.6（45×0.6 = 27、95×0.6 = 57）。
    //   现在近处要 10、远处要 57：缩的比例一个是 0.22、一个是 0.6，一个 fogScale 表达不了。
    //   ⚠️ 副作用（是需求要的）：过渡带从 30 米拉长到 47 米，远处是**慢慢糊**，
    //      不像以前 27→57 那样"起雾之后很快全糊"。
    //   ⚠️ 没给绝对值时退回老的比例算法 —— 免得漏配一个键就让整套雾失效。
    const k = N.fogScale ?? 0.6;
    if (dayScenery.fogNear !== null) {
      scene.fog.near = N.fogNear != null ? N.fogNear : dayScenery.fogNear * k;
    }
    if (dayScenery.fogFar !== null) {
      scene.fog.far = N.fogFar != null ? N.fogFar : dayScenery.fogFar * k;
    }
    // 雾色和背景色保持一致，远处才会**融进天空**而不是糊一层白
    scene.fog.color.setHex(N.fogColor ?? N.skyColor ?? 0x000000);
  }
  dirLight.intensity = SUN_BASE * (N.dirLightScale ?? 0.35);
}

/**
 * [新] 应用"阴影档位" —— 让影子的**浓度 / 模糊度 / 长度 / 色温**随"时间 + 天气"变化。
 *
 * 白天晴天：影子短、深、锐利（正午太阳）
 * 白天雨/霾：影子极淡、边缘糊（云和水汽把光打散，以漫射为主）
 * 夜晚任意：影子淡、长、糊（月光远弱于太阳，且高度角低）
 *
 * 为什么能这么做：three 0.186 支持 `light.shadow.intensity`，可以**直接**调影子浓度，
 *   不必靠"压光照强度"去间接改影子（那样会连带把场景整体亮度一起改了）。
 *
 * 参数表在 CONFIG.weather.shadow（5 种天气 × 白天/夜晚）。
 * ⚠️ 档位缺失时退回 clear 那套 —— 保证永远有一套有效参数，不会因为漏配一项就崩。
 * ⚠️ 这里会改 dirLight 的 color 和高度角，所以 deactivate() 里必须一并还原。
 */
function applyShadowProfile(id, night) {
  const S = CONFIG.weather.shadow;
  const key = night ? 'night' : 'day';
  const fallback = { depth: 1, blur: 1, sunAlt: 55, color: 0xffffff };   // = 原本的观感
  const p = (S && S.enabled !== false && S[id] && S[id][key]) || (S && S.clear && S.clear[key]) || fallback;

  dirLight.shadow.intensity = p.depth;     // 影子浓度（0 = 完全看不到影子）
  dirLight.shadow.radius = p.blur;         // 模糊半径（PCF 下生效）
  dirLight.color.setHex(p.color);          // 光色（白天暖白 / 夜晚冷蓝）
  setSunAltitude(p.sunAlt);                // 高度角 → 影子长度
}

/** 把阴影参数还原成"原始默认观感"（= 没有天气、也没有夜晚时的样子） */
function resetShadowProfile() {
  dirLight.shadow.intensity = 1;      // 1 = 完全不削弱影子（three 的默认值）
  dirLight.shadow.radius = 1;
  dirLight.color.setHex(0xffffff);
  setSunAltitude(55);                 // = 原来的写死高度 20（水平 14.14）
}

/** 关掉当前天气的所有表现，并把临时改过的环境参数还原 */
function deactivate() {
  // [重要] **无条件隐藏**，不看 applied / rainActive / snowActive 这些标志位。
  //   标志位万一因为中途异常没更新上，表现就会残留到下一局 ✗
  //   （"暴雪的积雪出现在其他地图"就是这么来的）
  //   隐藏是幂等的、代价极低，无条件做最保险。
  setRainVisible(false);
  setSnowVisible(false);
  setHazeVisible(false);
  setHailVisible(false);
  rainActive = false;
  snowActive = false;
  hazeActive = false;
  hailActive = false;
  resetHail();                             // 清冰雹的减速计时（不然会串到下一局）
  ambientLight.intensity = AMBIENT_BASE;   // 还原环境光（暴雨的"湿反光"会调高它）
  applyNightScenery(false);                // 还原天空 / 雾 / 太阳
  resetShadowProfile();                    // [新] 还原阴影（浓度/模糊/光色/高度角），免得残留到下一局
  applied = false;
}

/**
 * 把"当前天气"写回 CONFIG。
 *
 * ⚠️ 这一步不能省：天气的各种效果分散在不同模块里（比如暴雨的转向惯性在 player.js），
 *    那些模块不方便 import 这个文件（会绕成环），所以要有一个**单一的、大家都能读的事实源**。
 *    CONFIG.weather.current 就是这个源 —— 每局切换天气时必须更新它，
 *    否则会出现"上一局的暴雨惯性残留到这一局"这种串味问题（实测踩过）。
 */
function publishToConfig(id, night) {
  CONFIG.weather.current = id;
  CONFIG.weather.isNight = night;
}

/** 把某种天气开起来 */
function activate(id, night) {
  const W = CONFIG.weather;
  current = { id, night };
  publishToConfig(id, night);

  // ① 先铺"夜晚"这一层（如果有）—— 它只动全局光照
  applyNightScenery(!!night);
  const baseAmbient = night ? ((W.night && W.night.ambient) ?? 0.18) : AMBIENT_BASE;
  ambientLight.intensity = baseAmbient;

  // ①.5 [新] 阴影档位：按"时间 + 天气"的组合调整影子的浓度 / 模糊 / 长度 / 色温
  //   ⚠️ 必须放在具体天气分支**之前** —— 下面每个分支最后都会 return，
  //      放到后面就永远执行不到了（这个顺序坑和 applyHazeFog 那个是同一类）。
  applyShadowProfile(id, !!night);

  // ② 再叠具体天气的效果
  if (id === 'rain') {
    initRain(sceneRef);
    setRainVisible(true);
    rainActive = true;
    // 湿地面会把光散射开，整体亮一点 —— 这是"湿反光"最省成本的做法
    // （真要实时反射得再渲染一遍场景，代价不成比例）
    // 注意是**加在夜晚基线之上**：夜晚下雨 = 0.18 + 0.15，仍然是暗的
    ambientLight.intensity = baseAmbient + (W.rain.ambientBoost || 0);
    applied = true;
    console.log(`🌧️ 本局天气：${NAMES[id] || id}（${night ? '夜晚' : '白天'}）`);
    return;
  }

  if (id === 'snow') {
    initSnow(sceneRef);
    clearSnow();               // 先把踩踏痕迹清干净 —— 每一局都应该是完整的雪面
    setSnowVisible(true);
    snowActive = true;
    // 雪天不调环境光：需求要求"能见度和暴雨一样"，而暴雨只加了 0.15 的湿反光，
    // 那是"湿地面散射"的补偿，雪天没有这个理由，所以保持基线 = 能见度一致。
    applied = true;
    console.log(`❄️ 本局天气：${NAMES[id] || id}（${night ? '夜晚' : '白天'}）`);
    return;
  }

  if (id === 'haze') {
    initHaze(sceneRef);
    setHazeVisible(true);
    hazeActive = true;
    // ⚠️⚠️ applyHazeFog 必须排在①之后（本函数开头已经调过 applyNightScenery 了）。
    //     两层写 `scene.fog` 用的都是**绝对距离**，谁后写谁赢 ——
    //     放前面会被夜晚那层直接盖掉（夜晚写死 10 / 57，和雾霾的 4 / 15 毫无关系）。
    applyHazeFog(sceneRef, !!night);
    // 雾霾**不动光照**：白天的太阳、夜晚的月光保持原样，只是"看不了多远"。
    // （和暴雨不一样 —— 暴雨的 +0.15 是"湿地面散射"的补偿，雾霾没有这个理由。）
    applied = true;
    console.log(`🌫️ 本局天气：${NAMES[id] || id}（${night ? '夜晚' : '白天'}）`);
    return;
  }

  if (id === 'hail') {
    // [新] 冰雹 = 暴雨的雨系统（打 1/4 的参数）+ 自己的冰块/预警/命中。
    //
    // ⚠️ initRain 传 hail.rain 覆盖参数：内部按"参数签名"判断要不要拆除重建 ——
    //    上一局是暴雨（11200 条）这一局是冰雹（2800 条）时，会把旧的整套拆掉重建成新的；
    //    反过来也一样。所以两个天气来回切，数值永远和 config 一致、不会串。
    //    （细节见 weather-rain.js 的 initRain / teardownRain。）
    initRain(sceneRef, W.hail.rain);
    setRainVisible(true);      // 雨是冰雹的一部分，要显示
    initHail(sceneRef);
    resetHail();               // 每一局的减速计时都该是干净的
    setHailVisible(true);
    hailActive = true;
    // 光照**不动**：冰雹不补环境光（暴雨的 +0.15 是"湿地面散射"的补偿，
    // 冰雹的地面没那么湿）。要补的话在 config 的 hail.rain 里写 ambientBoost。
    applied = true;
    console.log(`🧊 本局天气：${NAMES[id] || id}（${night ? '夜晚' : '白天'}）`);
    return;
  }

  // clear 或尚未实现的天气：只保留夜晚那一层
  // [改] 现在只剩 clear 会走到这里 —— 六种天气里五种已实现，沙尘暴已取消。
  applied = true;      // 夜晚也可能已经改了光照，所以标成"有东西要还原"
  if (id !== 'clear') {
    console.warn(`⚠️ 天气「${NAMES[id] || id}」还没实现，本局按晴天处理`);
  } else {
    console.log(`☀️ 本局天气：晴（${night ? '夜晚' : '白天'}）`);
  }
}

/**
 * 开局抽天气。
 *
 * @param pick 可选。开始界面选了具体地图时传 {id, night}；
 *             不传（或传 null）= 随机 —— **游戏里点"重来"走的就是这条路**。
 *
 * 规则（需求）：只有**开始界面**能指定天气，重来一律随机。
 *   → main.js 里 start 传选中项、restart 传 null 即可，这里不用区分。
 */
export function applyRandomWeather(pick) {
  const W = CONFIG.weather;
  deactivate();
  if (!W.enabled) {
    current = { id: 'clear', night: false };
    publishToConfig('clear', false);
    return getWeather();
  }

  // 开始界面指定的地图优先；指定的天气必须已经实现，否则忽略、回到随机
  if (pick && pick.id && IMPLEMENTED.includes(pick.id)) {
    activate(pick.id, !!pick.night);
    return getWeather();
  }

  const picked = pickWeather();     // 含 config.weather.forceId 的调试通路
  activate(picked.id, picked.night);
  return getWeather();
}

/**
 * 每帧更新（只在 playing 时由主循环调用）。
 * @param movers 会踩雪的东西 [{ position }]（玩家 + 敌人）—— 需求：敌人踩雪也生效
 */
export function updateWeather(dt, camPos, movers, frozen = false) {
  if (!applied) return;

  // [新] 时停期间：**只让雪系统跑**（为了"踩雪仍能压出坑"），其他天气表现全部冻结。
  //   雨丝 / 冰雹 / 雾团都不更新 → 悬停在原地，正是"时间停止"该有的样子。
  if (frozen) {
    if (snowActive && camPos) updateSnow(dt, camPos, movers, true);
    return;
  }

  if (camPos) {
    // ⚠️ 冰雹也走 updateRain —— 它的雨是"暴雨的雨系统打了 1/4 的参数"，
    //    雨对冰雹不是可选项（hailActive 时 rainActive 是 false，所以两个都要看）。
    if (rainActive || hailActive) updateRain(dt, camPos);
    if (snowActive) updateSnow(dt, camPos, movers, !!frozen);
    // 画布高度（**设备像素**）—— 雾团 / 冰块要把"米"换算成"屏幕像素"。
    // 从 renderer 现读，所以窗口改大小 / 改像素比都不用额外挂钩子。
    const vh = renderer.domElement.height;
    if (hazeActive) updateHaze(dt, camPos, vh);
    // movers[0] 是玩家（main.js 的约定：[player, enemy]）——
    // 冰雹的命中**只判定玩家**；敌人不受影响（硬约束：天气不改敌人 AI）。
    if (hailActive) updateHail(dt, camPos, movers && movers[0], vh);
  }
}

/**
 * 回菜单 / 暂停：把雨雪**无条件**藏起来，**光照不用动** ——
 * 暂停画面本来就冻着，保持"该有的样子"比突然变回晴天更自然。
 * （真正需要还原是下一局 applyRandomWeather → deactivate 的事）
 */
export function hideWeather() {
  setRainVisible(false);
  setSnowVisible(false);
  setHazeVisible(false);
  setHailVisible(false);
}

/** 从暂停回到游戏：按**当前天气**把对应的表现显示回来（不看标志位，避免状态不一致） */
export function showWeather() {
  const id = CONFIG.weather.current;
  if (id === 'rain') setRainVisible(true);
  if (id === 'snow') setSnowVisible(true);
  if (id === 'haze') setHazeVisible(true);
  // ⚠️ 冰雹要把**雨**也一起显示回来（雨是它的一部分）
  if (id === 'hail') {
    setRainVisible(true);
    setHailVisible(true);
  }
}

/** 调试快照 */
export function getWeatherInfo() {
  return {
    ...getWeather(),
    rainActive,
    snowActive,
    hazeActive,
    hailActive,
    ambient: +ambientLight.intensity.toFixed(3),
    sun: +dirLight.intensity.toFixed(3),
    fogNear: scene.fog ? +scene.fog.near.toFixed(1) : null,
    fogFar: scene.fog ? +scene.fog.far.toFixed(1) : null,
    sky: scene.background && scene.background.isColor ? '#' + scene.background.getHexString() : null,
    nightConfig: CONFIG.weather.night,
    implemented: IMPLEMENTED.slice(),
    rain: getRainInfo(),
    snow: getSnowInfo(),
    haze: getHazeInfo(),
    hail: getHailInfo()
  };
}

// ---------------------------------------------------------------- 增益 4：雾霾视野免疫
// 雾霾的 fog 只在「切到雾霾」那一刻写一次（weather.js:260），
// 所以免疫生效 / 失效时必须主动改 scene.fog，不能指望它自己刷新。
//
// ⭐ 进 / 出都用渐变，不用硬切：
//     idle ──免疫获得──> fadeIn(0.9s) ──> active ──免疫结束──> fadeOut(0.9s) ──> idle
//   渐变这段**不计入 10 秒**（10 秒是 effects 里的纯有效时长，HUD 上显示的也是它）。
const HAZE_FADE_SEC = 0.9;
let hazeFx = 'idle';        // 'idle' | 'fadeIn' | 'active' | 'fadeOut'
let hazeT = 0;              // 当前阶段的进度（秒）
let hazeFrom = null;        // 雾霾那端的参数快照
let hazeTo = null;          // 晴天那端的参数快照

/** 抓当前 fog / 背景，作为渐变一端 */
function snapFog(sceneRef) {
  return {
    near: sceneRef.fog ? sceneRef.fog.near : 0,
    far: sceneRef.fog ? sceneRef.fog.far : 0,
    fog: sceneRef.fog ? sceneRef.fog.color.getHex() : 0x000000,
    bg: sceneRef.background && sceneRef.background.isColor ? sceneRef.background.getHex() : 0x000000
  };
}

/** 算出「当前昼夜的晴天」参数 */
function sunnyParams(night) {
  captureDayScenery();
  const d = dayScenery || {};
  const N = (CONFIG.weather.night) || {};
  if (!night) {
    return { near: d.fogNear ?? 55, far: d.fogFar ?? 150, fog: d.fogColor ?? 0x87ceeb, bg: d.bgColor ?? 0x87ceeb };
  }
  // 夜晚：用 config 里写死的绝对值，和 applyNightScenery 保持一致
  return {
    near: N.fogNear != null ? N.fogNear : (d.fogNear ?? 55) * (N.fogScale ?? 0.6),
    far:  N.fogFar  != null ? N.fogFar  : (d.fogFar  ?? 150) * (N.fogScale ?? 0.6),
    fog:  N.fogColor ?? N.skyColor ?? 0x000000,
    bg:   N.bgColor ?? N.skyColor ?? 0x000000
  };
}

/** 把一段参数写进场景 */
function applyFogParams(sceneRef, p) {
  if (!sceneRef || !p) return;
  if (sceneRef.fog) {
    sceneRef.fog.near = p.near;
    sceneRef.fog.far = p.far;
    sceneRef.fog.color.setHex(p.fog);
  }
  sceneRef.background = new THREE.Color(p.bg);
}

/** 两端插值 */
function lerpFogParams(a, b, t) {
  const mix = (x, y) => x + (y - x) * t;
  // 颜色按分量线性插值（够用，距离远的两个色不会出现怪中间色）
  const mixHex = (x, y) => {
    const r = Math.round(mix((x >> 16) & 255, (y >> 16) & 255));
    const g = Math.round(mix((x >> 8) & 255, (y >> 8) & 255));
    const bl = Math.round(mix(x & 255, y & 255));
    return (r << 16) | (g << 8) | bl;
  };
  return {
    near: mix(a.near, b.near, t),
    far: mix(a.far, b.far, t),
    fog: mixHex(a.fog, b.fog),
    bg: mixHex(a.bg, b.bg)
  };
}

/** 缓入缓出，让渐变两端更柔和 */
const smooth = (t) => t * t * (3 - 2 * t);

/**
 * 每帧调用（在 updateWeather 之后）。
 * @param {THREE.Scene} sceneRef
 * @param {boolean} night 当前是否夜晚
 * @param {number} dt 帧间隔
 */
export function updateHazeImmunity(sceneRef, night, dt = 1 / 60) {
  if (!sceneRef || !hazeActive) return;
  const now = isEnvImmune();

  // ---- 状态机 ----
  if (hazeFx === 'idle') {
    if (!now) return;
    // 刚拿到免疫：从"当前雾霾状态"渐变到"晴天"
    hazeFrom = snapFog(sceneRef);
    hazeTo = sunnyParams(night);
    hazeFx = 'fadeIn';
    hazeT = 0;
    console.log('☀️ 环境免疫：雾霾 → 晴天，渐变中…');
  } else if (hazeFx === 'active') {
    if (now) return;
    // 免疫结束：从当前（晴天）渐变回雾霾。
    //   ① 先记下当前晴天状态 → hazeFrom
    //   ② 调 applyHazeFog 得到"纯雾霾"状态 → 抓下来当 hazeTo
    //   ③ 立刻把场景恢复成 hazeFrom，接下来由插值一帧帧过渡过去
    //   ⚠️ 顺序不能乱：直接 applyHazeFog 会让画面瞬间跳到雾霾，看不到渐变。
    hazeFrom = snapFog(sceneRef);
    applyHazeFog(sceneRef, !!night);
    hazeTo = snapFog(sceneRef);
    applyFogParams(sceneRef, hazeFrom);
    hazeFx = 'fadeOut';
    hazeT = 0;
    console.log('🌫️ 环境免疫结束：晴天 → 雾霾，渐变中…');
  }

  // ---- 推进渐变 ----
  if (hazeFx === 'fadeIn') {
    hazeT += dt;
    const t = Math.min(1, hazeT / HAZE_FADE_SEC);
    applyFogParams(sceneRef, lerpFogParams(hazeFrom, hazeTo, smooth(t)));
    if (t >= 1) { hazeFx = 'active'; hazeT = 0; }
  } else if (hazeFx === 'fadeOut') {
    hazeT += dt;
    const t = Math.min(1, hazeT / HAZE_FADE_SEC);
    applyFogParams(sceneRef, lerpFogParams(hazeFrom, hazeTo, smooth(t)));
    if (t >= 1) { hazeFx = 'idle'; hazeT = 0; }
  }
}

/** 切天气时重置状态机，避免残留 */
export function resetHazeImmunity() {
  hazeFx = 'idle';
  hazeT = 0;
  hazeFrom = null;
  hazeTo = null;
}
