// ===================== 玩家：创建 / 移动 / 跳跃 / 朝向 =====================

import * as THREE from 'three';
import { CONFIG } from './config.js';
import { canJump, consumeJump, onLand } from './stamina.js';
// [新] 增益 4「环境免疫」：暴雨不产生惯性
import { isEnvImmune } from './gain.js';
import { loadOrFallback } from './loaders.js';
import { clampToMap } from './world.js';
import { input } from './input.js';
import { isDashing, resetSkill } from './skill.js';
import { getSupportHeight } from './obstacles.js';
import { heightAt } from './terrain.js';
import { isCollisionReady, isWalkableAt } from './collision.js';

const _dir = new THREE.Vector3();
const _move = new THREE.Vector3();   // 惯性算出来的"实际移动方向"（复用，不每帧分配）
const _disp = new THREE.Vector3();   // 本帧的**总位移速度**（角色移动 + 惯性滑行），统一限速用

/**
 * 暴雨的转向惯性：移动方向追不上输入方向，像刹车那样继续向前滑。
 *
 * 【为什么要单独做成函数】惯性是唯一"改玩法"的天气效果，
 *   单独关得掉（CONFIG.weather.inertia.enabled）、也单独测得出来。
 *
 * 【规则】持续朝同一方向跑够 minRunSec 后开始滞后，滞后量随奔跑时间线性增长到
 *   maxRunSec 封顶。"滞后 N 秒"= 转 90° 需要 N 秒 → 换成每帧最大转角。
 *
 * ⚠️ 冲刺期间、被雷劈麻痹期间**不生效** —— 这两个都是保命手段，不能反过来坑玩家。
 *
 * @returns 本帧实际该走的单位方向（复用 _move）
 */
function applyInertia(player, inputDir, dt) {
  const IN = (isEnvImmune() ? null : CONFIG.weather && CONFIG.weather.inertia);   // 环境免疫时当没有惯性
  const ud = player.userData;
  if (!ud.inertiaDir) ud.inertiaDir = new THREE.Vector3();
  if (ud.forwardRunSec === undefined) ud.forwardRunSec = 0;

  // 关掉的条件（**缺一不可，尤其第 ② 条**）：
  //   ① 总开关关了
  //   ② **当前天气不是暴雨** ← 这条原来漏了！只检查了总开关，
  //      而总开关恒为 true，所以晴天也有惯性（实测就是这个 bug）。
  //      天气效果必须和"当前是什么天气"绑定，不能只看"这个效果有没有被启用"。
  //   ③ 被雷劈麻痹中
  const weatherHasInertia = !!CONFIG.weather && CONFIG.weather.current === 'rain';
  const off = !IN || IN.enabled === false || !weatherHasInertia || ud.stunTimer > 0;
  if (off) {
    ud.forwardRunSec = 0;
    ud.inertiaDir.copy(inputDir);
    if (ud.prevInputDir) ud.prevInputDir.copy(inputDir);
    return _move.copy(inputDir);
  }

  const prev = ud.inertiaDir;                    // 滞后后的"实际移动方向"
  if (!ud.prevInputDir) ud.prevInputDir = new THREE.Vector3();
  const pin = ud.prevInputDir;                   // 上一帧的"输入方向"

  // 1) 累计"已经持续同向跑了多久"
  //    基准是**上一帧的输入方向**，不是那个滞后的移动方向 ——
  //    否则按 A/D 侧移时要等转弯转完才开始计时，前后左右的手感会不一致。
  //    现在前 / 后 / 左 / 右**四个方向一视同仁**：按住任意一个键不动就攒。
  //
  //    ⚠️ 输入方向变了（正在转身）时**不能清零** ——
  //       清零就等于"一转身惯性立刻消失"，那整套机制永远不会生效
  //       （转身必然超出 coneDeg 的锥角，这是定义决定的）。
  //       转身时保持原值：不累加、也不清。只有"停下来"才清零（见 updatePlayer 的 else 分支）。
  const cosCone = Math.cos((IN.coneDeg * Math.PI) / 180);
  const pinLen2 = pin.x * pin.x + pin.z * pin.z;
  // pin 是零向量 = 本局第一次跑（或刚被重置）→ 直接算作同向，
  // 避免白白浪费一帧（否则阈值会永远晚一帧才触发）
  if (pinLen2 < 1e-9 || pin.x * inputDir.x + pin.z * inputDir.z >= cosCone) {
    ud.forwardRunSec += dt;
  }
  pin.copy(inputDir);

  // 2) 还没跑够 → 完全跟手
  //    ⚠️ 留一个极小容差：forwardRunSec 是每帧 += dt 累出来的，
  //       120 × (1/60) 实际得到 1.9999999999999998 —— 严格比 minRunSec 小，
  //       会导致"正好跑到 2 秒"那一帧被判成还没跑够。留 1e-6 容差即可。
  if (ud.forwardRunSec < IN.minRunSec - 1e-6) {
    prev.copy(inputDir);
    return _move.copy(inputDir);
  }

  // 3) 跑够了 → 按当前延迟限制这一帧最多能转多少
  const t = Math.min(1, (ud.forwardRunSec - IN.minRunSec) / Math.max(1e-6, IN.maxRunSec - IN.minRunSec));
  const lagSec = IN.minLagSec + (IN.maxLagSec - IN.minLagSec) * t;
  const maxTurn = ((Math.PI / 2) / lagSec) * dt;   // 90°/lagSec 是角度速率，乘 dt 得本帧额度

  const aCur = Math.atan2(prev.x, prev.z);
  const aTgt = Math.atan2(inputDir.x, inputDir.z);
  let d = aTgt - aCur;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  const step = Math.max(-maxTurn, Math.min(maxTurn, d));
  const na = aCur + step;
  prev.set(Math.sin(na), 0, Math.cos(na));         // 单位向量，长度为 1
  return _move.copy(prev);
}

