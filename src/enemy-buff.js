// ===================== 困难模式：敌人随机增益 =====================
//
// 开局从三个增益里随机抽一个，概率相等：
//   'speed'  移动速度 +5%
//   'immune' 免疫撞碎障碍物带来的减速
//   'arc'    获得电弧技能（自动释放）
//
// 只在困难模式生效 —— 判断依据是 CONFIG.difficulty.preset.hard.enemyBuff.enabled
// （难度预设里早就有这个占位键，这里直接读）。

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const BUFF_IDS = ['speed', 'immune', 'arc'];

/** 电弧抖动的最大高度（米）。原来读 arc.wallH，墙删掉后改成常量。 */
const ARC_HEIGHT = 0.62;

/** 给 HUD / 调试用的中文名 */
export const BUFF_LABELS = {
  speed: '迅捷（+10% 移速）',
  immune: '无畏（免疫障碍减速）',
  arc: '电弧（20s 冷却）'
};

// ---------------------------------------------------------------- 电弧状态

const arc = {
  phase: 'idle',          // idle | telegraph | travel | cooldown
  timer: 0,               // 当前阶段剩余时间（telegraph 用它；travel 用 traveled）
  cooldown: 0,            // 冷却剩余
  origin: new THREE.Vector3(),
  dir: new THREE.Vector3(0, 0, 1),
  traveled: 0,            // 已前进的距离
  group: null,            // 挂在场景里的渲染组
  telegraphMesh: null,    // 预警长条
  boltMesh: null,         // 电弧本体
  hit: false              // 本次是否已经命中过（一发只命中一次）
};

const _v = new THREE.Vector3();

// ---------------------------------------------------------------- 渲染物

function ensureMeshes(scene) {
  const A = CONFIG.enemyBuff.arc;

  if (!arc.group) {
    arc.group = new THREE.Group();
    arc.group.visible = false;

    // 地面预警条：整条路径（range × width），半透明
    const tGeo = new THREE.PlaneGeometry(A.range, A.width);
    tGeo.rotateX(-Math.PI / 2);
    // 让长边沿着 +Z（后面的旋转统一按 dir 处理）
    tGeo.rotateY(Math.PI / 2);
    arc.telegraphMesh = new THREE.Mesh(
      tGeo,
      new THREE.MeshBasicMaterial({
        color: A.color,
        transparent: true,
        opacity: A.telegraphAlpha,
        depthWrite: false,
        side: THREE.DoubleSide
      })
    );

    // 电弧本体：length × width
    const bGeo = new THREE.PlaneGeometry(A.length, A.width);
    bGeo.rotateX(-Math.PI / 2);
    bGeo.rotateY(Math.PI / 2);
    arc.boltMesh = new THREE.Mesh(
      bGeo,
      new THREE.MeshBasicMaterial({
        color: A.color,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending
      })
    );

    // ---- 立体部分 ----
    //   1) 竖直电墙：提供高度和体积（高度已减半到 0.75）
    //   2) 3 根细柱：模拟电弧束，不再是单独一根
    //   3) 抖动折线：真电弧是歪的，这里每帧重算顶点



    // 抖动折线：主弧 17 点 + 4 条分叉
    //   ⚠️ 必须用 Line2 而不是 THREE.Line —— 后者的 linewidth 在绝大多数平台上被强制成 1px，
    //      画出来是根细线，完全做不出参考图那种"有粗细、带辉光"的电弧。
    arc.boltLines = [];
    const SEG = 17;
    for (let k = 0; k < 5; k++) {
      const pts = k === 0 ? SEG : 6;
      const arr = new Float32Array(pts * 3);
      const geo = new LineGeometry();
      geo.setPositions(arr);

      const mat = new LineMaterial({
        color: k === 0 ? 0xffffff : A.color,
        linewidth: k === 0 ? 0.018 : 0.009,  // [改] 再细 3 倍
        worldUnits: true,
        transparent: true,
        opacity: k === 0 ? 1.0 : 0.72,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        resolution: new THREE.Vector2(window.innerWidth, window.innerHeight)
      });

      const line = new Line2(geo, mat);
      line.computeLineDistances();
      line.userData.baseOpacity = mat.opacity;
      line.userData.arr = arr;
      line.userData.pts = pts;
      arc.boltLines.push(line);
    }


    arc.group.add(arc.telegraphMesh);
    arc.group.add(arc.boltMesh);
    for (const l of arc.boltLines) arc.group.add(l);
    scene.add(arc.group);
  } else if (arc.group.parent !== scene) {
    scene.add(arc.group);
  }
}

/** 把立体件（竖直墙 / 柱芯）摆到 origin 沿 dir 的位置，y 是离地高度 */
function placeBeam(mesh, origin, dir, offsetAlong, length, y) {
  const cx = origin.x + dir.x * (offsetAlong + length / 2);
  const cz = origin.z + dir.z * (offsetAlong + length / 2);
  mesh.position.set(cx, y, cz);
  mesh.rotation.y = Math.atan2(dir.x, dir.z);
}

