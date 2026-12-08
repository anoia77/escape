// ===================== 道具系统（蜜瓜）=====================

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { isFrozenAt } from './timestop.js';
import { loadModel } from './loaders.js';
import { createStyleMaterial, STYLE_UNIFORMS } from './materials/style-mat.js';
import { convertMapMaterials } from './materials/convert.js';
import { isAreaBlocked } from './obstacles.js';
import { heightAt } from './terrain.js';
// [新] 暴雪天把蜜瓜抬高 —— 复用天气自己的"是否正在下暴雪"判据，
//      和 skill.js（冲刺减半）、lightning.js（雪面抬预警圈）用同一个真相源。
//      isSnowActive() 是"当前天气 = snow" **且**雪花可见 —— 万一暴雪初始化失败，
//      这里也不会平白无故把蜜瓜吊到半空。
//      依赖方向：items → weather-snow → {terrain, obstacles}，不成环。
import { isSnowActive } from './weather-snow.js';

const GEO_ITEM = new THREE.BoxGeometry(CONFIG.item.size, CONFIG.item.size, CONFIG.item.size);
const FALLBACK_MATERIAL = createStyleMaterial({ color: CONFIG.item.fallbackColor });

// "散发金光"的那一个蜜瓜：外表加一层淡金 + 自发光
const GOLD_TINT = new THREE.Color(0xffd76a);
const GOLD_EMISSIVE = 0xffcc55;
const GOLD_EMISSIVE_COLOR = new THREE.Color(0xffcc55);   // 给自研材质用（每帧乘强度）
const GOLD_TINT_RATIO = 0.80;      // [调] 0.55 → 0.80：混金比例加大，硬光下也看得出偏黄
const GOLD_EMISSIVE_INTENSITY = 0.55;  // [对齐] 和 melon-shot.js 的发射蜜瓜一致（0.55）
const GOLD_PULSE_HZ = 0.8;         // 自发光呼吸频率（次/秒）

let items = [];
let baseModel = null;
/** 本次刷新里被选中发金光的那一个（null = 本轮没有） */
let goldenItem = null;
let goldenBaseIntensity = GOLD_EMISSIVE_INTENSITY;
let elapsedSec = 0;

/**
 * 把一个蜜瓜改成"散发金光"的样子。
 * 模型是单材质（白底 + 纹理），所以做法是：克隆材质 → 往原色里混进淡金 → 加自发光。
 * 必须**克隆**材质，否则会连其它蜜瓜一起变色。
 */
function applyGoldenLook(item) {
  item.traverse((o) => {
    if (!o.isMesh || !o.material) return;

    const m = o.material.clone();
    // ⚠️ Material.clone() 只复制 three 已知的标准属性，
    //    自定义标记 isStyleMaterial 不会跟着过来 —— 不补这一行，
    //    clone 出来的材质永远走不到下面的分支，金光完全失效。
    if (o.material.isStyleMaterial) m.isStyleMaterial = true;
    o.material = m;

    if (m.isStyleMaterial) {
      // ⚠️ ShaderMaterial.clone() 会**深拷贝 uniforms**，把共享的 uSunDir/uFogNear
      //    ／uSunColor 等也克隆成独立对象 —— 那样这个蜜瓜就不再跟随天气变化了。
      //    这里把共享参数重新指回去，只保留 uColor / uEmissive 的独立副本。
      Object.assign(m.uniforms, STYLE_UNIFORMS);

      // 用 shader 的色相覆盖做"镀金"：
      //   uColor 是**乘**在贴图上的，绿色蜜瓜 × 金色 = 暗黄绿，越乘越脏。
      //   uTintAmount 是在 shader 里直接替换色相、保留明暗，才是真的"变成金色"。
      m.uniforms.uTintColor.value.copy(GOLD_TINT);
      m.uniforms.uTintAmount.value = 1.0;
      // 再叠自发光，让它暗处也发亮
      m.uniforms.uEmissive.value
        .copy(GOLD_EMISSIVE_COLOR)
        .multiplyScalar(goldenBaseIntensity);
    } else {
      // 兜底：万一还是 three 原版材质
      if (m.color) m.color.lerp(GOLD_TINT, GOLD_TINT_RATIO);
      if (m.emissive) {
        m.emissive.setHex(GOLD_EMISSIVE);
        m.emissiveIntensity = goldenBaseIntensity;
      }
    }
  });
  item.userData.golden = true;
}