/**
 * 随机挑一个出生点（候选表在 CONFIG.player.spawnPoints，**每个地图都一样**）。
 *
 * ⚠️ 挑完写进 CONFIG.player.currentSpawn —— 那是"本局出生点"的**单一事实源**，
 *    别处（积水圆心等）要读出生点就读它，不要自己再去 spawnPoints 里随机，
 *    否则会和角色**实际**出生的位置对不上。
 *
 * @returns {[number, number]} [x, z]
 */
function pickSpawn() {
  const list = CONFIG.player.spawnPoints;
  const p = (Array.isArray(list) && list.length > 0)
    ? list[Math.floor(Math.random() * list.length)]
    : [0, 0];                                  // 兜底：配置被清空也不会崩
  const out = [p[0], p[1]];
  CONFIG.player.currentSpawn = out;

  // 落在墙里/障碍物里时**只警告、不挪位置** —— 坐标是需求给的，
  // 和积水的固定坐标同一个原则（代码不擅自改需求给的点）。
  if (isCollisionReady() && !isWalkableAt(out[0], out[1])) {
    console.warn(`⚠️ 本局出生点 (${out[0]}, ${out[1]}) 落在不可走区域（墙里/障碍物里）——`
      + `按需求不挪位置，但角色可能一开局就被卡住`);
  }
  return out;
}

/**
 * 松开方向键的瞬间：把"当前积累的惯性"一次性**释放成一段滑行**。
 *
 * 【为什么要有这个】惯性原来只表现为"转向滞后"，一松手就停 ——
 *   但玩家对"惯性"的直觉是"**冲出去**"：跑得越久，松手时被甩得越远。
 *   所以这里把积累量直接换算成滑行：跑够 minRunSec 才有、maxRunSec 封顶，
 *   "长时间移动才攒得出明显的滑行"。
 *
 * ⚠️ 滑行方向取 `inertiaDir`（**实际**移动方向），不是输入方向 ——
 *    惯性本来就让实际方向滞后于输入，松手时该沿"角色**实际**在走的世界方向"滑出去。
 * ⚠️ 触发后 `forwardRunSec` 归零：惯性被"释放"掉了。
 *    不归零的话，之后每次松手都能白嫖一段满力滑行，等于无限滑。
 */