/**
 * 每帧重算电弧折线的顶点。
 * 主弧 9 个点沿路径分布，每个点随机上下抖动 + 横向偏移；
 * 后两根是分叉，从主弧的 1/3、2/3 处向外斜伸。
 */
function updateBoltLines(a, A) {
  const off = a.traveled - A.length;
  const px = -a.dir.z, pz = a.dir.x;      // 垂直方向（横向）
  const segLen = A.length / 8;

  for (let k = 0; k < a.boltLines.length; k++) {
    const line = a.boltLines[k];
    const arr = line.userData.arr;
    const n = line.userData.pts;

    for (let i = 0; i < n; i++) {
      const t = n > 1 ? i / (n - 1) : 0;
      let along = off + A.length * t;

      // 首尾收缩：sin(πt) 在两端为 0、中间为 1
      //   两端的抖动幅度收到 0（贴回中轴），中间保持最大 —— 视觉上形成"中间胖、两头尖"的电弧
      const taper = Math.sin(Math.PI * t);

      let lat = (Math.random() - 0.5) * 0.22 * taper;
      let up = 0.08 + Math.random() * ARC_HEIGHT * taper;

      if (k > 0) {
        // 4 条分叉：起点分散在 0.22 / 0.42 / 0.62 / 0.8 处，左右交替
        const bases = [0.22, 0.42, 0.62, 0.8];
        const base = bases[k - 1];
        const side = k % 2 === 1 ? 1 : -1;
        along = off + A.length * (base + t * 0.32);
        lat += side * t * (0.55 + 0.3 * Math.random()) * taper;
        up += t * 0.22 * taper;
      }

      arr[i * 3]     = a.origin.x + a.dir.x * along + px * lat;
      arr[i * 3 + 1] = up;
      arr[i * 3 + 2] = a.origin.z + a.dir.z * along + pz * lat;
    }
    line.geometry.setPositions(arr);
  }

  // LineMaterial 的 resolution 必须跟画布一致，否则线宽会变形
  const w = window.innerWidth, h = window.innerHeight;
  for (const l of a.boltLines) {
    if (l.material.resolution.x !== w || l.material.resolution.y !== h) {
      l.material.resolution.set(w, h);
    }
  }
}

/** 把一条贴地长条摆到 origin 沿 dir 的位置 */
function placeStrip(mesh, origin, dir, offsetAlong, length) {
  mesh.position.set(
    origin.x + dir.x * offsetAlong,
    0.02,
    origin.z + dir.z * offsetAlong
  );
  mesh.rotation.y = Math.atan2(dir.x, dir.z);
  // 长条的中点在 off+len/2 处
  mesh.position.addScaledVector(dir, length / 2);
}

// ---------------------------------------------------------------- 对外接口

/**
 * 开局抽增益。只有困难模式会抽到东西。
 * @param {THREE.Object3D} enemy
 * @returns {string|null} 'speed' | 'immune' | 'arc' | null
 */
export function rollEnemyBuff(enemy) {
  const ud = enemy.userData;
  ud.buffId = null;
  ud.buffSpeedMul = 1;
  ud.buffImmuneSlow = false;

  const D = CONFIG.difficulty.preset[CONFIG.difficulty.current];
  const allow = CONFIG.enemyBuff.enabled !== false && D?.enemyBuff?.enabled === true;
  if (!allow) return null;

  const id = BUFF_IDS[Math.floor(Math.random() * BUFF_IDS.length)];
  ud.buffId = id;

  if (id === 'speed') ud.buffSpeedMul = CONFIG.enemyBuff.speedMul;
  else if (id === 'immune') ud.buffImmuneSlow = true;
  // 'arc' 由 updateEnemyBuff 接管

  console.log(`[敌人增益] 本局：${BUFF_LABELS[id]}`);
  return id;
}

/** 重置时清干净（含场景里的电弧） */
export function resetEnemyBuff() {
  arc.phase = 'idle';
  arc.timer = 0;
  arc.cooldown = 0;
  arc.traveled = 0;
  arc.hit = false;
  if (arc.group) {
    arc.group.visible = false;
    if (arc.group.parent) arc.group.parent.remove(arc.group);
    arc.group = null;
    arc.telegraphMesh = null;
    arc.boltMesh = null;
    arc.boltLines = [];
  }
}

/**
 * 每帧更新。只有拿到 'arc' 的敌人才会放电。
 * @param {number} dt
 * @param {THREE.Object3D} enemy
 * @param {THREE.Object3D} player
 * @param {THREE.Scene} scene
 * @param {(mul:number, sec:number)=>void} onHit 命中回调（给玩家挂减速）
 */
/**
 * @param {boolean} auto 是否允许冷却好了自动发射。
 *   单机 true（困难模式自动电弧）；联机 false —— 只由玩家按 C 手动释放。
 */
