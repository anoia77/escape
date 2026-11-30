// ===================== 地图材质批量转换 =====================
// 把 GLTF 加载出来的 MeshStandardMaterial（PBR）换成自研的 StyleMaterial。
//
// 【为什么能这么干】
//   实测这份地图（map.glb）的 289 个材质：
//     · baseColor 贴图 281 个、法线贴图 270 个
//     · **AO 贴图 0 个、metallicRoughness 贴图 0 个**
//     · OPAQUE 253 / MASK 36 / BLEND 0
//     · **doubleSided 288 个**
//   metallicRoughness 一张都没有，说明 PBR 的"金属度/粗糙度"本来就只有标量值，
//   现在这套 PBR 其实一直在用最简化的模式在跑 —— 换成风格化光照几乎零损失。
//
// 【必须继承的东西（漏一个就出问题）】
//   map          → 固有色贴图       漏了：整片纯色
//   color        → baseColorFactor 漏了：颜色偏差（部分材质带非白色乘法色）
//   normalMap    → 法线贴图         漏了：墙面变平，砖缝/浮雕全丢
//   normalScale  → 法线强度         漏了：浮雕过强或过弱
//   alphaTest    → MASK 阈值        漏了：树叶、栅栏变成实心方块
//   side         → DoubleSide       漏了：**288 个材质有一半面会消失**
//   emissive(Map)→ 自发光           漏了：招牌不亮
//
// 【可以丢掉的东西】
//   metalness / roughness / KHR_materials_specular / KHR_materials_ior
//   —— 风格化光照不用这套物理参数，丢掉不影响观感。

import * as THREE from 'three';
import { createStyleMaterial } from './style-mat.js';

/**
 * 把 root 子树里所有 mesh 的材质换成自研材质。
 * @param {THREE.Object3D} root
 * @param {{ enabled?: boolean }} opts
 * @returns {{meshes:number, slots:number, converted:number, reused:number, failed:string[]}}
 */
export function convertMapMaterials(root, opts = {}) {
  const { enabled = true, label = '地图' } = opts;
  const stats = { meshes: 0, slots: 0, converted: 0, reused: 0, failed: [] };
  if (!enabled || !root) return stats;

  // 原材质 uuid → 新材质。同一个 PBR 材质可能被多个 mesh 共用，
  // 复用同一个 StyleMaterial，避免无谓地建几百份。
  const cache = new Map();

  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    stats.meshes++;

    const isArray = Array.isArray(o.material);
    const srcList = isArray ? o.material : [o.material];
    let changed = false;

    const outList = srcList.map((src) => {
      stats.slots++;
      if (!src) return src;
      if (src.isStyleMaterial) return src;              // 已经转换过，跳过

      const hit = cache.get(src.uuid);
      if (hit) {
        stats.reused++;
        changed = true;
        return hit;
      }

      const made = buildFrom(src);
      if (!made) {
        stats.failed.push(src.name || '(未命名)');
        return src;                                     // 失败就保留原材质
      }

      cache.set(src.uuid, made);
      stats.converted++;
      changed = true;
      return made;
    });

    if (changed) {
      o.material = isArray ? outList : outList[0];
    }
  });

  console.log(
    `[自研材质] ${label}转换完成：${stats.meshes} 个 mesh / ${stats.slots} 个材质槽，` +
    `新建 ${stats.converted} 个、复用 ${stats.reused} 次、失败 ${stats.failed.length} 个`
  );
  if (stats.failed.length) {
    console.warn(`[自研材质] ${label}里有材质转换失败，已保留原样：`, stats.failed.slice(0, 20));
  }

  return stats;
}

/**
 * 单个 PBR 材质 → StyleMaterial。
 * 只读源材质的属性，**不修改任何贴图对象**（贴图可能被多个材质共用）。
 */
function buildFrom(src) {
  if (!src || !src.isMaterial) return null;

  // GLTF 的 MASK 材质由 loader 转成 alphaTest≈0.5 / transparent=false。
  // 这里直接沿用它的阈值，保证镂空形状和切换前一致。
  const alphaTest = src.alphaTest > 0 ? src.alphaTest : 0;

  // normalScale 在 three 里是 Vector2；我们只用一个标量，取较大的那个，
  // 避免 x/y 不一致的极端情况被吃掉。
  let normalScale = 1;
  if (src.normalScale) {
    normalScale = Math.max(
      Math.abs(src.normalScale.x),
      Math.abs(src.normalScale.y)
    ) || 1;
  }

  return createStyleMaterial({
    map: src.map || null,
    // baseColorFactor：GLTF 里没写就是白色，写了的会和贴图相乘
    color: src.color ? src.color.getHex() : 0xffffff,
    alphaTest,
    // ⚠️ 必须继承：地图里确实没有 BLEND，但角色/敌人的头发、裙摆是半透明的，
    //   写死 false 会让它们变成硬边不透明块。
    transparent: src.transparent === true,
    depthWrite: src.depthWrite !== false,
    side: src.side !== undefined ? src.side : THREE.FrontSide,
    normalMap: src.normalMap || null,
    normalScale,
    emissiveMap: src.emissiveMap || null,
    emissive: src.emissive ? src.emissive.getHex() : 0x000000
  });
}