function startSlide(player, speed) {
  const IN = (isEnvImmune() ? null : CONFIG.weather && CONFIG.weather.inertia);   // 环境免疫时当没有惯性
  const ud = player.userData;
  if (!IN || IN.enabled === false) return;
  if (!CONFIG.weather || CONFIG.weather.current !== 'rain') return;   // 只有暴雨有惯性
  if (ud.stunTimer > 0) return;                                        // 被麻痹时不滑
  const run = ud.forwardRunSec || 0;
  if (run < IN.minRunSec - 1e-6) return;                               // 没攒够 → 松手即停

  const t = Math.min(1, (run - IN.minRunSec) / Math.max(1e-6, IN.maxRunSec - IN.minRunSec));

  // [改] 滑行时长：slideMaxSec × (0.5 → 1.0)，随积累线性增长（跑得越久甩得越久）。
  //   不再复用 lagSec（那是"转向滞后"的量）——
  //   ⭐ 滑行速度必须在 **slideMaxSec(1 秒)以内**匀速归零，因为滑行期间玩家又按方向键时
  //      "角色速度 + 滑行速度"会短暂叠加成加速；限制归零时间就是让这点叠加最多撑 1 秒，
  //      不会变成"按着就一直更快"（用户要求：不要出现叠加导致的持续加速）。
  const dur = (IN.slideMaxSec ?? 1.0) * (0.5 + 0.5 * t);

  if (!ud.slideDir) ud.slideDir = new THREE.Vector3();
  ud.slideDir.copy(ud.inertiaDir).setY(0);
  if (ud.slideDir.lengthSq() > 1e-9) ud.slideDir.normalize();
  else ud.slideDir.set(0, 0, 0);                                       // 还没动过 → 不滑

  ud.slideDur = dur;
  ud.slideTimer = dur;         // 剩余滑行时间
  ud.slideSpeed0 = speed;      // 初速 = 松手那一刻的移动速度
  ud.forwardRunSec = 0;        // 惯性释放掉了
}

/**
 * 推进滑行计时，并把滑行**速度**累加进 `out`（**不直接改 position**）。
 *
 * ⚠️ 为什么不直接改 position：这一帧的总位移最后要**统一限速** ——
 *    需求是"不能出现滑行速度和角色速度叠加超过角色速度的现象"。
 *    所以角色移动和滑行先累加成一个"总速度向量"，再一起裁剪、一起施加。
 *
 * 速度按"剩余时间比例"**匀速（线性）衰减到 0**；
 * 滑行一旦触发就跑满，中途按方向键也不打断（只是被限速压住，计时照常走）。
 * 最大滑行距离 ≈ 初速 × slideMaxSec / 2（9 m/s、1 秒 → 约 4.5 米）；跑得越久滑得越远。
 *
 * @param out 累加目标，单位是**速度**（不含 dt）
 */
function addSlide(player, dt, out) {
  const ud = player.userData;
  if (!ud || !(ud.slideTimer > 0)) return;
  ud.slideTimer = Math.max(0, ud.slideTimer - dt);
  const t = ud.slideDur > 0 ? ud.slideTimer / ud.slideDur : 0;         // 1 → 0
  out.addScaledVector(ud.slideDir, ud.slideSpeed0 * t);
}

/**
 * 找"头"那个骨骼/节点。
 *
 * 真模型 player.glb 用的是 **Rigify 命名**：`spine → spine.001 … spine.006`，
 * **没有单独的 head 骨 —— `spine.006` 就是头**（整条 spine 链里最高的一节）。
 * 备用几何体（makeFallbackCharacter）里则直接命名为 `'Head'`（那边注释也是这么约定的）。
 *
 * ⚠️ 找不到就返回 null，调用处必须判空 —— 换个模型不该让游戏抛错。
 */
export function findHeadBone(root) {
  // 分两轮找，优先级高的命名先匹配 —— 避免遍历顺序随机导致拿到脖子而不是头。
  //
  //   第 1 轮：常见英文命名（星见雅这类 VRM/glTF 模型）
  //     · spine.006 / spine006（GLTFLoader 会删掉节点名里的点）
  //     · Head
  //   第 2 轮：MMD 日文命名（月城柳这类从 MMD 转出来的模型）
  //     · 頭 = 头
  //     · 首 = 脖子（头的下一级，兜底用）
  const passes = [
    ['spine006', 'spine.006', 'Head', 'head'],
    ['頭', '首']
  ];

  for (const names of passes) {
    let hit = null;
    root.traverse((o) => {
      if (hit) return;
      const n = o.name || '';
      if (names.includes(n)) hit = o;
    });
    if (hit) return hit;
  }
  return null;
}

