// ===================== 额外主动技能（G 键）=====================
// 目前只有「冻结」。后续 9（时停）/ 10（路障）也走这里。
//
// 规则（见《增益系统-需求书.md》7 条）：
//   · 一次性技能：用掉就消失
//   · 下次抽取增益前还没用 → 自动移除（由 gain.js 的 clearPendings 管，这里只管队列）
//   · 多个技能时，图标从上往下排，G 键**先用最上面那个**
//
// ⚠️ 这个文件**不 import main.js**（避免循环），所有外部依赖通过 ctx 传进来。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { getTimedEffectRemain } from './gain.js';
import { startTimeStop, abortTimeStop, isTimeStopped as tsActive } from './timestop.js';
import { spawnTempObstacle } from './obstacles.js';
import * as net from './net.js';

// ---------------------------------------------------------------- 队列
// [{ id: 'freeze', charges: 1 }]
const queue = [];
let rev = 0;

// [联机] 冷却配置：时间停止 70s / 冰锥冻结 70s / 临时障碍 35s（最多存 3 个）
const EXT_CD = { timeStop: 70, freeze: 70, block3: 35 };
const EXT_MAX_CHARGES = { block3: 3 };

// 单机和联机的技能机制不同：
//   · 单机：抽取给 N 次，用光移除；下次抽取前没用掉也移除（超过就不在队列里）
//   · 联机：1 次 + 冷却回充（时停/冰锥 70s，临时障碍 35s 最多存 3 个）
// 由 main.js 在 resetGame 时按 state.onlineMode 同步调用 setExtOnlineMode()。
let onlineMode = false;

export function setExtOnlineMode(v) {
  const next = !!v;
  if (next === onlineMode) return;
  onlineMode = next;
  // 模式变了 → 已有的充能数据不能混用，直接重置队列
  //  （换模式一定发生在开局，队列本来也会被清）
  rev++;
}   // 队列版本号：每次变化 +1，UI 靠它判断要不要重绘
// [新] 当前选中的技能下标（X 键轮换）。默认 0 = 最上面那个。
let selectedIdx = 0;

/** 清空（新一局 / 新一轮抽取） */
export function resetExtSkills() {
  const had = queue.length > 0;
  queue.length = 0;
  selectedIdx = 0;
  // ⚠️ 必须 rev++ —— 否则 ui.js 的 renderExtBar 认为"没变化"不重绘，
  //   抽取前清空队列后，旧的技能图标会**残留在屏幕上**（点了也放不出技能）。
  if (had) rev++;
  abortTimeStop();
  for (const p of projectiles) disposeProjectile(p);
  projectiles.length = 0;
}

/**
 * 加一个技能。同 id 累加次数，位置保持在原处（不重复占格）。
 * @param {string} id
 * @param {number} charges
 */
export function pushExtSkill(id, charges = 1) {
  const ex = queue.find((q) => q.id === id);
  if (ex) {
    ex.charges = Math.min(ex.maxCharges || charges, ex.charges + charges);
  } else {
    if (onlineMode) {
      queue.push({
        id,
        charges: Math.min(charges, EXT_MAX_CHARGES[id] || 1),
        maxCharges: EXT_MAX_CHARGES[id] || 1,
        cd: 0,
        cdMax: EXT_CD[id] || 0
      });
    } else {
      // 单机：抽取给几次就是几次，不设冷却
      queue.push({ id, charges, maxCharges: charges, cd: 0, cdMax: 0 });
    }
  }
  // 只拿到**一个**技能时自动选中它；否则保持原选择
  if (queue.length === 1) selectedIdx = 0;
  if (selectedIdx >= queue.length) selectedIdx = 0;
  rev++;   // ⚠️ 必须自增，否则 ui.js 的 renderExtBar 认为"没变化"不重绘（图标不出现）
}

/** [新] X 键：从上往下轮换选中的技能 */
export function cycleExtSkill() {
  if (queue.length <= 1) return;
  selectedIdx = (selectedIdx + 1) % queue.length;
  rev++;
  console.log('[额外技能] 切换到', queue[selectedIdx].id, `(${selectedIdx + 1}/${queue.length})`);
}

/** 当前选中的下标（UI 用来加发光） */
export function getExtSkillSelected() {
  return selectedIdx;
}

/** 当前队列（UI 画图标用） */
export function isExtOnlineMode() {
  return onlineMode;
}

export function getExtSkills() {
  return queue.slice();
}

/** queue 变化时自增，UI 靠它判断要不要重绘 */
export function getExtSkillsRev() {
  return rev;
}

// ---------------------------------------------------------------- 冰锥
const projectiles = [];
let sceneRef = null;
const _dir = new THREE.Vector3();
const _wq = new THREE.Quaternion();   // 相机世界四元数（复用以免每帧分配）
const _right = new THREE.Vector3();

// 增益 9「时停」：**逻辑状态在 timestop.js**（扩散球），
// 而 HUD 倒计时用 gain.js 的 effects —— 两者用同一个持续秒数，不会脱节。
/** 当前是否处于时停（全局开关） */
export function isTimeStopped() {
  return tsActive();
}
/** 剩余时停秒数 */
export function getTimeStopRemain() {
  return getTimedEffectRemain('timeStop');
}