/** 呼吸式的自发光脉动（配合 applyGoldenLook） */
function updateGoldenPulse(timeSec) {
  if (!goldenItem || !goldenItem.parent) return;
  const k = 0.65 + 0.35 * (0.5 + 0.5 * Math.sin(timeSec * GOLD_PULSE_HZ * Math.PI * 2));
  goldenItem.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const m = o.material;
    if (m.isStyleMaterial) {
      m.uniforms.uEmissive.value
        .copy(GOLD_EMISSIVE_COLOR)
        .multiplyScalar(goldenBaseIntensity * k);
    } else if (m.emissive) {
      m.emissiveIntensity = goldenBaseIntensity * k;
    }
  });
}

// 联机：金色蜜瓜索引由服务端下发，保证所有人看到同一个在发光
let forcedGoldenIndex = -1;

/** 外部指定金色索引（联机用；-1 = 恢复随机） */
export function setGoldenIndex(idx) {
  forcedGoldenIndex = Number.isInteger(idx) ? idx : -1;
}

/** 本次刷新里挑一个蜜瓜发金光（开局第一次也算） */
function pickGoldenIndex(count) {
  if (count <= 0) return -1;
  if (forcedGoldenIndex >= 0) return forcedGoldenIndex % count;
  return Math.floor(Math.random() * count) % count;
}

/** 调试用：本次刷新里发金光的是第几个（-1 = 没有） */
export function getGoldenIndex() {
  return goldenItem ? items.indexOf(goldenItem) : -1;
}

export async function initItems() {
  try {
    baseModel = await loadModel(CONFIG.item.model);
    baseModel.scale.setScalar(CONFIG.item.scale);
    // [阶段 3.5] 换成自研材质（和地图同一套光照）
    //   只转 baseModel 一次：refreshItems 里 clone() 出来的蜜瓜共享材质，不用重复转。
    convertMapMaterials(baseModel, { label: '蜜瓜' });

    console.log('✅ 蜜瓜道具模型加载成功');
  } catch (err) {
    console.warn('⚠️ 蜜瓜模型加载失败，使用黄色方块：', err);
    baseModel = null;
  }
}

/**
 * 取第 index 个蜜瓜的刷新位置。
 *
 * 【优先用配置里的固定坐标】
 *   CONFIG.item.fixedPositions 非空 → 直接按顺序取用（第 i 个蜜瓜用第 i 个坐标），
 *   **不再随机、也不会为了避开障碍物而挪动**（挪了就不是"固定"了）。
 *   数量不够时循环取用（会同点叠蜜瓜）。
 *   列表为空 → 退回原来的随机逻辑（保留兜底，万一以后想切回去）。
 */
function pickItemPosition(index) {
  const fixed = CONFIG.item.fixedPositions;
  if (Array.isArray(fixed) && fixed.length > 0) {
    const p = fixed[index % fixed.length];
    // 只提示、不挪动：位置是需求指定的。
    // true = 也把"暂时碎掉待重生"的障碍物算作占用（与原随机逻辑同一判据）
    if (isAreaBlocked(p[0], p[1], CONFIG.item.avoidObstacleRadius, true)) {
      console.warn(`⚠️ 蜜瓜固定点 #${index % fixed.length + 1} (${p[0]}, ${p[1]}) 靠近障碍物，蜜瓜可能被挡住或穿模`);
    }
    return { x: p[0], z: p[1] };
  }
  return randomItemPosition();
}

/**
 * 随机一个不压在障碍物上的位置（只在没配 fixedPositions 时才会用到）。
 * [注意] 这里把"暂时碎掉、4 秒后原地重生"的障碍物也算作占用 ——
 *        否则蜜瓜会长在重生点上，等障碍物复原就被嵌进去了。
 */
function randomItemPosition() {
  const mapHalf = CONFIG.scene.mapSize / 2 - 3;
  const avoid = CONFIG.item.avoidObstacleRadius;
  let x = 0;
  let z = 0;

  for (let attempt = 0; attempt < 40; attempt++) {
    x = (Math.random() - 0.5) * mapHalf * 2;
    z = (Math.random() - 0.5) * mapHalf * 2;
    if (!isAreaBlocked(x, z, avoid, true)) break;
  }
  return { x, z };
}

/**
 * 本帧蜜瓜要不要为积雪抬高，抬高多少米。
 *
 * 需求：**只有暴雪天**抬，其它天气（晴天/暴雨）必须是 0 —— 一点都不能影响。
 * 判据用天气模块的 isSnowActive()（和冲刺减半、落雷抬圈同一套），
 * 而 itemLiftY 的默认值就在 config 里，想调/想关只改那一个数。
 *
 * 每帧调一次很便宜（就是读两个字段），所以不缓存 —— 避免"天气切了但缓存没更新"的串味。
 */
