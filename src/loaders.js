// ===================== 模型加载 =====================
// 负责：加载 glb、模型归一化、加载失败时的兜底几何体。
//
// 【命名说明】这个文件叫 loaders.js 而不是 assets.js，
// 是为了避开项目里已经存在的 src/assets/ 目录，防止同名混淆。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { setStatus } from './ui.js';

const gltfLoader = new GLTFLoader();

/**
 * 加载 glb 模型。
 * 返回的 model 会被归一化成：底面贴在 y=0、XZ 居中。
 * 同时把包围盒写进 userData，供后续"相机移到眼睛高度""头部跟随俯仰"使用：
 *   model.userData.size   → Vector3(宽, 高, 深)
 *   model.userData.height → 角色总高（米）
 */
export function loadModel(url) {
  return new Promise((resolve, reject) => {
    setStatus('模型加载中...');
    gltfLoader.load(
      url,
      (gltf) => {
        const model = gltf.scene;
        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());

        // ⚠️ 居中只用**顶点最多的那个 mesh**（角色主体），不能用整包 ——
        //   角色手上抱着蜜瓜时，整包中心会被蜜瓜往前拉，模型会被整体后推
        //   （表现为"相机相对角色变靠前了"）。
        let mainMesh = null, mainVerts = -1;
        model.traverse((o) => {
          if ((o.isMesh || o.isSkinnedMesh) && o.geometry && o.geometry.attributes.position) {
            const n = o.geometry.attributes.position.count;
            if (n > mainVerts) { mainVerts = n; mainMesh = o; }
          }
        });
        const cbox = new THREE.Box3().setFromObject(mainMesh || model);
        const center = cbox.getCenter(new THREE.Vector3());

        model.position.x -= center.x;
        model.position.z -= center.z;
        model.position.y -= box.min.y;   // 底部对齐仍用整包（含所有部件）

        model.traverse((child) => {
          if (child.isMesh) {
            child.castShadow = true;
            child.receiveShadow = true;
          }
        });

        model.userData.size = size;
        model.userData.height = size.y;
        // [新] 把 glTF 自带的动画剪辑带出来。
        //   ⚠️ 之前这里没接 `gltf.animations`，等于把动画全丢了（模型有动作也播不了）。
        //   现在敌人的 `run` 就是靠这一行才能被 enemy.js 拿到。
        model.userData.animations = gltf.animations || [];

        console.log(`✅ 模型加载完成 ${url}，尺寸(米):`, size);
        resolve(model);
      },
      undefined,
      reject
    );
  });
}

/**
 * 模型缺失时用的替代角色。
 * [修] 原来腿的中心在 y=-0.4，整个埋在水平面以下（看不到腿）。现在把脚底对到 y=0。
 * [新] 头部命名为 'Head'，和真实模型的骨骼查找逻辑保持一致，
 *      以后做"头部跟随俯仰"时可以走同一套代码。
 */
export function makeFallbackCharacter(bodyColor, headColor) {
  const root = new THREE.Group();

  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(0.4, 0.4, 1.2, 8),
    new THREE.MeshLambertMaterial({ color: bodyColor })
  );
  body.position.y = 0.6;
  root.add(body);

  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.35, 16, 16),
    new THREE.MeshLambertMaterial({ color: headColor })
  );
  head.position.y = 1.5;
  head.name = 'Head';
  root.add(head);

  const legMat = new THREE.MeshLambertMaterial({ color: 0x222222 });
  for (const x of [-0.22, 0.22]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.9, 8), legMat);
    leg.position.set(x, 0.45, 0);   // [修] 原为 -0.4，脚底在 y=0
    root.add(leg);
  }

  root.userData.height = 1.85;      // 头顶 1.5 + 半径 0.35
  root.userData.size = new THREE.Vector3(0.8, 1.85, 0.8);
  return root;
}

export async function loadOrFallback(url, bodyColor, headColor, label) {
  try {
    return await loadModel(url);
  } catch (err) {
    console.warn(`⚠️ ${label}模型加载失败(${url})，已用简单几何体代替：`, err);
    setStatus(`${label}模型缺失，已用简单模型`);
    const simple = makeFallbackCharacter(bodyColor, headColor);
    simple.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    return simple;
  }
}