export async function createPlayer() {
  const model = await loadOrFallback(
    '/models/player-melon.glb?v=13',
    CONFIG.player.fallbackBodyColor,
    CONFIG.player.fallbackHeadColor,
    CONFIG.game.playerName
  );

  const player = new THREE.Group();
  player.add(model);
  player.scale.setScalar(CONFIG.player.modelScale);
  const sp = pickSpawn();
  player.position.set(sp[0], 0, sp[1]);
  player.position.y = heightAt(player.position.x, player.position.z);   // 贴着地形出生

  // 运动状态挂在 userData 上：以后做复活 / 重开只需要重置这几个字段
  player.userData.velY = 0;
  player.userData.isGrounded = true;
  // [新] 三段式跳跃动画的计时器（> 0 时优先播对应动画）
  player.userData.jumpChargeTimer = 0;
  player.userData.jumpLandTimer = 0;
  player.userData.stunTimer = 0;   // [新] 被落雷劈中后的减速剩余时间
  player.userData.forwardRunSec = 0;   // [新] 惯性：持续同向奔跑的计时（攒够才有惯性）
  player.userData.slideTimer = 0;      // [新] 惯性滑行：剩余时间（松开方向键时触发）
  player.userData.slideDur = 0;        //   本次滑行的总时长（算衰减比例用）
  player.userData.slideSpeed0 = 0;     //   滑行初速
  player.userData.slideDir = new THREE.Vector3();   // 滑行方向（世界方向）
  player.userData.height = model.userData.height ?? null;
  // [新] 头部骨骼（用来做"视角俯仰时头跟着转"）。找不到就是 null，后面会判空。
  player.userData.headBone = findHeadBone(model);

  // ---- [新] 骨骼动画（站立 idle，glb 内建 action "zhanli" 1~17帧@24fps）----
  const _anims = (model.userData && model.userData.animations) || [];
  player.userData.animations = _anims;   // 联机测试要克隆出多个星见雅，需要 clip 列表
  if (_anims.length) {
    const _mixer = new THREE.AnimationMixer(model);
    const _map = {};
    for (const _clip of _anims) {
      const _a = _mixer.clipAction(_clip);
      _a.setLoop(THREE.LoopRepeat, Infinity);
      _map[_clip.name] = _a;
    }
    // 起跳 / 落地这类"一次性"动作必须 LoopOnce，否则会循环回第 1 帧闪一下
    for (const n of ['jumpStart', 'jumpLand']) {
      if (_map[n]) {
        _map[n].setLoop(THREE.LoopOnce, 1);
        _map[n].clampWhenFinished = true;   // 停在最后一帧，别弹回起点
      }
    }
    // 默认播站立；没有 zhanli 就播第一个
    const _idleName = _map.zhanli ? 'zhanli' : _anims[0].name;
    _map[_idleName].play();
    player.userData.mixer = _mixer;
    player.userData.animMap = _map;
    player.userData.curAnim = _idleName;
    console.log('[角色] 动画:', _anims.map((a) => a.name).join(', '), '｜默认播', _idleName);
  } else {
    player.userData.mixer = null;
    player.userData.animMap = null;
    console.warn('[角色] 模型无动画');
  }


  // [新] 找蜜瓜 mesh（名字 MelonMesh），供主循环做自转。
  //   ⚠️ 它绑在 spine.005 上（skinned），所以**不能改 position**（会被骨骼覆盖），
  //      但 rotation 是在骨骼变换之后再叠加的，可以转。
  // SkinnedMesh 的包围盒按绑定姿势算，动画一动就失准，会被视锥误剔除
  // ⇒ 表现为隔一会闪一下没了。所有蒙皮网格都关掉剔除。
  model.traverse((o) => {
    if (o.isMesh || o.isSkinnedMesh) o.frustumCulled = false;
  });

  let _melon = null;
  model.traverse((o) => { if (o.name === 'MelonMesh') _melon = o; });
  player.userData.melonMesh = _melon;
  if (_melon) console.log('[角色] 找到蜜瓜 mesh，将做自转');


  // [新] 算出"头骨 → 眼睛"的相对高度（世界单位，米）。
  //   相机要**挂在头骨上**跟头一起转，就必须知道"眼睛在头骨上方多少"。
  //   ⚠️ 这里不写死 0.243，而是用实际骨骼位置反推 —— 换模型自动适配。
  //   ⚠️ getWorldPosition() 拿到的是世界坐标，而 player 这一帧还站在出生点上，
  //      所以必须减去 player.position.y 才是"相对角色原点"的高度。
  if (player.userData.headBone && player.userData.height) {
    player.updateMatrixWorld(true);
    const _p = new THREE.Vector3();
    player.userData.headBone.getWorldPosition(_p);
    const skullLocalY = _p.y - player.position.y;
    const eyeY = player.userData.height * (CONFIG.player.fpvEyeRatio ?? 0.88);
    player.userData.headToEyeY = Math.max(0.05, eyeY - skullLocalY);
  } else {
    player.userData.headToEyeY = null;   // 拿不到就由 camera.js 退回固定高度那套
  }

  return player;
}

