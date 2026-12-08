// ===================== 联机：月城柳的落雷瞄准 =====================
//
// 需求（仅联机模式）：
//   · 点 E 进入瞄准
//   · 地面出现以月城柳为圆心、半径 10 米的白圈（只有操作者能看到）
//   · 转动视角时，视线中心落到地面的位置出现一根小光柱
//   · 左键 → 在光柱处释放落雷
//   · 右键 → 和单机一样按"自动落点"释放
//   · 再点 E → 退出瞄准
//
// 全部对象都是 MeshBasicMaterial + depthWrite=false，不参与光照，
// 且只在瞄准时 visible，不影响单机（单机根本不调用这里）。

import * as THREE from 'three';

// 专用渲染层：只有月城柳自己的相机会启用这一层，
// 俯视小窗 / 其他角色的相机都看不到 —— 对应"仅操作者可见"。
export const AIM_LAYER = 1;

const RING_RADIUS = 20;      // 白圈半径（米）— [改] 10 → 20，手动释放范围放大一倍
const RING_WIDTH = 0.14;     // 圈线宽
const BEAM_RADIUS = 0.09;
const BEAM_HEIGHT = 26;

let sceneRef = null;
let ring = null;
let ringMat = null;
let beam = null;
let beamMat = null;

let active = false;

function build(scene) {
  if (sceneRef) return;

  // ---- 白圈（平贴地面）----
  const ringGeo = new THREE.RingGeometry(RING_RADIUS - RING_WIDTH, RING_RADIUS, 96);
  ringGeo.rotateX(-Math.PI / 2);
  ringMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.5,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false            // 始终可见，不被地形挡住
  });
  ring = new THREE.Mesh(ringGeo, ringMat);
  ring.visible = false;
  ring.renderOrder = 999;
  ring.layers.set(AIM_LAYER);   // 只属于瞄准层
  scene.add(ring);

  // ---- 落点光柱 ----
  const beamGeo = new THREE.CylinderGeometry(BEAM_RADIUS, BEAM_RADIUS, BEAM_HEIGHT, 10, 1, true);
  beamGeo.translate(0, BEAM_HEIGHT / 2, 0);   // 底部对齐原点
  beamMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.32,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false
  });
  beam = new THREE.Mesh(beamGeo, beamMat);
  beam.visible = false;
  beam.renderOrder = 999;
  beam.layers.set(AIM_LAYER);   // 只属于瞄准层
  scene.add(beam);

  sceneRef = scene;
  console.log('[瞄准] 白圈半径', RING_RADIUS, '米');
}

export function initAim(scene) {
  build(scene);
}

export function setAimActive(on) {
  active = !!on;
  if (!active) {
    if (ring) ring.visible = false;
    if (beam) beam.visible = false;
  }
}

export function isAimActive() {
  return active;
}

const _dir = new THREE.Vector3();
const _p = new THREE.Vector3();

/**
 * 每帧更新。
 * @param {THREE.Camera} camera
 * @param {{x:number,z:number}} center 圆心（月城柳位置）
 * @param {(x:number,z:number)=>number} groundY 地形高度函数
 * @returns {THREE.Vector3|null} 当前瞄准点（地面上的点），不在范围内返回 null
 */
export function updateAim(camera, center, groundY) {
  if (!active || !ring) return null;

  // 白圈跟着月城柳
  const cy = groundY(center.x, center.z);
  ring.position.set(center.x, cy + 0.06, center.z);
  ring.visible = true;

  // 视线方向
  _dir.set(0, 0, -1).applyQuaternion(camera.quaternion);

  // 从相机沿视线步进，找与地面的交点（比 Raycaster 便宜，也不用管地面是哪个 mesh）
  let hit = null;
  for (let t = 0.5; t < 120; t += 0.4) {
    _p.copy(camera.position).addScaledVector(_dir, t);
    const gy = groundY(_p.x, _p.z);
    if (_p.y <= gy + 0.15) {
      hit = new THREE.Vector3(_p.x, gy, _p.z);
      break;
    }
  }

  if (!hit) {
    beam.visible = false;
    return null;
  }

  // 超出白圈 → 光柱不显示，也不能在这里落雷
  const dx = hit.x - center.x;
  const dz = hit.z - center.z;
  if (Math.hypot(dx, dz) > RING_RADIUS) {
    beam.visible = false;
    return null;
  }

  beam.position.set(hit.x, hit.y, hit.z);
  beam.visible = true;
  return hit;
}

/** 退出瞄准时清理 */
export function disposeAim() {
  if (ring) { sceneRef.remove(ring); ring.geometry.dispose(); ringMat.dispose(); ring = null; }
  if (beam) { sceneRef.remove(beam); beam.geometry.dispose(); beamMat.dispose(); beam = null; }
  sceneRef = null;
  active = false;
}
