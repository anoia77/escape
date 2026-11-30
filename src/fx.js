// ===================== 碎裂特效 =====================
// 障碍物被撞碎时炸出一把碎片：向外飞散 + 受重力 + 落地轻弹 + 旋转淡出。
// 纯视觉，不参与任何碰撞。以后做"拾取蜜瓜"之类的反馈也可以复用这里的思路。

import * as THREE from 'three';
import { CONFIG } from './config.js';

const GEO = new THREE.BoxGeometry(CONFIG.fx.debrisSize, CONFIG.fx.debrisSize, CONFIG.fx.debrisSize);
// 比障碍物本体亮一点，看起来像"新断面"
const MAT = new THREE.MeshLambertMaterial({ color: 0xd97706 });

/** @type {{mesh: THREE.Mesh, vx:number, vy:number, vz:number, spinX:number, spinY:number, life:number, total:number, baseScale:number}[]} */
const pieces = [];

export function burstDebris(scene, x, y, z) {
  const F = CONFIG.fx;

  for (let i = 0; i < F.debrisCount; i++) {
    const mesh = new THREE.Mesh(GEO, MAT);
    mesh.position.set(
      x + (Math.random() - 0.5) * 1.6,
      y + (Math.random() - 0.5) * 0.6,
      z + (Math.random() - 0.5) * 1.2
    );

    const baseScale = 0.5 + Math.random() * 1.1;
    mesh.scale.setScalar(baseScale);
    mesh.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    mesh.castShadow = true;
    scene.add(mesh);

    const total = F.debrisLifeSec * (0.75 + Math.random() * 0.5);
    pieces.push({
      mesh,
      vx: (Math.random() - 0.5) * F.debrisSpread,
      vy: F.debrisUpward * (0.45 + Math.random() * 0.9),
      vz: (Math.random() - 0.5) * F.debrisSpread,
      spinX: (Math.random() - 0.5) * 16,
      spinY: (Math.random() - 0.5) * 16,
      life: total,
      total,
      baseScale
    });
  }
}

export function updateEffects(dt, scene) {
  const F = CONFIG.fx;
  const floor = F.debrisSize * 0.5;

  for (let i = pieces.length - 1; i >= 0; i--) {
    const p = pieces[i];
    p.life -= dt;

    if (p.life <= 0) {
      scene.remove(p.mesh);
      pieces.splice(i, 1);
      continue;
    }

    p.vy -= F.debrisGravity * dt;
    p.mesh.position.x += p.vx * dt;
    p.mesh.position.y += p.vy * dt;
    p.mesh.position.z += p.vz * dt;

    // 落地轻弹一下，比直接穿到地下自然
    if (p.mesh.position.y < floor) {
      p.mesh.position.y = floor;
      p.vy *= -0.35;
      p.vx *= 0.7;
      p.vz *= 0.7;
    }

    p.mesh.rotation.x += p.spinX * dt;
    p.mesh.rotation.y += p.spinY * dt;

    // 越接近消失越小
    p.mesh.scale.setScalar(p.baseScale * Math.max(0.001, p.life / p.total));
  }
}

/** 重开一局时清干净，免得残留上一局的碎片 */
export function clearEffects(scene) {
  pieces.forEach((p) => scene.remove(p.mesh));
  pieces.length = 0;
}

export function activeDebrisCount() {
  return pieces.length;
}