/** 回到出生点。开始游戏 / 重来时调用。**每次都会重新随机挑一个** */
export function resetPlayer(player) {
  const sp = pickSpawn();
  player.position.set(sp[0], 0, sp[1]);
  player.position.y = heightAt(player.position.x, player.position.z);   // 贴着地形出生
  player.rotation.y = 0;
  // [新] 头部俯仰也复位（否则重开时头还歪着上一局的角度）
  if (player.userData.headBone) player.userData.headBone.rotation.x = 0;
  player.userData.velY = 0;
  player.userData.isGrounded = true;
  player.userData.jumpChargeTimer = 0;
  player.userData.jumpLandTimer = 0;
  player.userData.stunTimer = 0;   // 落雷减速也一并清零
  player.userData.forwardRunSec = 0;   // [新] 惯性：持续奔跑计时
  player.userData.slideTimer = 0;      // [新] 惯性滑行也立刻停住（重开不该带着上一局的滑行）
  player.userData.slideDur = 0;
  player.userData.slideSpeed0 = 0;
  if (player.userData.slideDir) player.userData.slideDir.set(0, 0, 0);
  if (player.userData.inertiaDir) player.userData.inertiaDir.set(0, 0, 0);
  if (player.userData.prevInputDir) player.userData.prevInputDir.set(0, 0, 0);
  resetSkill(player);          // 冲刺和冷却一起清零
  clampToMap(player.position);
}

/**
 * @param dt            本帧时长（秒）
 * @param player        玩家 Group
 * @param moveDir       移动方向（未归一化，本函数内部归一化）
 * @param isMoving      是否有移动键按下
 * @param speed         当前速度（米/秒，已含加速）
 * @param yaw           视角偏航
 */
