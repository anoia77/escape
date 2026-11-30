// ===================== 时停：以角色为球心的扩散球 =====================
// 需求：
//   · 释放时以角色自身为球心
//   · 球从半径 0 向外扩散，最终覆盖整张地图
//   · 球范围内一切照常时停（敌人不动、落雷冻结…），球外不受影响
//   · 球表面是**半透明的灰色球面**
//
// 实现要点：
//   · 视觉：一个 SphereGeometry + BackSide 半透明灰材质（从内部看才像"玻璃罩"）
//   · 逻辑：只维护一个 radius；谁被冻结由 isFrozenAt(x, z) 按距离判断
//   · 扩散：0 → maxRadius（圆心到地图最远角），用 easeOut 让开头快、收尾慢

import * as THREE from 'three';
import { CONFIG } from './config.js';

let sceneRef = null;
let mesh = null;

let active = false;
let hudStarted = false;  // HUD 是否已经开始计时
const HUD_DELAY_SEC = 0.5;   // 释放技能后多久开始 HUD 计时
let collapsing = false;  // 收缩阶段（纯视觉，此时世界已恢复）
let collapseT = 0;       // 收缩已进行多久
let collapseStarted = false;  // 是否已经触发过收缩
let COLLAPSE_SEC = 1.0;   // 收缩动画时长（由 startTimeStop 从 config 读入）
let collapseAtSec = 2.7;  // 从第几秒开始收缩
let t = 0;               // 已扩散时间
let radius = 0;          // 当前球半径（米）
let maxRadius = 0;       // 覆盖全图所需半径
let durSec = 3;          // 总时长
let spreadSec = 1.0;     // 扩到最大半径用多久
const origin = new THREE.Vector3();

/** 绑定场景（main.js 拿到 scene 后调一次） */
export function bindTimeStopScene(scene) {
  sceneRef = scene;
}

function ensureMesh() {
  if (mesh || !sceneRef) return;
  const geo = new THREE.SphereGeometry(1, 40, 28);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xa9b6c4,          // 冷灰
    transparent: true,
    opacity: 0.14,            // 半透明
    side: THREE.BackSide,     // 从球内看得到"球壳"，不会挡住视线
    depthWrite: false,        // 不写深度，避免遮住球内的物体
    fog: false
  });
  mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 999;     // 最后画，叠在最上层
  mesh.frustumCulled = false; // 球可能很大，别被视锥剔除掉
  mesh.visible = false;
  sceneRef.add(mesh);
}

/**
 * 开始时停。
 * @param {THREE.Vector3|{x,y,z}} center 角色当前位置（球心）
 * @param {number} duration 持续秒数
 */
export function startTimeStop(center, duration) {
  ensureMesh();
  active = true;
  t = 0;
  radius = 0;
  durSec = duration;
  // 球心取角色**胸口**高度，视觉上球贴着地面包住人
  origin.set(center.x, center.y + 0.9, center.z);
  // 覆盖全图：从球心到地图最远角
  // 到地图四个角的最大距离（保证一定覆盖整张图）
  const half = CONFIG.scene.mapSize / 2 + CONFIG.scene.mapMargin;
  const corners = [
    [-half, -half], [half, -half], [-half, half], [half, half]
  ];
  maxRadius = Math.max(...corners.map(([x, z]) => Math.hypot(x - origin.x, z - origin.z)));

  // 收缩参数独立于冻结时长：可以从 2.7s 开始缩，但世界要冻到 3.5s
  collapseAtSec = CONFIG.gain.timeStopCollapseAt ?? durSec;
  COLLAPSE_SEC = CONFIG.gain.timeStopCollapseSec ?? 1.0;
  collapsing = false;
  collapseT = 0;

  hudStarted = false;     // HUD 等 0.5 秒再开始
  collapseStarted = false;
  if (mesh) {
    mesh.position.copy(origin);
    mesh.scale.setScalar(0.001);
    mesh.visible = true;
    mesh.material.opacity = 0.14;
  }
  console.log('[时停] 球心', origin.x.toFixed(1), origin.z.toFixed(1),
    '· 覆盖全图需要半径', maxRadius.toFixed(0), '米');
}