/** 由 main.js 注入场景，才能把冰锥加进去 */
export function bindExtSkillScene(scene) {
  sceneRef = scene;
}

const ICE_MAT = new THREE.MeshStandardMaterial({
  color: 0xbfe9ff, emissive: 0x2f6d8f, emissiveIntensity: 0.9,
  transparent: true, opacity: 0.85, roughness: 0.15, metalness: 0.1
});
const ICE_GEO = new THREE.ConeGeometry(0.22, 1.5, 8);

function spawnIceCone(pos, angle) {
  if (!sceneRef) return;
  const mesh = new THREE.Mesh(ICE_GEO, ICE_MAT);
  mesh.position.copy(pos);
  // 圆锥默认朝 +Y，转成朝 +Z，再按玩家朝向绕 Y 旋
  // 圆锥默认朝 +Y，先转成朝 +Z（绕 X 转 90°），再按朝向绕 Y 转
  mesh.rotation.order = 'YXZ';
  mesh.rotation.set(Math.PI / 2, angle, 0);
  sceneRef.add(mesh);
  projectiles.push({
    mesh,
    dir: new THREE.Vector3(Math.sin(angle), 0, Math.cos(angle)),
    traveled: 0,
    life: 0,
    hit: false
  });
}

function disposeProjectile(p) {
  if (!p || !p.mesh) return;
  sceneRef?.remove(p.mesh);
  // 几何和材质是共享的，不 dispose
}

// ---------------------------------------------------------------- 调用
/**
 * 使用队列最上方的技能。
 * @param {object} ctx { player, enemy, camera, onFreezeEnemy(fn) }
 * @returns {string|null} 用掉的技能 id，没有可用的返回 null
 */
export function castExtSkill(ctx) {
  if (!queue.length) return null;
  // 用**当前选中**的那个（X 键可轮换）
  if (selectedIdx >= queue.length) selectedIdx = 0;
  const cur = queue[selectedIdx];
  if (!cur) return null;

  if (onlineMode) {
    // 联机：冷却中放不出来
    if ((cur.cd || 0) > 0) {
      console.log(`[额外技能] ${cur.id} 冷却中（${cur.cd.toFixed(1)}s）`);
      return null;
    }
  } else if (cur.charges <= 0) {
    return null;   // 单机：没次数了
  }

  const ok = castById(cur.id, ctx);
  if (!ok) return null;

  cur.charges -= 1;

  if (onlineMode) {
    // 联机：开始冷却，充能 0 也保留在队列里（等回充）
    cur.cd = cur.cdMax || 0;
    if (cur.charges <= 0) cur.charges = 0;
  } else if (cur.charges <= 0) {
    // 单机：用光就从队列移除，下次抽取重新来
    queue.splice(selectedIdx, 1);
    if (selectedIdx >= queue.length) selectedIdx = 0;
  }
  rev++;
  return cur.id;
}

