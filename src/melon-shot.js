// ===================== 蜜瓜炮：集满 5 个后按 F 发射 =====================
// 需求：
//   · 蜜瓜图标集满（5 个）后，图标右下角出现 F 提示
//   · 按 F 朝角色朝向发射一颗蜜瓜
//   · 命中敌人 ⇒ 直接胜利
//   · 只有一次机会（射出去就把计数清空）
//
// 实现要点：
//   · 方向用相机的**世界**四元数。
//     相机被 bindCameraToHead() 用 bone.add() 挂到头骨下面，
//     camera.quaternion 是相对骨骼的局部旋转，直接用会歪（路障那边踩过同样的坑）。
//   · 命中判定用**线段扫掠**：求"上一帧位置 → 这一帧位置"到敌人球心的最短距离，
//     ≤ hitRadius 即命中。和帧率无关（不会因为掉帧一步跨过敌人而漏判）。
//     敌人中心取 position.y + enemyCenterHeight
//   · 不参与碰撞：打到墙上也继续飞，靠 lifeSec 超时消失（简单、可控）

import * as THREE from 'three';
import { CONFIG } from './config.js';

let sceneRef = null;
let shot = null;            // { mesh, vel: Vector3, life: number }

const _wq = new THREE.Quaternion();
const _dir = new THREE.Vector3();
// [新] 命中判定用的临时向量（模块级复用，避免每帧 new）
const _prevPos = new THREE.Vector3();      // 本帧起点
const _seg = new THREE.Vector3();          // 本帧位移（起点 → 终点）
const _toCenter = new THREE.Vector3();     // 起点 → 敌人球心

// 蜜瓜球：金色主体 + emissive 兜底，暗处也能看见。
// 配色对齐 items.js 里"金光蜜瓜"的那套（GOLD_TINT 0xffd76a / GOLD_EMISSIVE 0xffcc55），
// 让"吃到金瓜 → 变成金瓜打出去"在视觉上是同一件事。
const GEO = new THREE.SphereGeometry(0.34, 20, 14);
const MAT = new THREE.MeshLambertMaterial({
  color: 0xffd76a,
  emissive: 0xffcc55,
  emissiveIntensity: 0.55
});

export function bindMelonShotScene(scene) {
  sceneRef = scene;
  shot = null;
}

/** 场上有没有正在飞的蜜瓜 */
export function isMelonShotActive() {
  return shot !== null;
}

/**
 * 从玩家胸口朝相机水平方向射出一颗蜜瓜。
 * @returns true = 发射成功
 */
export function fireMelon(player, camera) {
  if (!sceneRef || !player || !camera) return false;
  if (shot) return false;                     // 已经在飞，不叠加

  const S = CONFIG.melonShot;

  camera.getWorldQuaternion(_wq);
  _dir.set(0, 0, -1).applyQuaternion(_wq);
  _dir.y = 0;                                 // 只取水平分量（忽略抬头/低头）
  if (_dir.lengthSq() < 1e-6) _dir.set(0, 0, -1);
  _dir.normalize();

  const mesh = new THREE.Mesh(GEO, MAT);
  mesh.position.set(
    player.position.x + _dir.x * 0.7,
    player.position.y + S.launchHeight,
    player.position.z + _dir.z * 0.7
  );
  mesh.castShadow = true;
  sceneRef.add(mesh);

  shot = {
    mesh,
    vel: _dir.clone().multiplyScalar(S.speed),
    life: S.lifeSec
  };
  return true;
}

/**
 * 每帧推进。命中敌人时返回 true（由调用方判胜利）。
 */
export function updateMelonShot(dt, enemy) {
  if (!shot) return false;
  const S = CONFIG.melonShot;
  const p = shot.mesh.position;

  _prevPos.copy(p);                           // 记下本帧起点，供下面的线段扫掠用
  p.addScaledVector(shot.vel, dt);
  shot.mesh.rotation.x += dt * 9;             // 自转，看着像在飞
  shot.mesh.rotation.y += dt * 7;
  shot.life -= dt;

  // ---- 命中：**线段扫掠**，不是"当前点距离" ----
  //   原来只判 `|p - 球心| < hitRadius`，这是**帧率相关**的：
  //     speed 26 m/s，30fps 单帧走 0.87 米（裕度 1.38x），
  //     20fps（dt 被 loop.maxDeltaSec 夹到 0.05）单帧走 1.30 米 > hitRadius 1.2 ⇒ 会直接穿过去。
  //   现在改成求"上一帧位置 → 这一帧位置"这条**线段**到球心的最短距离：
  //     不管一帧走多远，只要这段轨迹扫到球体就算命中，与帧率完全无关。
  //   t 夹在 [0,1] ⇒ 最近点落在线段内（球在行进方向前方 → t=1；
  //     已经擦过去 → t=0，退化成"起点距离"，等价于原来的判定）。
  if (enemy) {
    const cx = enemy.position.x;
    const cy = enemy.position.y + S.enemyCenterHeight;
    const cz = enemy.position.z;

    _seg.subVectors(p, _prevPos);
    _toCenter.set(cx - _prevPos.x, cy - _prevPos.y, cz - _prevPos.z);

    const len2 = _seg.lengthSq();
    // len2 为 0（dt=0 或速度为 0）时 t 取 0，退化为"起点到球心"的距离
    const t = len2 > 1e-12
      ? THREE.MathUtils.clamp(_toCenter.dot(_seg) / len2, 0, 1)
      : 0;

    const nx = _prevPos.x + _seg.x * t - cx;
    const ny = _prevPos.y + _seg.y * t - cy;
    const nz = _prevPos.z + _seg.z * t - cz;
    if (nx * nx + ny * ny + nz * nz <= S.hitRadius * S.hitRadius) {
      destroy();
      return true;
    }
  }

  if (shot.life <= 0) destroy();              // 超时未命中 ⇒ 消失
  return false;
}

function destroy() {
  if (!shot) return;
  if (shot.mesh.parent) shot.mesh.parent.remove(shot.mesh);
  shot = null;
}

/** 重开一局：清掉在飞的那颗 */
export function resetMelonShot() {
  destroy();
}