export function getItemLiftY() {
  const lift = CONFIG.item.itemLiftY || 0;
  if (lift === 0) return 0;
  return isSnowActive() ? lift : 0;
}

function spawnItem(index) {
  const item = baseModel ? baseModel.clone() : new THREE.Mesh(GEO_ITEM, FALLBACK_MATERIAL);
  const pos = pickItemPosition(index);

  item.position.set(
    pos.x,
    // 贴着地形 + 暴雪天整体抬高（其它天气 getItemLiftY() 返回 0，与原逻辑完全一致）
    heightAt(pos.x, pos.z) + CONFIG.item.size / 2 * CONFIG.item.heightFactor + getItemLiftY(),
    pos.z
  );

  if (baseModel) {
    item.scale.setScalar(CONFIG.item.scale);
    item.rotation.x = CONFIG.item.tiltX;
  }

  item.userData.rotSpeed = CONFIG.item.rotSpeed;
  return item;
}

export function refreshItems(scene) {
  items.forEach((item) => scene.remove(item));
  items = [];
  goldenItem = null;
  for (let i = 0; i < CONFIG.item.count; i++) {
    const item = spawnItem(i);
    scene.add(item);
    items.push(item);
  }
  // 每次重置（含开局那一次）随机挑一个蜜瓜发金光
  const gi = pickGoldenIndex(items.length);
  if (gi >= 0) {
    goldenItem = items[gi];
    applyGoldenLook(goldenItem);
  }
}

/**
 * 旋转 + 拾取判定。
 * @returns {{ picked: number, pickedGolden: number }}
 *   picked       —— 本帧吃掉的蜜瓜总数（加速效果用这个）
 *   pickedGolden —— 其中"发金光"的那几个（**只有它会让图标计数 +1**）
 */
/**
 * @param {number} dt
 * @param {THREE.Scene} scene
 * @param {THREE.Vector3} playerPosition
 * @param {boolean} frozen 时停中：**蜜瓜停止旋转、金光不脉动，但玩家仍然能拾取**
 */
export function updateItems(dt, scene, playerPosition, frozen = false) {
  let picked = 0;
  let pickedGolden = 0;
  const pickedPositions = [];   // [联机] 拾取位置，用于广播
  if (!frozen) {
    elapsedSec += dt;
    updateGoldenPulse(elapsedSec);
  }

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];

    // [修] 乘 dt。原代码是 item.rotation.y += 0.00667（每帧），
    //      144Hz 屏幕上蜜瓜转得比 60Hz 快 2.4 倍。
    // 时停：**球扫到这个蜜瓜才停转**（逐个判定，球外侧的照常转）
    const thisFrozen = isFrozenAt(item.position.x, item.position.z);
    if (!thisFrozen) item.rotation.y += item.userData.rotSpeed * dt;

    const dx = playerPosition.x - item.position.x;
    const dz = playerPosition.z - item.position.z;
    // 时停中**仍然可以拾取**（这是玩家主动交互，不是世界自发演化）
    if (Math.sqrt(dx * dx + dz * dz) < CONFIG.item.pickRange) {
      scene.remove(item);
      items.splice(i, 1);
      // 被吃掉的如果是发光那个，就清掉引用（否则 updateGoldenPulse 每帧遍历一个已移除的对象）
      if (item === goldenItem) goldenItem = null;
      // 只有"发金光"的那个才算进图标计数（需求：只有捡到金蜜瓜才 +1）
      if (item.userData.golden) pickedGolden++;
      picked++;
      pickedPositions.push({ x: item.position.x, z: item.position.z });
    }
  }

  return { picked, pickedGolden, pickedPositions };
}

/** [联机] 远端拾取了某个蜜瓜 —— 按位置找到并移除（位置是固定点，比索引稳） */
export function removeItemAt(x, z, scene) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (Math.abs(it.position.x - x) > 0.5 || Math.abs(it.position.z - z) > 0.5) continue;
    scene.remove(it);
    items.splice(i, 1);
    if (it === goldenItem) goldenItem = null;
    return true;
  }
  return false;
}

/** 调试/测试用：全部道具的位置快照（只读副本） */
export function getItemSnapshot() {
  return items.map((it) => ({ x: it.position.x, y: it.position.y, z: it.position.z }));
}
