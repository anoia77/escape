// ===================== 相机：只保留第一人称 =====================
// [改] 「Tab 切换第一/第三人称」已按要求取消，现在只有第一人称。
//   第三人称相机的整套代码（cameraThird、setCameraAspect 里的分支、position/lookAt 那段）
//   已一并删除，不留死代码。
//   config.camera 里的 third* 几个键暂时留着 —— 现在没人读它们，
//   但删了以后想恢复要多查一遍，先放着。

import * as THREE from 'three';
import { CONFIG } from './config.js';

const UP_AXIS = new THREE.Vector3(0, 1, 0);
const _headPos = new THREE.Vector3();
const _forward = new THREE.Vector3();

const aspect = window.innerWidth / window.innerHeight;

export const cameraFPV = new THREE.PerspectiveCamera(
  CONFIG.camera.fov, aspect, CONFIG.camera.near, CONFIG.camera.far
);

cameraFPV.rotation.order = 'YXZ';   // [修] 只设一次就够，不用每帧设

export function setCameraAspect(w, h) {
  cameraFPV.aspect = w / h;
  cameraFPV.updateProjectionMatrix();
}

/**
 * 更新第一人称相机并返回它（主循环直接拿去渲染）。
 * @param player 角色 Group（相机贴到它的位置 + 眼睛高度）
 * @param yaw    视角偏航
 * @param pitch  视角俯仰
 */
/**
 * 更新第一人称相机并返回它（主循环直接拿去渲染）。
 *
 * 【位置：固定，不跟任何骨骼】
 *   相机位置 = 角色位置 + 眼睛高度 + 沿视线前方平移 fpvForwardOffset。
 *   它只跟着**角色本身**移动/转向，不受骨骼动画影响 ⇒ 永远稳定。
 *
 *   📌 2026-10-14：按需求"取消相机绑定、固定相机位置"，原来的"挂头骨"分支
 *      （若 `player.userData.headBone` 存在就用头骨的世界变换定位）**已删除**，
 *      连它用到的三个临时量也一并清掉。删它的另一个原因：那条分支在"three 会删节点名里的 `.`"
 *      这个坑下根本走不到（`spine.006` 找不到），留着只会让人误以为它在工作。
 *
 * @param player 角色 Group（相机贴到它的位置 + 眼睛高度）
 * @param yaw    视角偏航
 * @param pitch  视角俯仰
 */
export function updateCamera({ player, yaw, pitch, headBound = false }) {
  const ud = player.userData || {};

  // ===================== 绑定模式（方案 A）=====================
  //  需求：
  //    · 相机是 spine006 的子级，世界位置在绑定时已固定
  //    · 鼠标**上下** → 转 spine006 ⇒ 相机绕着骨骼球心画弧，朝向也跟着上下
  //    · 鼠标**左右** → 转**角色**（player.rotation.y，在 player.js 里做）
  //      ⇒ 相机是骨骼子级，自然跟着角色一起转，**这里不能再叠 yaw**（否则双倍）
  //    · 所以相机自身的 rotation 是一个**固定补偿**，让它的 -Z 对准角色的"前方"
  if (headBound && ud.headBone) {
    const ratio = CONFIG.player.headFollowRatio ?? 1;
    // 上下：交给骨骼（骨骼每帧被 mixer 重写，这里 = 基线 + 鼠标俯仰）
    // 【Node 实测】这里要 **减** pitch：
    //   pitch>0（鼠标上移）时，骨骼绕 X 转负角才会后仰抬头；
    //   用 +pitch 会让朝向 Y 变负（低头），实测确认过。
    // 位置：绑定基准 + 米制偏移（除以骨骼缩放换算成局部单位）
    const o = CONFIG.player.cameraBoneOffset;
    if (o && ud.headLocalPos) {
      const inv = 1 / (ud.boneScale || 1);
      cameraFPV.position.set(
        ud.headLocalPos.x + (o.x || 0) * inv,
        ud.headLocalPos.y + (o.y || 0) * inv,
        ud.headLocalPos.z + (o.z || 0) * inv
      );
    }
    ud.headBone.rotation.x = (ud.headBaseRotX ?? 0) - pitch * ratio;
    // 相机自身：固定朝向补偿（不随鼠标变）
    cameraFPV.rotation.set(0, CONFIG.player.cameraBoneYaw ?? 0, 0, 'YXZ');
    return cameraFPV;
  }

  // ===================== 固定模式（原有逻辑）=====================

  // 眼睛高度**按模型总高算**（不写死）：player.glb 只有 0.998 米高，
  // 用 height × fpvEyeRatio 才落在真正的眼睛处；拿不到高度就用绝对值兜底。
  const eye = ud.height
    ? ud.height * (CONFIG.player.fpvEyeRatio ?? 0.88)
    : CONFIG.player.fpvEyeHeight;

  cameraFPV.position.copy(player.position);
  cameraFPV.position.y += eye;

  // [改] 相机跟随头骨的动画位移（按 headFollowBlend 混合）。
  //   2026-10-14 曾按要求删过这个分支（固定相机）；现在重新要跟随头的动画。
  const hb = ud.headBone;
  const blend = CONFIG.player.headFollowBlend ?? 0.5;
  if (hb && blend > 0) {
    hb.getWorldPosition(_headPos);
    // headBone 是 spine.006（脖子/头根），眼睛在它上方 headToEyeY 米
    // （player.js 创建时按实际骨骼位置算好的）。
    _headPos.y += (ud.headToEyeY ?? 0);
    cameraFPV.position.lerp(_headPos, blend);
  }

  // 沿**视线前方**平移 fpvForwardOffset 米（正值 = 往脸前，负值 = 往后脑）。
  _forward.set(0, 0, -1).applyAxisAngle(UP_AXIS, yaw);
  cameraFPV.position.addScaledVector(_forward, CONFIG.player.fpvForwardOffset);

  cameraFPV.rotation.y = yaw;
  cameraFPV.rotation.x = pitch;
  return cameraFPV;
}