function castById(id, ctx) {
  const G = CONFIG.gain;
  if (id === 'freeze') {
    const { player } = ctx;
    if (!player || !sceneRef) return false;
    // 从玩家胸口高度、正前方一点发射
    const angle = player.rotation.y;
    const p = new THREE.Vector3(
      player.position.x + Math.sin(angle) * 0.7,
      player.position.y + 1.0,
      player.position.z + Math.cos(angle) * 0.7
    );
    spawnIceCone(p, angle);
    console.log('[冻结] 发射冰锥，朝向', (angle * 180 / Math.PI).toFixed(0) + '°');
    // [联机] 广播：让所有玩家看到这颗冰球，并在命中时冻结追捕者
    if (net.isLobbyConnected()) {
      net.sendAction('iceCone', { x: p.x, y: p.y, z: p.z, angle });
    }
    return true;
  }
  if (id === 'timeStop') {
    // ① 启动扩散球（视觉 + 空间范围判定）
    const p = ctx.player;
    if (p) startTimeStop(p.position, G.timeStopSec);
    // ② HUD 不在这里写 —— 要等 0.5 秒（见 timestop.js 的 consumeHudStart），
    //    main.js 每帧检查，到点才注入 effects。
    console.log('[时停] 时间停止 ' + G.timeStopSec + ' 秒（HUD 0.5 秒后开始计 3）');
    // [联机] 广播：对方也要被时间停止
    if (net.isLobbyConnected()) {
      const pp = ctx.player ? ctx.player.position : null;
      net.sendAction('timeStop', {
        sec: G.timeStopSec,
        x: pp ? +pp.x.toFixed(2) : null,
        y: pp ? +(pp.y + 1).toFixed(2) : null,
        z: pp ? +pp.z.toFixed(2) : null
      });
    }
    return true;
  }
  if (id === 'block3') {
    const { player, camera } = ctx;
    if (!player || !camera || !sceneRef) return false;

    // ⚠️ 必须用 getWorldQuaternion，不能用 camera.quaternion。
    //   相机被 bindCameraToHead() 用 bone.add(camera) 挂到了头骨 spine006 上，
    //   所以 camera.quaternion 是**相对骨骼**的局部旋转；骨骼自身还有旋转和缩放，
    //   拿局部四元数去 applyQuaternion 得到的是骨骼局部空间的方向 → 出来是歪的。
    camera.getWorldQuaternion(_wq);
    _dir.set(0, 0, -1).applyQuaternion(_wq);
    _dir.y = 0;                       // 只取水平分量（忽略抬头/低头）
    if (_dir.lengthSq() < 1e-6) _dir.set(0, 0, -1);
    _dir.normalize();

    // 需求：**在角色前方 1.5 米处生成 1 个**，大小是地图障碍物的 1/2
    const DIST = 1.5;
    const SCALE = 0.5;
    const x = player.position.x + _dir.x * DIST;
    const z = player.position.z + _dir.z * DIST;

    // [改] 障碍物朝向 = 相机朝向 + 90°（长边**垂直**于前进方向，像一堵墙横在面前）
    //   BoxGeometry(W,H,L) 的长边 W 沿局部 X；rotY=0 时长边贴世界 X。
    //   three 的 rotation.y 会把局部 +X 转到 (cosθ, -sinθ)（右手系，绕 +Y 逆时针）：
    //     要让它等于 (dx, dz) ⇒ cosθ=dx, sinθ=-dz ⇒ θ = atan2(-dz, dx)
    //   ⚠️ 写成 atan2(dz, dx) 时，90°/270° 看着没问题（盒子对称），
    //     但斜向（比如朝 45°）长边会跑偏 —— 实测踩过。
    //   末尾 +90° 是需求：长边**垂直于**前进方向，摆成一堵横在面前的墙。
    const rotY = Math.atan2(-_dir.z, _dir.x) + Math.PI / 2;
    const ok = spawnTempObstacle(sceneRef, x, z, G.blockLifeSec, SCALE, rotY);
    if (ok) {
      console.log('[障碍物] 生成 1 个（前方 ' + DIST + 'm，朝向 ' + (rotY * 180 / Math.PI).toFixed(0) + '°，1/2 尺寸，存活 ' + G.blockLifeSec + 's）');
      // [联机] 广播：所有人看到同一堵墙
      if (net.isLobbyConnected()) {
        net.sendAction('tempBlock', { x, z, rotY, life: G.blockLifeSec });
      }
    }
    return ok;
  }
  return false;
}

// ---------------------------------------------------------------- 每帧
/**
 * @param {number} dt
 * @param {object} ctx { enemy, onHitEnemy(target) }
 */
export function updateExtSkills(dt, ctx = {}) {
  const G = CONFIG.gain;

  // [联机] 冷却递减 + 回充（单机不做）
  if (!onlineMode) {
    // 单机：不跑冷却，直接进后面的技能更新
  } else for (const q of queue) {
    if (!q.cdMax) continue;
    const max = q.maxCharges || 1;
    if (q.charges >= max) {
      q.cd = 0;                     // 满了就不再转冷却
      continue;
    }
    if (q.cd > 0) {
      q.cd = Math.max(0, q.cd - dt);
      if (q.cd === 0) {
        q.charges = Math.min(max, q.charges + 1);
        rev++;
        // 还差几个才能满 → 继续下一轮充能
        if (q.charges < max) q.cd = q.cdMax;
      }
    }
  }

  for (let i = projectiles.length - 1; i >= 0; i--) {
    const p = projectiles[i];
    p.life += dt;

    if (!p.hit) {
      const step = G.freezeSpeed * dt;
      p.mesh.position.addScaledVector(p.dir, step);
      p.traveled += step;

      // 命中判定：和敌人水平距离
      const e = ctx.enemy;
      if (e) {
        const dx = e.position.x - p.mesh.position.x;
        const dz = e.position.z - p.mesh.position.z;
        const dy = Math.abs(e.position.y + 0.9 - p.mesh.position.y);
        if (Math.sqrt(dx * dx + dz * dz) <= G.freezeRadius && dy < 1.6) {
          p.hit = true;
          ctx.onHitEnemy?.(e);
          console.log('[冻结] 命中敌人');
        }
      }

      // 飞太远 / 飞太久 → 消失
      if (p.traveled >= G.freezeRange || p.life > 2) {
        p.hit = true;
      }
    } else {
      // 命中或超程后停留 0.15 秒再销毁
      if (p.life > 0.15) {
        disposeProjectile(p);
        projectiles.splice(i, 1);
      }
    }
  }
}

/** 调试用：当前有没有冰锥在飞 */
/** [联机] 远端释放的冰锥：在本地也生成一颗（视觉同步），命中判定照常走 */
export function spawnRemoteIceCone(x, y, z, angle) {
  if (!sceneRef) return;
  spawnIceCone(new THREE.Vector3(x, y, z), angle);
}

/** [联机] 远端释放的临时障碍 */
export function spawnRemoteBlock(x, z, rotY, lifeSec) {
  return spawnTempObstacle(sceneRef, x, z, lifeSec, 0.5, rotY);
}

export function getProjectileCount() {
  return projectiles.length;
}