/** 每帧推进（扩散 / 扩散+收缩并行 / 纯收缩 三种情况） */
export function updateTimeStop(dt) {
  // 收缩阶段可能和"冻结"并行（2.7~3.5 收缩中，世界还冻着），
  // 也可能在冻结结束后继续（3.5~3.7）。所以这里不提前 return。
  if (collapsing) {
    collapseT += dt;
    const p = Math.min(1, collapseT / COLLAPSE_SEC);
    const ease = p * p;                       // easeInQuad：越收越快
    radius = maxRadius * (1 - ease);
    if (mesh) {
      mesh.scale.setScalar(Math.max(0.0001, radius));
      // ⚠️ 不要让 opacity 跟着半径降 —— 会在最大半径时就透明，看不到收缩
      mesh.material.opacity = 0.14;
    }
    if (p >= 1) {
      collapsing = false;
      collapseT = 0;
      radius = 0;
      if (mesh) mesh.visible = false;
    }
  }

  if (!active) return;
  t += dt;

  // 到达收缩起点：开始缩（世界此时可能还在冻结）
  if (!collapsing && t >= collapseAtSec && !collapseStarted) {
    collapseStarted = true;
    collapsing = true;
    collapseT = 0;
    console.log('[时停] 球开始收缩（世界仍冻结到 ' + durSec + 's）');
  }

  // 扩散：easeOutQuad，开头快后面慢。已经开始收缩后就不再改半径（交给收缩逻辑）
  if (!collapseStarted) {
    const p = Math.min(1, t / spreadSec);
    const ease = 1 - (1 - p) * (1 - p);
    radius = maxRadius * ease;
  }

  if (mesh && !collapseStarted) {
    mesh.scale.setScalar(Math.max(0.001, radius));
    // 保持恒定不透明度，收尾交给"收缩"阶段处理
    mesh.material.opacity = 0.14;
  }

  if (t >= durSec) {
    active = false;     // 世界恢复流动；收缩可能已经完成或还在进行
    t = 0;
    hudStarted = false;
    console.log('[时停] 世界恢复流动');
  }
}

/** 结束并播放"收回原点"动画（时间到） */
export function endTimeStop() {
  if (!active) return;
  hudStarted = false;
  active = false;
  t = 0;
  // 球已经扩满 → 让它缩回去
  collapsing = true;
  collapseT = 0;
}

/** 立刻清掉（回菜单 / 重开：不需要动画） */
export function abortTimeStop() {
  active = false;
  hudStarted = false;
  collapseStarted = false;
  collapsing = false;
  collapseT = 0;
  radius = 0;
  t = 0;
  if (mesh) {
    mesh.visible = false;
    mesh.material.opacity = 0.14;
  }
}

/** 取走"该开始 HUD 计时"的标记（每帧调一次，返回 true 就注入 effects） */
export function consumeHudStart() {
  if (!hudStarted && active && t >= HUD_DELAY_SEC) {
    hudStarted = true;
    return true;
  }
  return false;
}

/** 是否处于时停（全局开关：天气、障碍物、道具这类没有具体位置的系统用） */
export function isTimeStopped() {
  return active;
}

/** 当前球半径（米） */
export function getTimeStopRadius() {
  return radius;
}

/**
 * 某个位置是否在时停球内（有具体位置的实体用：敌人、落雷）。
 * 用平方比较，省掉开方。
 * @param {number} x
 * @param {number} z
 */
export function isFrozenAt(x, z) {
  if (!active) return false;
  const dx = x - origin.x;
  const dz = z - origin.z;
  // 球还没扩到这里 → 不冻结；扩过去了 → 冻结
  return dx * dx + dz * dz <= radius * radius;
}

/** 球心（调试/渲染用） */
export function getTimeStopOrigin() {
  return origin;
}