export function updatePlayer(dt, player, moveDir, isMoving, speed, yaw, frozen = false) {
  const P = CONFIG.player;

  // ---- 起跳 ----
  // [新] 体力不够就跳不起来（长按也没用，会每帧检查）
  // ---- 起跳（分两段：蓄力 → 真正离地）----
  // ① 按空格：进入蓄力，扣体力，**但不离地**（角色在地面播 jumpStart）
  // frozen = true 时完全屏蔽玩家输入（联机测试里星见雅是静态占位：
  //   她不跳、不冲刺、不滑铲，只播待机动画）
  if (!frozen && input.keys['Space'] && player.userData.isGrounded
      && canJump() && player.userData.jumpChargeTimer <= 0) {
    consumeJump();
    player.userData.jumpChargeTimer = P.jumpStartSec ?? 0.21;
    player.userData.jumpLandTimer = 0;   // 连跳：立刻掐掉落地动画
  }

  // ② 蓄力结束：这时才施加向上的速度，角色真正离地
  if (player.userData.jumpChargeTimer > 0) {
    player.userData.jumpChargeTimer -= dt;
    if (player.userData.jumpChargeTimer <= 0) {
      player.userData.jumpChargeTimer = 0;
      player.userData.velY = P.jumpSpeed;
      player.userData.isGrounded = false;
    }
  }

  // ---- 水平移动 ----
  // [改] 位移改成"**先累加成总速度向量 → 统一限速 → 再应用**"。
  //   原因：惯性的滑行和角色移动如果各加各的，就会出现
  //   "滑行速度 + 角色速度"叠成 18 m/s 的加速现象（用户反馈）。
  //   现在两股合起来算，**合成速度永远不会超过角色当前速度**。
  _disp.set(0, 0, 0);

  if (isMoving) {
    _dir.copy(moveDir).normalize();
    if (!isDashing(player)) {
      // [新] 暴雨天气：移动方向会滞后于输入方向（转向惯性）
      const dir = applyInertia(player, _dir, dt);
      _disp.addScaledVector(dir, speed);
    }
    // 冲刺期间位移交给 skill.js 接管，这里不再叠加（否则会冲出去两倍距离）
  } else {
    // [改] 松开方向键 → 把**当前积累的惯性**释放成一段滑行（用户要求）：
    //   跑得越久、攒得越足，松手时被甩出去越远；没攒够 minRunSec 就松手 = 原地停。
    //   ⚠️ 只在"按着 → 松开"那一帧真正触发：startSlide 内部会把积累清零，
    //      之后持续松着的帧因为 run < minRunSec 自然不再触发（不会每帧都滑）。
    startSlide(player, speed);
  }

  // 滑行速度也累加进总向量：**计时照常推进**（滑行不被打断），
  // 但如果角色已经在跑，它会被下面的限速压住 —— 叠不出超速。
  addSlide(player, dt, _disp);

  // ⭐ 统一限速：合成速度不得超过**角色当前速度**。
  //   松手滑行时（speed 仍是 9）：只有滑行那一股，最多 9 → 不会被裁。
  //   按着跑时：滑行被压掉，总速度还是 9 → 不会出现"按着反而更快"。
  //   （方向相反时两股会互相抵消，那属于正常物理，也不用管。）
  const dispLen = _disp.length();
  if (dispLen > speed) _disp.multiplyScalar(speed / dispLen);
  if (dispLen > 1e-9) player.position.addScaledVector(_disp, dt);

  // ---- 垂直运动 ----
  // 先查脚下有没有支撑面：地面是 0，障碍物顶面是 obstacle.size[1]。
  // [注意] 这一步必须放在水平移动之后 —— 走出障碍物边缘时要立刻失去支撑。
  const groundY = getSupportHeight(player.position.x, player.position.z, player.position.y);

  if (!player.userData.isGrounded) {
    player.userData.velY -= P.gravity * dt;
    player.position.y += player.userData.velY * dt;

    if (player.position.y <= groundY) {
      // 落地（可能是地面，也可能是障碍物顶面）
      player.position.y = groundY;
      player.userData.velY = 0;
      player.userData.isGrounded = true;
      onLand();          // [新] 落地后 1 秒才开始回体力
      // [新] 播落地段（从高处走下来也会走这里）
      player.userData.jumpChargeTimer = 0;
      player.userData.jumpLandTimer = P.jumpLandSec ?? 0.18;
    }
  } else if (player.position.y > groundY + 0.02) {
    // 站在障碍物顶上走出了边缘（或者脚下的障碍物被撞碎了）→ 失去支撑，开始下落
    player.userData.isGrounded = false;
    player.userData.jumpChargeTimer = 0;   // 不是跳下去的，直接进浮空
  } else {
    player.position.y = groundY;
  }

  // ---- 朝向 ----
  // [改] 只剩第一人称：身体始终跟着视角转。
  //      （原来第三人称是"面向移动方向"，那段分支随 Tab 一起删了。）
  //      模型局部 +Z 是正面，所以要减 π
  player.rotation.y = yaw - Math.PI + P.modelRotationY;

  // [新] 头部跟随视角俯仰 —— 让"头"绕自己的 X 轴转，角度和相机一致。
  //   目的：相机在头部**内部**，低头时如果头不动，视线会扫过脸的背面
  //        ⇒ 看到"模型内部的眼睛"（用户反馈的现象）。头跟着转，脸就转开了。
  //   ⚠️ 只写 rotation.x，不动 y/z —— 骨骼自己的静止姿态（脖子朝向等）不受影响。
  //   ⚠️ spine.006 的局部坐标是标准右手系、模型面朝 -Z ⇒ "低头"是绕 X 轴**负**角度，
  //      和 input.pitch（鼠标下移为负）**同号**，所以直接赋值就对。
  //   ⚠️ 系数 headFollowRatio 可调：1 = 完全跟随；调小则头转得比视线少（更含蓄）。
  const head = player.userData.headBone;
  // [联机] frozen = 这个角色不接收任何输入（联机里星见雅是静态占位），
  //   头部俯仰也要一起冻结 —— 否则镜头转一下她的头就跟着动。
  //   单机永远传 false（默认值），行为完全不变。
  if (head && !frozen) {
    const _pitch = input.pitch * (P.headFollowRatio ?? 1);
    // 有骨骼动画时用 +=（mixer 每帧先写基础姿态，叠加不会失控）；
    // 没动画时用 =（赋值防止累加失控）。
    if (player.userData.mixer) head.rotation.x += _pitch;
    else head.rotation.x = _pitch;
  }

  // [新] 别走出地图
  clampToMap(player.position);
}