export function updateEnemyBuff(dt, enemy, player, scene, onHit, auto = true) {
  if (!enemy || enemy.userData.buffId !== 'arc') return;

  const A = CONFIG.enemyBuff.arc;

  // ---- 冷却 ----
  if (arc.cooldown > 0) arc.cooldown = Math.max(0, arc.cooldown - dt);

  switch (arc.phase) {
    case 'idle': {
      if (!auto) break;               // 手动模式：永远不自动起手
      if (arc.cooldown > 0) break;
      // 朝玩家的水平方向发射
      _v.subVectors(player.position, enemy.position);
      _v.y = 0;
      if (_v.lengthSq() < 1e-4) break;   // 贴脸，不发射
      _v.normalize();

      arc.origin.copy(enemy.position);
      arc.origin.y = 0;
      arc.dir.copy(_v);
      arc.traveled = 0;
      arc.hit = false;
      arc.timer = A.telegraphSec;
      arc.phase = 'telegraph';

      ensureMeshes(scene);
      arc.group.visible = true;
      // 预警条：从起点铺满整条路径
      placeStrip(arc.telegraphMesh, arc.origin, arc.dir, 0, A.range);
      arc.telegraphMesh.material.opacity = A.telegraphAlpha;
      arc.boltMesh.visible = false;
      arc.boltLines.forEach((l) => (l.visible = false));
      break;
    }

    case 'telegraph': {
      arc.timer -= dt;
      // 预警闪烁：越接近发射越亮
      const k = 1 - Math.max(0, arc.timer) / A.telegraphSec;
      arc.telegraphMesh.material.opacity = A.telegraphAlpha * (0.5 + 0.8 * k);
      if (arc.timer <= 0) {
        arc.phase = 'travel';
        arc.boltMesh.visible = true;
        arc.boltLines.forEach((l) => (l.visible = true));
      }
      break;
    }

    case 'travel': {
      arc.traveled += A.speed * dt;

      // 电弧本体跟着走
      const off = arc.traveled - A.length;
      placeStrip(arc.boltMesh, arc.origin, arc.dir, off, A.length);



      // 整体闪烁：每帧随机亮度，模拟电弧不稳
      const flick = 0.75 + Math.random() * 0.35;
      arc.boltMesh.material.opacity = 0.95 * flick;
      for (const l of arc.boltLines) l.material.opacity = l.userData.baseOpacity * flick;

      // 抖动折线：每帧重算顶点，模拟电弧不稳
      updateBoltLines(arc, A);

      // 命中判定：玩家在 [traveled-length, traveled] 区间、横向不超过 width/2
      if (!arc.hit) {
        _v.set(player.position.x - arc.origin.x, 0, player.position.z - arc.origin.z);
        const along = _v.dot(arc.dir);
        const lateral = Math.abs(_v.x * -arc.dir.z + _v.z * arc.dir.x);
        if (along >= arc.traveled - A.length && along <= arc.traveled && lateral <= A.width * 0.5) {
          arc.hit = true;
          if (onHit) onHit(1 - A.slowAmount, A.slowDurationSec);
        }
      }

      if (arc.traveled >= A.range) {
        arc.phase = 'cooldown';
        arc.cooldown = A.cooldownSec;
        arc.group.visible = false;
      }
      break;
    }

    default:
      arc.phase = 'idle';
      break;
  }
}

/**
 * [联机] 手动释放电弧：朝 `dir` 方向立刻起手（跳过冷却检查）。
 * @param {THREE.Object3D} enemy 施法者（月城柳）
 * @param {THREE.Vector3} dir 水平方向（会被归一化，y 分量忽略）
 * @param {THREE.Scene} scene
 * @returns {boolean} 是否成功（正在释放中返回 false）
 */
export function forceArc(enemy, dir, scene) {
  if (!enemy || !scene) return false;
  if (arc.phase !== 'idle') return false;
  if (!dir || (Math.abs(dir.x) < 1e-5 && Math.abs(dir.z) < 1e-5)) return false;

  const A = CONFIG.enemyBuff.arc;

  _v.set(dir.x, 0, dir.z).normalize();
  arc.origin.copy(enemy.position);
  arc.origin.y = 0;
  arc.dir.copy(_v);
  arc.traveled = 0;
  arc.hit = false;
  arc.timer = A.telegraphSec;
  arc.phase = 'telegraph';

  ensureMeshes(scene);
  arc.group.visible = true;
  placeStrip(arc.telegraphMesh, arc.origin, arc.dir, 0, A.range);
  arc.telegraphMesh.material.opacity = A.telegraphAlpha;
  arc.boltMesh.visible = false;
  arc.boltLines.forEach((l) => (l.visible = false));

  arc.cooldown = 0;
  console.log('[联机] 月城柳释放电弧');
  return true;
}

/** 调试/UI 用：当前电弧处于什么阶段 */
export function getArcState() {
  return { phase: arc.phase, cooldown: arc.cooldown };
}