// ===================== 相机绑定头骨 =====================
// 方案 A：相机挂到 spine.006 下面，鼠标俯仰驱动骨骼旋转，
// 相机以骨骼原点为轴心绕弧（位置保持世界不变 —— 挂载时用 worldToLocal 换算局部坐标）。
//
// 骨骼轴向（实测 zhanli.blend）：
//   局部 X = 世界 X（左右）
//   局部 Y = 世界 Z（向上）
//   局部 Z = 世界 -Y（前方，即角色面朝方向）
// ⇒ 低头 = 绕局部 X 轴转，轴对齐世界 X，方向正确。
let _camBound = false;

/** 把相机从头上摘下来（切到别的视角时用） */
export function unbindCameraFromHead(camera) {
  if (!_camBound) return;
  if (camera && camera.parent) camera.removeFromParent();
  _camBound = false;
  console.log('[相机] 已解除头骨绑定');
}

export function bindCameraToHead(camera) {
  const player = playerRefForCam;
  if (!player || !camera) return false;
  const bone = player.userData.headBone;
  if (!bone) {
    console.warn('[相机] 找不到头骨 spine006，保持固定模式');
    return false;
  }
  if (_camBound) return true;

  // ① 记下骨骼当前的 rotation.x 作为俯仰基线
  //   （站立动画会每帧重写骨骼，所以之后要用 += 叠加）
  player.userData.headBaseRotX = bone.rotation.x;

  // ② 把相机挂上去，位置换算成骨骼局部坐标（保证世界位置不变）
  player.updateMatrixWorld(true);
  const worldPos = camera.position.clone();
  if (camera.parent) camera.parent.remove(camera);
  bone.add(camera);
  bone.updateMatrixWorld(true);
  bone.worldToLocal(worldPos);
  camera.position.copy(worldPos);

  // ③ 朝向由 camera.js 每帧用 cameraBoneYaw / cameraBonePitch 补偿，这里不设

  _camBound = true;
  // 诊断：局部坐标 + 骨骼缩放（缩放会影响实际世界位置）
  const bs = new THREE.Vector3();
  bone.getWorldScale(bs);
  // 记下"绑定时的局部基准位置"和骨骼缩放，供 camera.js 每帧做米制偏移
  player.userData.headLocalPos = camera.position.clone();
  player.userData.boneScale = bs.x || 1;
  console.log('[相机] 骨骼世界缩放:', bs.x.toFixed(4), bs.y.toFixed(4), bs.z.toFixed(4));
  console.log('[相机] 已绑定到 spine006，局部位置',
    `(${camera.position.x.toFixed(3)}, ${camera.position.y.toFixed(3)}, ${camera.position.z.toFixed(3)})`,
    '基线 rotX =', player.userData.headBaseRotX.toFixed(3));
  return true;
}

let playerRefForCam = null;
export function bindPlayerForCamera(p) { playerRefForCam = p; }

/** 相机是否已成功挂到骨骼上 */
export function isCameraBound() { return _camBound; }
