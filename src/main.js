// ===================== 主入口：状态机 + 主循环 =====================
// 具体逻辑都在各模块里，这里只负责"什么时候调用谁"以及游戏状态切换。

import * as THREE from 'three';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import { CONFIG, applyDifficulty, getDifficulty } from './config.js';
import { consumeExtSkillKey, consumeExtSkillCycle, consumeMelonShoot, input, initInput, consumePauseToggle, consumeSkill, consumeCoordToggle, consumeLineToggle, consumeHelpToggle, consumeSmallSkill, consumeVote } from './input.js';
import { setUIMode, renderHUD, renderMelonHUD, resetMelonHUD, renderStamina, renderWeatherHUD, resetWeatherHUD, getPickedWeather, initUI, showBootError, setBootProgress, setTipVisible, getPickedDifficulty, renderDifficultyHUD, resetDifficultyHUD, renderBuffBar, resetBuffBar, renderExtBar, resetExtBar,
  renderEnemySpeed,
  showBuffIntro, toggleBuffDetail, renderSlots, showConfirm, showNotice, renderUpgrade, renderLobby, renderRoom, showPrompt
} from './ui.js';
import { initWorld, onResize, scene, renderer, updateSun, clampToMap, dirLight, ambientLight } from './world.js';
import { createStyleMaterial, syncStyleUniforms } from './materials/style-mat.js';
import { convertMapMaterials } from './materials/convert.js';
import { initPostFX, resizePostFX, renderPostFX, updatePostFX } from './postfx.js';
import { rollEnemyBuff, updateEnemyBuff, resetEnemyBuff, forceArc, getArcState } from './enemy-buff.js';
import { initSky, updateSky } from './sky.js';
import {
  listRooms, roomsOnPage, totalPages, createRoom, searchRoom as searchRoomData,
  getRoom, joinRoom, renameSelf, switchSeat, leaveRoom, updateRoomSettings, addBotsToEscape, PAGE_SIZE,
  requestSwap as requestSwapData, resolveSwap, clearSwapState, swapCooldownLeft, SWAP_TIMEOUT_MS, SEAT
} from './lobby.js';
import {
  listSlots, createSlot, loadSlot, getActiveSlot, setActiveSlot,
  recordGame, getActiveSave, renameSlot as renameSlotData, deleteSlot as deleteSlotData, clearActiveSlot,
  upgrade as buyUpgradeData
} from './save.js';

// ===================== 调试：角色俯视小窗 =====================
// 从角色正上方 2.5 米往下看，渲染到屏幕右上角的小视口。
// 用正交相机（不是透视）—— 俯视时没有近大远小，看比例更准。
const TOP_CAM_HALF = 0.9;
const topCam = new THREE.OrthographicCamera(
  -TOP_CAM_HALF, TOP_CAM_HALF,
  TOP_CAM_HALF * 0.75, -TOP_CAM_HALF * 0.75,
  0.01, 20
);
import { resetTerrain, heightAt } from './terrain.js';
import { loadMap3D, isMap3DEnabled } from './map3d.js';
import { loadCollision, isCollisionReady, resolveMovement, getSegments } from './collision.js';
import { cameraFPV, setCameraAspect, updateCamera } from './camera.js';
import { createPlayer, updatePlayer, resetPlayer, bindPlayerForCamera, bindCameraToHead, unbindCameraFromHead, isCameraBound, findHeadBone } from './player.js';
import { createEnemy, updateEnemy, resetEnemy, applySpeedPenalty, recordPlayerTrail, tickEnemyTimers, applyIceTint } from './enemy.js';
import { initItems, refreshItems, updateItems } from './items.js';
import { initObstacles, resetObstacles, updateObstacles, resolvePlayerObstacles, breakObstaclesAt, setObstacleBreakHandler, breakObstacleAt } from './obstacles.js';
import { tryCastSkill, updateSkill, isDashing, getSkillHUD, addCooldown } from './skill.js';
import { burstDebris, updateEffects, clearEffects } from './fx.js';
import { initLightning, resetLightning, updateLightning, forceCast, forceCastAt, forceSmallAt, getLightningState } from './lightning.js';
import { initAim, setAimActive, isAimActive, updateAim, AIM_LAYER } from './aim.js';
import * as net from './net.js';
import { initWeather, applyRandomWeather, updateWeather, hideWeather, showWeather, getWeather, updateHazeImmunity } from './weather.js';
// [新] 三选一增益（仅简单模式）
import { resetGains, tickPickTimer, applyGain, updateGains, getGainSpeedMul, getActiveEffects, clearPendings, hasEffect, setTimedEffect, rollThree } from './gain.js';
import { openGainPick } from './gain-ui.js';
// [新] 额外主动技能（G 键）
import { pushExtSkill, castExtSkill, updateExtSkills, bindExtSkillScene, resetExtSkills, getExtSkills, isTimeStopped, cycleExtSkill, spawnRemoteIceCone, spawnRemoteBlock, setExtOnlineMode } from './extskill.js';
import { freezeEnemy } from './enemy.js';
import { updateStamina, resetStamina } from './stamina.js';
import { bindTimeStopScene, updateTimeStop, isFrozenAt, consumeHudStart, startTimeStop } from './timestop.js';
// 场景在 world.js 里创建，这里拿到后交给额外技能用（冰锥要加进场景）
import { fireMelon, updateMelonShot, isMelonShotActive, resetMelonShot, bindMelonShotScene } from './melon-shot.js';
import { setGoldenIndex, removeItemAt } from './items.js';
import { updateFrostOverlay, clearFrostOverlay } from './frost-overlay.js';

bindExtSkillScene(scene);
bindTimeStopScene(scene);
bindMelonShotScene(scene);
import { getHailSlowMul } from './weather-hail.js';

const UP_AXIS = new THREE.Vector3(0, 1, 0);
const forwardVec = new THREE.Vector3();
const rightVec = new THREE.Vector3();
const moveDir = new THREE.Vector3();

const timer = new THREE.Timer();

// ===================== 游戏状态 =====================
// mode 是唯一的真相源：界面显隐（CSS 读 body[data-mode]）和实体是否更新都由它决定。
//   menu     开始界面 · 角色和敌人冻结
//   playing  正常游玩
//   paused   暂停界面（R 键切换）· 角色和敌人冻结
//   gameover 结束界面 · 角色和敌人冻结
const state = {
  mode: 'menu',
  result: null,                     // 'win' | 'lose'，仅 gameover 时有效
  lastRecord: null,                 // 上一局的存档记录结果（新纪录标记等）
  runRecorded: false,               // 这一局是否已经写进存档（防重复记录）
  viewTarget: 'player',             // 第一人称视角归属：'player'（星见雅）/ 'enemy'（月城柳）
  onlineMode: false,                // [联机测试] true = 操控月城柳（追捕者）
  onlineEscapes: 1,                 // 联机测试局里的逃脱者人数（决定场上星见雅个数）
  aiming: false,                    // [联机] 大雷瞄准（E）
  aimingSmall: false,               // [联机] 小雷瞄准（Q）
  onlineRole: 'hunter',             // [联机] 'hunter' 操控月城柳 / 'escape' 操控星见雅
  vote: null,                       // [联机] 投降投票状态
  voteResultTimer: 0,               // 投票结果文字的剩余显示时间
  botSurrenderSec: 0,               // 人机发起投降的倒计时（20 秒）
  voteCooldown: 0,                  // 投票结束后的冷却（20 秒内不能再发起）
  netSendAcc: 0,                    // 网络发送计时累加
  lockedYaw: 0,                     // 切到敌人视角时冻结的玩家朝向
  loseReason: null,                 // 'caught' | 'lightning'，决定结算界面显示什么
  survivedSec: 0,
  currentSpeed: CONFIG.player.baseSpeed,
  boostTimer: 0,                    // > 0 即为加速中；唯一的加速状态来源
  melonCount: 0,                    // 已吃到的蜜瓜数量（HUD 图标显示；"用它换什么效果"待定）
  melonPop: 0,                      // 自增信号：每次吃到蜜瓜 +1，用来触发图标的 "+1" 动画
  itemTimer: 0,
  enemySlow: 1,                     // 月城柳的减速倍率（撞碎障碍物会短暂下降），HUD 显示用
  arcSlowMul: 1,                    // 玩家被电弧命中后的减速倍率（0.8 → 1 线性恢复）
  arcSlowTimer: 0,                  // 电弧减速剩余时间
  playerStun: 0,                    // 星见雅被落雷劈中后的减速剩余时间，HUD 显示用
  cooldownNotice: 0,                // 侧雷命中提示的剩余显示时间
  cooldownNoticeText: '',           // 提示内容（"冷却 +4.0s" / "冷却已满"）
  skillHitFlash: 0,                 // 被侧雷命中后技能图标闪红光的剩余时间
  showCoords: false,                // P 键切换：是否在状态栏显示当前坐标（[关] P 键已停用）
  showCollisionLines: false,        // L 键切换：是否把碰撞线画出来
  showHelp: true,                   // Tab 键切换：左下角操作说明（**默认显示**，按 Tab 可关掉）
  isInvincible: false,             // 冲刺期间为 true，状态栏显示"无敌"
  playerX: undefined,               // 上一帧的玩家坐标（P 键打开时显示）
  playerZ: undefined
};

let player = null;
let enemy = null;
let hadPointerLock = false;

/**
 * 当前速度。
 * 吃到蜜瓜后，速度在 boostDurationSec 秒内从 boostMultiplier 倍**平滑衰减**回 1 倍：
 *     刚吃到   → ×2.0 → 18.0 米/秒
 *     第 1 秒  → ×1.5 → 13.5
 *     第 2 秒  → ×1.0 →  9.0
 * 衰减曲线由 CONFIG.player.boostDecay 控制（1 = 线性）。
 */
function getCurrentSpeed() {
  // [联机] 基础速度走独立数值（不吃单机存档的永久增益），
  //   但**本局内**的临时效果必须生效：电弧减速 / 落雷麻痹 / 蜜瓜加速 / 冰雹减速。
  //   否则速度面板上永远是一个固定数字，玩家感受不到"吃道具变快、被打变慢"。
  if (state.onlineMode) {
    const base = CONFIG.online.escape.speed;
    const hailMul = getHailSlowMul();
    const arcMul = state.arcSlowTimer > 0 ? state.arcSlowMul : 1;

    // 被落雷劈中：速度 ×0.5（持续 hitSlowSec）
    if (player && player.userData.stunTimer > 0) {
      return base * (CONFIG.lightning.hitSlowRatio ?? 0.5) * hailMul * arcMul;
    }

    // 蜜瓜加速：按剩余时间衰减（和单机公式一致，只是基数换成联机基础速度）
    if (state.boostTimer <= 0) return base * hailMul * arcMul;
    const P2 = CONFIG.player;
    const remain = state.boostTimer / (P2.boostDurationSec || 1);
    const mult = 1 + ((P2.boostMultiplier || 1) - 1) * Math.pow(remain, P2.boostDecay || 1);
    return base * mult * hailMul * arcMul;
  }

  const P = CONFIG.player;

  // [新] 冰雹命中减速：乘在**所有来源的最后**，三种情况一致。
  //   默认 1.0（没被砸）；被冰块砸中后 slowSec(1.5) 秒内是 0.8（-20%）。
  //   ⚠️ 只管**走路速度** —— 冲刺速度在 skill.js 里另算，不吃这个系数
  //      （和"落雷麻痹时惯性不生效"同一个原则：保命手段不能被天气反过来削）。
  const hailMul = getHailSlowMul();

  // [新] 三选一增益的移速加成：乘在最后（和冰雹减速同级）。
  //   没有增益时恒为 1，不影响原有手感。
  const gainMul = getGainSpeedMul();

  // 被电弧命中：减速 20%，1 秒内线性恢复（和冰雹同级，乘在最后）
  const arcMul = state.arcSlowTimer > 0 ? state.arcSlowMul : 1;

  // 被落雷劈中：速度被压到 lightning.hitSpeed（默认 2 米/秒），持续 hitSlowSec 秒。
  // 用 Math.min 是保证只会让人变慢 —— 万一基础速度本来就比 hitSpeed 还低，不会反而加速。
  // 注意这个减速**会盖过蜜瓜加速**：被劈中时蜜瓜的 2 倍速也救不了你。
  if (player && player.userData.stunTimer > 0) {
    return P.baseSpeed * (CONFIG.lightning.hitSlowRatio ?? 0.5) * hailMul * gainMul * arcMul;
  }

  if (state.boostTimer <= 0) return P.baseSpeed * hailMul * gainMul * arcMul;

  const remain = state.boostTimer / P.boostDurationSec;
  const mult = 1 + (P.boostMultiplier - 1) * Math.pow(remain, P.boostDecay);
  return P.baseSpeed * mult * hailMul * gainMul * arcMul;
}

/** 移速 / 体力的基准值 —— 启动时读一次。之后再改 CONFIG 都基于它重算，
 *  否则每局叠加一次，玩到后面会越叠越高。 */
const BASE_SPEED = CONFIG.player.baseSpeed;
const BASE_STAMINA = CONFIG.player.staminaMax;

/** 联机大厅当前页（从 1 开始） */
let lobbyPage = 1;
/** 当前所在房间号 */
let currentRoomId = null;
/** 换位申请的应答定时器（AI 模拟答复 / 6 秒超时兜底），离开房间要清掉 */
let swapTimer = null;
let swapHardTimer = null;   // 6 秒超时兜底

/** 正在改名的槽位号（null = 没有） */
let renamingSlot = null;

// 天空云的漂移需要连续时间（重开一局不重置，否则云会跳一下)
let skyTime = 0;
const _skySun = new THREE.Vector3();

/** 敌人（月城柳）的第一人称相机 —— 完全独立于 cameraFPV，
 *  这样切视角时不会碰玩家的头骨绑定 / 朝向，反之亦然。 */
const enemyCam = new THREE.PerspectiveCamera(
  CONFIG.camera.fov, window.innerWidth / window.innerHeight,
  CONFIG.camera.near, CONFIG.camera.far
);
// [联机] 观战专用相机：直接看着目标，不绑到任何角色骨骼上
const spectateCam = new THREE.PerspectiveCamera(
  CONFIG.camera.fov, window.innerWidth / window.innerHeight,
  CONFIG.camera.near, CONFIG.camera.far
);
const _specLook = new THREE.Vector3();

const _enemyEye = new THREE.Vector3();
const _enemyLook = new THREE.Vector3();
const _enemyBack = new THREE.Vector3();

/**
 * 更新敌人相机。
 *   联机模式：相机是头骨的子级 → 位置和朝向都由骨骼决定，这里只补固定偏移。
 *   观察模式：看向星见雅。
 * @returns {THREE.PerspectiveCamera}
 */
function updateEnemyCamera(e, p, yawOverride = null, pitchOverride = null) {
  const camYaw = yawOverride ?? input.yaw;
  const camPitchIn = pitchOverride ?? input.pitch;
  const ud = e.userData || {};

  // 位置：跟随头骨的世界坐标（"绑在她头上" = 跟着头走，不是做父子级挂载）
  if (ud.headBone) {
    ud.headBone.getWorldPosition(_enemyEye);
    _enemyEye.y += CONFIG.online.hunter.eyeOffsetY + (ud.headToEyeY ?? 0.05);
  } else {
    // 月城柳模型没有 spine006 这类命名骨骼（301 个节点里找不到），
    // 只能用固定眼高 —— 不能用包围盒高度：她的模型带武器/特效，
    // 包围盒会高出一大截，算出来的"眼睛"直接飘到头顶上方。
    _enemyEye.copy(e.position);
    _enemyEye.y += CONFIG.online.hunter.eyeHeight;
  }
  // 相机沿视线**反方向**后移（默认 2cm）：贴脸太近时能看到自己的睫毛/头骨内壁
  if (state.onlineMode) {
    const back = _enemyBack.set(0, 0, 1).applyAxisAngle(UP_AXIS, camYaw);
    _enemyEye.addScaledVector(back, CONFIG.online.hunter.camBackOffset || 0);
  }
  enemyCam.position.copy(_enemyEye);

  if (state.onlineMode) {
    // 联机抬头有上限（默认 10°）：平视为 0，鼠标继续上滑也不会超过
    const upLimit = CONFIG.online.hunter.maxPitchUpDeg * Math.PI / 180;
    const pitch = Math.min(camPitchIn, upLimit);
    enemyCam.rotation.set(pitch, camYaw, 0, 'YXZ');
  } else {
    _enemyLook.copy(p.position);
    _enemyLook.y += 1.1;
    enemyCam.lookAt(_enemyLook);
  }

  return enemyCam;
}

// ===================== 状态切换 =====================
/**
 * [联机] 右上角「当前速度」面板。
 *   显示的是**可移动速度**（基础速度 × 各种倍率），不是实际位移速度 ——
 *   所以站着不动时也能看到"现在跑起来能跑多快"。
 *   自己的值用本地实时计算，对方的用网络上报值，两边看到的数字一致。
 */
function renderSpeedPanel() {
  const panel = document.getElementById('speedPanel');
  if (!panel) return;

  const show = state.onlineMode
    && (state.mode === 'playing' || state.mode === 'paused')
    && net.isLobbyConnected();
  panel.hidden = !show;
  if (!show) return;

  // ---- 自己这一侧 ----
  let mySpd;
  if (state.onlineRole === 'hunter') {
    mySpd = (CONFIG.online.hunter.speed || 0) * (enemy ? (enemy.userData.slowMultiplier || 1) : 1);
  } else {
    mySpd = state.currentSpeed || CONFIG.online.escape.speed || 0;
  }

  // ---- 对方（按座位找）----
  const peers = [...net.getPeers().entries()];
  const hunterPeer = peers.find(([, q]) => q.seat === 'hunter');
  const escPeer = peers.find(([, q]) => q.seat && q.seat !== 'hunter');

  const hunterSpd = state.onlineRole === 'hunter' ? mySpd : (hunterPeer ? hunterPeer[1].spd : 0);
  const escapeSpd = state.onlineRole === 'hunter' ? (escPeer ? escPeer[1].spd : 0) : mySpd;

  const hEl = document.getElementById('spHunter');
  const eEl = document.getElementById('spEscape');
  const slowed = (state.onlineRole !== 'hunter') && (state.playerStun > 0);
  if (hEl) hEl.textContent = hunterSpd > 0 ? hunterSpd.toFixed(2) + ' m/s' : '—';
  if (eEl) {
    eEl.textContent = escapeSpd > 0 ? escapeSpd.toFixed(2) + ' m/s' : '—';
    eEl.style.color = slowed ? '#ff8a6a' : '#fff';
    eEl.textContent += slowed ? ' ↓' : '';
  }
}

function setMode(next, result = null) {
  state.mode = next;
  // ⚠️ gameover 不传 result 时**保持原值**：
  //    之前无条件覆盖会把调用方刚设好的 state.result = 'win' 清成 null，
  //    导致"投降了但另一边显示被抓住"。
  if (!(next === 'gameover' && result === null)) {
    state.result = result;
  }

  // [联机] 暂停 = 只冻结我的输入（世界继续跑）。
  //   单机暂停本来就不推进世界，这里同样清空按键，行为一致。
  if (next === 'paused') {
    input.frozen = true;
    input.keys = {};               // 清掉"暂停时还按着 W"的残留
    input.skillQueued = false;
    input.extSkillQueued = false;
    input.smallSkillQueued = false;
    input.voteYesQueued = false;
    input.voteNoQueued = false;
  } else if (next === 'playing') {
    input.frozen = false;
  } else if (next === 'gameover' || next === 'menu') {
    // 暂停中被打死 / 投降 → 结算界面也必须解冻，否则回房间后动不了
    input.frozen = false;
    input.remoteFrozen = false;
    input.keys = {};
  }

  // [重要] 先记录、再渲染：
  //   结算界面要显示"新纪录"，而新纪录是 recordRun 算出来的。
  //   原来顺序反了 → 界面上永远看不到新纪录（数据是上一局的）。
  if (next === 'gameover') recordRun();

  setUIMode(next, state);

  // 右上角俯视小窗的边框：只在"真的在渲染小窗"时显示
  //   （单机看 debugTopView 开关，联机恒开）
  {
    const tvf = document.getElementById('topViewFrame');
    if (tvf) {
      const show = (CONFIG.game.debugTopView || state.onlineMode) && next === 'playing';
      tvf.hidden = !show;
    }
  }

  if (next === 'playing') {
    // 指针锁定必须在用户手势里调用（下面的按钮点击本身就是手势）。
    // Chrome 113+ 起 requestPointerLock() 返回 Promise，锁定失败会 reject，
    // 不接住就是一条未捕获异常。失败也不致命：点一下画面就能重新锁定。
    const p = renderer.domElement.requestPointerLock();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    showWeather();          // [新] 回到游戏：天气表现重新显示
  } else if (next === 'picking') {
    // 抽取增益：**不隐藏天气**（画面要停在当前天气上），
    // 但要释放指针锁，否则鼠标被锁住就没法点格子选增益。
    if (document.pointerLockElement) document.exitPointerLock();
  } else if (document.pointerLockElement) {
    document.exitPointerLock();
    // [新] 离开游戏（暂停/结算/回菜单）：把天气表现藏起来 + 还原环境光。
    // [联机] 暂停只是"我停手"，世界照常运转 → 天气必须继续显示，不能藏
    if (!(state.onlineMode && next === 'paused')) hideWeather();
  } else {
    if (!(state.onlineMode && next === 'paused')) hideWeather();
  }
}

/**
 * 重开一局。
 * @param usePick true = 采用开始界面选的天气；false/不传 = 随机。
 *   需求：**只有开始界面能指定天气，游戏里点重来一律随机**。
 */
function resetGame(usePick = false) {
  resetPlayer(player);          // 含技能冷却清零
  resetEnemy(enemy);            // 含减速惩罚清零
  resetTerrain(scene);          // [新] 地形每局重新生成（和障碍物、蜜瓜一样换局换地图）
  resetObstacles(scene);        // 障碍物重新随机位置（会坐在新的地形高度上）
  // ⚠️ 天气必须在 refreshItems **之前**定下来。
  //   蜜瓜要按"本局天气"决定抬不抬（暴雪抬 0.3 米，见 config.item.itemLiftY）。
  //   原来这两行是反的 —— 那时蜜瓜读到的是**上一局**的天气（首局读到初始值），
  //   会出现"这局暴雪、蜜瓜却贴在地面（或者反过来：这局晴天、蜜瓜却吊在半空）"。
  //   另外 resetObstacles 之后才 applyRandomWeather 也是对的：
  //   暴雪的屋顶积雪是照当前这批障碍物建的。
  // [新] 应用难度 —— 必须排在下面这些**读配置**的动作之前：
  //   applyDifficulty() 是直接改 CONFIG（敌速 / 落雷间隔 / 蜜瓜刷新），
  //   改完再让 refreshItems / resetLightning 去读，读到的才是本局难度对应的值。
  // [联机] 联机模式没有难度区分，只用天气/时间 —— 固定按 normal 应用，
  //   免得沿用上一局单机选的困难档（敌人加速 / 落雷更密）。
  applyDifficulty(state.onlineMode ? 'normal' : getPickedDifficulty());
  // ⚠️ 敌人增益必须在 applyDifficulty **之后**抽 —— 这个函数只改 CONFIG.difficulty.current，
  //    放在前面的话读到的还是上一局的难度（困难→普通时会误发增益）。
  rollEnemyBuff(enemy);

  applyRandomWeather(usePick ? getPickedWeather() : null);   // 开始界面选的 or 随机
  refreshItems(scene);
  clearEffects(scene);          // 清掉上一局残留的碎片
  resetLightning();             // 清掉落雷的预警圈 / 闪电，倒计时归零

  state.survivedSec = 0;
  state.runRecorded = false;      // 新一局：允许重新记录
  clearEscapeClones();            // 清掉上一局克隆出来的星见雅
  // 新一局复位视角到玩家（否则上一局切到月城柳，这局一进来就是空视角）
  //   ⚠️ 联机测试模式要跳过：那边开局就是「操控月城柳、视角在追捕者」，
  //      在这里复位会把 startOnline 刚设好的 viewTarget='enemy' 又改回 player，
  //      结果玩家操控的是月城柳，看到的却是星见雅的视角。
  if (!state.onlineMode && state.viewTarget !== 'player') {
    state.viewTarget = 'player';
    if (enemy) enemy.visible = true;
  }
  resetGains();   // [新] 三选一增益清零（新一局从零开始）
  resetBuffBar();
  resetExtSkills();   // [新] 额外技能清空
  resetExtBar();
  state.boostTimer = 0;
  state.itemTimer = 0;
  // [调试] 开局送 N 个（CONFIG.game.debugStartMelon，0 = 正常从零开始）。
  //   设成 5 时图标一进游戏就是满的、F 徽章亮起，用来直接验证蜜瓜炮。
  state.melonCount = CONFIG.game.debugStartMelon || 0;
  state.melonPop = 0;
  resetMelonHUD();
  resetMelonShot();   // [新] 清掉上一局还在飞的蜜瓜
  resetStamina();           // [新] 新一局体力回满
  resetWeatherHUD();
  resetDifficultyHUD();
  // [联机] 初速用联机配置，不引用单机数值
  state.currentSpeed = state.onlineMode ? CONFIG.online.escape.speed : CONFIG.player.baseSpeed;
  state.enemySlow = 1;
  state.arcSlowMul = 1;
  state.arcSlowTimer = 0;
  resetEnemyBuff();
  state.playerStun = 0;
  state.cooldownNotice = 0;
  state.cooldownNoticeText = '';
  state.skillHitFlash = 0;
  state.loseReason = null;
  state.result = null;          // 上一局的胜负不能带进这一局
  // 技能机制随模式切换：单机=抽取次数，联机=冷却回充
  setExtOnlineMode(state.onlineMode);
  state.hitFlash = 0;
  // 被时停 / 冰冻的控制状态也要清，否则新一局开局就动不了
  remoteControl.timeStop = 0;
  remoteControl.freeze = 0;
  input.remoteFrozen = false;
  // 抓捕判定的时间戳（开局保护期用）
  state._catchCheckAt = 0;
  state._onlineStartedAt = performance.now();

  // 清掉地图碰撞用的"上一帧位置"，否则重开第一帧会拿上局的坐标去解算
  player.userData.mapPrevX = undefined;
  player.userData.mapPrevZ = undefined;
  enemy.userData.mapPrevX = undefined;
  enemy.userData.mapPrevZ = undefined;

  // [改] Tab 切换视角已取消，只剩第一人称，所以这里不再需要重置视角模式。
  input.yaw = 0;
  input.pitch = 0;

  renderHUD(state, getSkillHUD(player));
  renderMelonHUD(state.melonCount, state.melonPop);
  renderStamina();          // [新] 右下角体力条
  renderWeatherHUD(getWeather());
  renderDifficultyHUD(getDifficulty());
}

/**
 * 把这一局的成绩写进当前存档。
 * 没有存档（理论上不会发生，因为进游戏必须先选存档）就静默跳过。
 */
function recordRun() {
  if (state.onlineMode) return;           // 联机测试局不计入存档
  if (state.runRecorded) return;          // 同一局只记一次
  const slot = getActiveSlot();
  if (!slot) return;
  state.runRecorded = true;
  const r = recordGame(slot, {
    time: state.survivedSec,
    melon: state.melonCount,
    caught: state.result === 'lose',
    weather: `${CONFIG.weather.current}|${CONFIG.weather.isNight ? 'night' : 'day'}`,
    difficulty: getDifficulty().id
  });
  state.lastRecord = r;
  if (r.gainedPoints > 0) {
    console.log(`[存档] 槽位 ${slot}：+${r.gainedPoints} 积分` +
      (r.isBestTime ? '，新纪录！' : ''));
  }
}

/**
 * 进入游戏。
 * 困难模式会先弹「敌人增益说明」，玩家点确认后才真正开始。
 */
/** 重新渲染大厅当前页 */
function refreshLobby() {
  // [联机·网络] 连了服务端就用服务端的房间列表（跨浏览器可见）
  if (net.isLobbyConnected()) {
    const all = net.getRoomsCache();
    const per = PAGE_SIZE || 6;
    const max = Math.max(1, Math.ceil(all.length / per));
    if (lobbyPage > max) lobbyPage = max;
    const start = (lobbyPage - 1) * per;
    renderLobby({
      page: lobbyPage,
      totalPages: max,
      rooms: all.slice(start, start + per)
    });
    return;
  }

  const max = totalPages();
  if (lobbyPage > max) lobbyPage = max;
  renderLobby({
    page: lobbyPage,
    totalPages: max,
    rooms: roomsOnPage(lobbyPage)
  });
}

const _zeroDir = new THREE.Vector3(0, 0, 0);   // 真正的零向量（别用 (0,0,1)，lengthSq 不为 0）

// ===================== [联机测试] 多个星见雅占位 =====================
//   房间里有多少个逃脱者，场景里就该有多少个星见雅。
//   玩家模型本身算 1 个，剩下的用骨骼克隆补 —— 只播待机，不做任何移动。
const escapeClones = [];

function clearEscapeClones() {
  for (const c of escapeClones) scene.remove(c);
  escapeClones.length = 0;
}

/**
 * @param {number} extra 需要额外克隆的个数（不含玩家自己）
 */
const DEBUG_NO_CLONES = false;  // true = 不出克隆体（排查用）

function spawnEscapeClones(extra) {
  clearEscapeClones();
  if (DEBUG_NO_CLONES) {
    console.log('[联机] 调试模式：克隆已禁用（用于排查重影）');
    return;
  }
  if (!player || extra <= 0) return;

  const clips = player.userData.animations || [];
  const base = player.position.clone();
  const total = extra + 1;

  for (let i = 0; i < extra; i++) {
    // ⚠️ SkeletonUtils.clone 内部会 JSON.stringify(source.userData) 做深拷贝，
    //    而 player.userData.mixer 是 AnimationMixer → AnimationAction → _mixer 循环引用，
    //    直接序列化会抛 "Converting circular structure to JSON"。
    //    所以克隆时先把 userData 换成空对象，克隆完再还原。
    const savedUserData = player.userData;
    player.userData = {};
    let c;
    try {
      c = skeletonClone(player);
    } finally {
      player.userData = savedUserData;
    }

    // ⚠️ cameraFPV 挂在玩家头骨下面，克隆会连相机一起复制一份 —— 必须摘掉，
    //    否则场景里多出几个相机（虽然不影响渲染，但会跟着骨骼乱跑）。
    const cams = [];
    c.traverse((o) => { if (o.isCamera) cams.push(o); });
    for (const cam of cams) cam.removeFromParent();

    // 围在玩家周围（半径 1.3 米）—— 都在同一开局点附近，但不是完全重合，
    //   否则 4 个人叠在一处看不出数量，还会 Z-fighting 闪烁。
    // 围在玩家周围，半径 1.5 米（相邻两人间距约 2.6 米，看得清是几个人）
    const a = (i / Math.max(1, extra)) * Math.PI * 2 + 0.5;
    c.position.set(
      base.x + Math.cos(a) * 1.5,
      base.y,
      base.z + Math.sin(a) * 1.5
    );
    c.rotation.y = player.rotation.y;

    scene.add(c);
    escapeClones.push(c);

    if (clips.length) {
      // ⚠️ 不能随便拿 clips[0] —— 它可能是 run，克隆体会在原地跑步。
      //   优先用玩家**当前**在播的动作（联机模式下是站立），再按名字兜底。
      const idleName = player.userData.curAnim || 'zhanli';
      const arr = clips.find((cl) => cl.name === idleName)
        || clips.find((cl) => /zhanli|idle|stand/i.test(cl.name))
        || clips[0];

      const mixer = new THREE.AnimationMixer(c);
      const action = mixer.clipAction(arr);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.play();
      c.userData.mixer = mixer;
      c.userData.animName = arr.name;
    }
  }

  // 诊断：玩家自己身上挂了几套可见模型（重影常常是这里多了一套）
  let playerMeshes = 0;
  const names = [];
  player.traverse((o) => {
    if (o.isSkinnedMesh || (o.isMesh && o.visible)) {
      playerMeshes++;
      if (names.length < 6) names.push(o.name || '(无名)');
    }
  });
  console.log(`[联机] 场上星见雅 × ${total}（克隆 ${extra}）`);
  console.log(`[联机] 玩家身上的网格数：${playerMeshes} →`, names.join(', '));
}

function updateEscapeClones(dt) {
  for (const c of escapeClones) {
    if (c.userData.mixer) c.userData.mixer.update(dt);
  }
}
const _hunterStep = new THREE.Vector3();

/**
 * [联机测试] 用玩家输入驱动月城柳（追捕者）。
 *   · 移动直接用 updateWorld 里算好的 moveDir（已经按视角转成世界方向）
 *   · 站住时朝向跟鼠标；走动时朝向跟移动方向
 *   · 不走 AI：不寻路、不判抓，先把"追捕者能操作"这件事跑通
 */
function controlHunter(dt, dir, moving) {
  if (!enemy) return;

  const ON = CONFIG.online.hunter;
  const ud = enemy.userData || {};

  // ---- 身体转向：左右鼠标 ----
  //   敌人模型面朝 +Z（enemy.js 用 atan2(dir.x, dir.z) 设朝向），
  //   所以直接用 yaw 即可，不需要像玩家那样减 π。
  enemy.rotation.y = input.yaw + ON.modelYaw;

  // ---- 移动：WASD（数值来自 CONFIG.online，不引用单机）----
  if (moving && dir.lengthSq() > 1e-6) {
    enemy.position.x += dir.x * ON.speed * dt;
    enemy.position.z += dir.z * ON.speed * dt;
  }
  clampToMap(enemy.position);

  // ---- 动画 + 头部俯仰 ----
  //   顺序很关键（实测得出的）：
  //     timeScale = 0 时 action **不会**重写骨骼（three 的 _updateTime(0) 后
  //     PropertyMixer 不 apply），所以不能指望"动画每帧覆盖旧俯仰"。
  //   正确三步：
  //     ① 先把上一帧叠加的俯仰撤掉 → 头骨回到纯动画值
  //     ② 推进动画（跑步时推进时间；站住时 timeScale=0，值不变但保持干净）
  //     ③ 再叠加本帧俯仰
  const hb = ud.headBone;
  // 抬头有上限（默认 10°）：和相机用同一个钳制值，否则头转得比相机多、会脱节
  const upLimit = ON.maxPitchUpDeg * Math.PI / 180;
  const pitchClamped = Math.min(input.pitch, upLimit);
  const p = -pitchClamped * ON.headPitchRatio;

  // ① 撤销上次叠加
  if (hb) hb.rotation.x -= (ud.appliedHeadPitch || 0);

  // ② 推进动画：走动播 run、站住播 daiji（待机）
  //   daiji 只有 1 帧，LoopRepeat 播出来就是一个静止姿势。
  if (ud.mixer) {
    const runA = ud.mainAction;
    const idleA = ud.idleAction;

    if (moving) {
      if (idleA && idleA.enabled) { idleA.enabled = false; idleA.setEffectiveWeight(0); }
      if (runA && !runA.enabled) runA.enabled = true;
      if (runA) {
        runA.setEffectiveWeight(1);
        runA.setEffectiveTimeScale(ON.animSpeed);
      }
    } else {
      if (idleA) {
        if (!idleA.enabled) { idleA.enabled = true; idleA.play(); }
        idleA.setEffectiveWeight(1);
        idleA.setEffectiveTimeScale(1);
      }
      if (runA) {
        // 没有待机动作时退回"定格跑步"（timeScale=0）
        runA.setEffectiveWeight(idleA ? 0 : 1);
        if (!idleA) runA.setEffectiveTimeScale(0);
      }
    }

    ud.mixer.update(dt);
  }

  // ③ 叠加本帧俯仰
  if (hb) {
    hb.rotation.x += p;
    ud.appliedHeadPitch = p;
  }
}

/**
 * 切换第一人称视角：星见雅 ⇄ 月城柳。
 *   挂头骨的绑定模式只能绑玩家，所以切到敌人时先解绑，让相机退回"跟随位置"模式。
 */
function toggleViewTarget() {
  if (!enemy || !player) return;

  if (state.viewTarget === 'player') {
    state.viewTarget = 'enemy';
    // 冻结玩家朝向：记下当前值，切回来时再解冻
    state.lockedYaw = input.yaw;
    // [重要] 完全不碰 cameraFPV / 头骨绑定 —— 玩家那边照常更新，
    //   只是渲染时改用 enemyCam。这样切视角不会让星见雅的头或身体错位。
    // 只隐藏月城柳自己的模型：第一人称相机在模型内部，不隐藏会看到内壁。
    enemy.visible = false;
    console.log('[视角] 已切换到月城柳（追捕者）');
  } else {
    state.viewTarget = 'player';
    enemy.visible = true;
    console.log('[视角] 已切回星见雅（逃脱者）');
  }
}

/**
 * 把当前存档的永久增益写进运行时配置。
 * 每次开局前调用一次 —— 基于 BASE 值重算，不做累加。
 */
function applyPerksToConfig() {
  const sv = getActiveSave();
  const speedUps = (sv && sv.perks && sv.perks.speed) || 0;
  const stamUps = (sv && sv.perks && sv.perks.stamina) || 0;

  CONFIG.player.baseSpeed = BASE_SPEED + 0.1 * speedUps;
  CONFIG.player.staminaMax = BASE_STAMINA + 1 * stamUps;

  if (speedUps || stamUps) {
    console.log(`[增益] 移速 ${CONFIG.player.baseSpeed.toFixed(2)} m/s · 体力上限 ${CONFIG.player.staminaMax}`);
  }
}

function beginGame() {
  // 没有选存档就开局：说明流程被绕过（存档被删了、或者直接调 beginGame）
  //   → 退回标题页并明确提示，而不是静默什么都不发生
  if (!getActiveSave()) {
    setMode('title');
    showNotice('还没有选择存档', '请先新建或读取一个存档');
    return;
  }
  applyPerksToConfig();
  resetGame(true);

  // [联机测试] 重开时把克隆体补回来（resetGame 会先清空）
  if (state.onlineMode) {
    spawnEscapeClones(Math.max(0, state.onlineEscapes - 1));
    if (enemy) enemy.visible = false;
  }
  const buff = enemy?.userData?.buffId;
  if (buff) {
    showBuffIntro(buff);
    setMode('buffIntro');       // 世界冻结，只显示说明面板
  } else {
    setMode('playing');
  }
}

/** 回到开始界面。暂停面板的「重来」走这里 */
function returnToMenu() {
  state.onlineMode = false;
  state.viewTarget = 'player';
  state.onlineRole = 'hunter';
  state.aiming = false;
  state.aimingSmall = false;
  setAimActive(false);                 // 关掉瞄准白圈/光柱
  enemyCam.layers.disable(AIM_LAYER);  // 取消瞄准层可见性（切回单机不该看到）
  delete document.body.dataset.online;    // 界面切回单机形态
  delete document.body.dataset.role;
  if (player) player.visible = true;   // 联机追捕者会隐藏自己，退出必须还原
  if (enemy) {
    enemy.visible = true;
    enemy.userData.buffId = null;      // 联机给的电弧 buff 不能带回单机
  }
  resetEnemyBuff();                    // 电弧状态机也复位
  clearEscapeClones();

  // [联机·网络] 断开并清掉远端占位
  net.disconnect();
  disposeRemoteAvatars();
  document.getElementById('netDebug')?.remove();
  clearFrostOverlay();
  const tvf2 = document.getElementById('topViewFrame');
  if (tvf2) tvf2.hidden = true;
  resetGame();                  // 先把场景恢复干净，再回开始界面
  setMode('menu');
}

// ===================== [联机] 开局准备（选技能 → 就绪） =====================

const ONLINE_SKILLS = [
  { id: 'freeze', name: '冰锥冻结' },
  { id: 'timeStop', name: '时间停止' },
  { id: 'block3', name: '临时障碍' }
];

let readyState = null;      // { players: [{name,isSelf,isBot,skill,ready}], onAllReady }
let pendingOnline = null;   // 已选好阵容、等就绪后真正开局的信息
let lobbyLeft = false;      // 刚点过"离开房间"：忽略迟到的 room 推送

// [联机] 被对方的时停/冰冻控制：这段时间不能动、不能转视角、不能放技能
const remoteControl = { timeStop: 0, freeze: 0 };

// [联机] 追捕者技能冷却（秒）：落雷 20 / 小雷 12 / 电弧 25
const SKILL_CD = { lightning: 20, small: 12, arc: 25 };
const skillCd = { lightning: 0, small: 0, arc: 0 };

function tickSkillCooldown(dt) {
  for (const k of Object.keys(skillCd)) {
    if (skillCd[k] > 0) skillCd[k] = Math.max(0, skillCd[k] - dt);
  }
}
const remoteAvatars = new Map();   // 网络远端玩家：id -> 真实模型实例
const _remotePos = new THREE.Vector3();

/** 清掉所有远端模型（模型是 Group，要 traverse 释放） */
window.__ls = () => getLightningState();
window.__net = net;                 // 调试：手动发网络消息
window.__state = state;
window.__endVote = (r) => endVote(r);

// 调试：在指定位置放一颗大雷（用于联机验证）
if (typeof window !== 'undefined') {
  window.__forceLightningAt = (x, z) => {
    const ctx = {
      playerPosition: enemy ? enemy.position : new THREE.Vector3(),
      moveDir: new THREE.Vector3(), isMoving: false,
      playerYaw: 0, onHit: () => {}, onSecondaryHit: () => {}
    };
    const ok = forceCastAt(ctx, x, z, false);
    if (ok && net.isLobbyConnected()) net.sendAction('lightning', { x, z });
    return ok;
  };
  window.__forceSmallAt = (x, z) => {
    const ctx = {
      playerPosition: enemy ? enemy.position : new THREE.Vector3(),
      moveDir: new THREE.Vector3(), isMoving: false,
      playerYaw: 0, onHit: () => {}, onSecondaryHit: () => {}
    };
    const ok = forceSmallAt(ctx, x, z);
    if (ok && net.isLobbyConnected()) net.sendAction('lightningSmall', { x, z });
    return ok;
  };
}

// 调试：查看本地角色可见性（确认联机没污染单机）
if (typeof window !== 'undefined') {
  window.__vis = () => ({
    mode: state.mode, online: state.onlineMode, role: state.onlineRole,
    player: player ? player.visible : null,
    enemy: enemy ? enemy.visible : null,
    clones: escapeClones.length,
    remotes: remoteAvatars.size
  });
}

// 调试：查看远端模型的动画状态
if (typeof window !== 'undefined') {
  window.__remoteInfo = () => [...remoteAvatars.entries()].map(([id, o]) => ({
    id: id.slice(0, 4),
    pos: [+o.position.x.toFixed(1), +o.position.z.toFixed(1)],
    mixerTime: o.userData.mixer ? +o.userData.mixer.time.toFixed(2) : null,
    hasHead: !!o.userData.headBone,
    headRotX: o.userData.headBone ? +o.userData.headBone.rotation.x.toFixed(3) : null,
    runW: o.userData.runA ? +o.userData.runA.getEffectiveWeight().toFixed(2) : null,
    idleW: o.userData.idleA ? +o.userData.idleA.getEffectiveWeight().toFixed(2) : null
  }));
}

function disposeRemoteAvatars() {
  for (const [, obj] of remoteAvatars) {
    scene.remove(obj);
    obj.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
        else o.material.dispose();
      }
    });
  }
  remoteAvatars.clear();
}

/**
 * 用真实角色模型克隆一个远端玩家。
 * @param {'hunter'|'escape'} seat
 */
function createRemoteAvatar(seat) {
  const src = seat === 'hunter' ? enemy : player;
  if (!src) return null;

  // SkeletonUtils.clone 会 JSON.stringify(userData)，而 mixer 有循环引用 → 先清空
  const saved = src.userData;
  src.userData = {};
  let c;
  try {
    c = skeletonClone(src);
  } finally {
    src.userData = saved;
  }

  // 克隆会把挂在头骨下的相机也复制一份，摘掉
  const cams = [];
  c.traverse((o) => { if (o.isCamera) cams.push(o); });
  for (const cam of cams) cam.removeFromParent();

  c.visible = true;

  // 找头骨（复用单机那套命名优先级）
  c.userData.headBone = findHeadBone(c);
  if (c.userData.headBone) {
    // 记录静止姿态的 X 旋转作为基线：远端动画里没有头部通道，
    //   mixer 不会重置它 → 必须每帧写回"基线 + pitch"，不能用 += 累加
    c.userData.baseHeadX = c.userData.headBone.rotation.x;
  } else {
    console.warn('[联机] 远端模型没找到头骨，头部俯仰不会同步');
  }

  // 动画：跑步 + 待机
  const clips = (saved && saved.animations) || [];
  console.log(`[联机] 远端模型 ${seat}｜clip 数 ${clips.length}：${clips.map((c) => c.name).join(',')}`);
  if (clips.length) {
    const runClip = clips.find((cl) => cl.name === 'run')
      || clips.find((cl) => /run|paobu/i.test(cl.name))
      || clips[0];
    const idleClip = clips.find((cl) => cl.name === 'daiji')
      || clips.find((cl) => /zhanli|idle|stand|daiji/i.test(cl.name))
      || null;

    const mixer = new THREE.AnimationMixer(c);
    const runA = mixer.clipAction(runClip);
    runA.setLoop(THREE.LoopRepeat, Infinity);
    runA.setEffectiveWeight(0);
    runA.play();

    let idleA = null;
    if (idleClip) {
      idleA = mixer.clipAction(idleClip);
      idleA.setLoop(THREE.LoopRepeat, Infinity);
      idleA.setEffectiveWeight(1);
      idleA.play();
    }
    c.userData.mixer = mixer;
    c.userData.runA = runA;
    c.userData.idleA = idleA;
    console.log(`[联机] 远端动画已绑定：run=${runClip.name} idle=${idleClip ? idleClip.name : '无'}`);
  } else {
    console.warn('[联机] 远端模型没有可用的动画 clip');
  }

  scene.add(c);
  return c;
}
let readyTimer = 0;         // AI 就绪计时

function skillName(id) {
  if (id === 'arc') return '电弧';
  const s = ONLINE_SKILLS.find((x) => x.id === id);
  return s ? s.name : '未选择';
}

/** 网络模式：用服务端房间数据渲染准备卡 */
function syncReadyFromServer(room) {
  if (!room || !room.players) return;
  const fighters = room.players.filter((p) => p.seat === 'escape' || p.seat === 'hunter');
  readyState = {
    players: fighters.map((p) => ({
      name: p.name,
      isSelf: p.isSelf,
      isBot: p.isBot,
      isHunter: p.seat === 'hunter',
      skill: p.skill || (p.seat === 'hunter' ? 'arc' : null),
      ready: p.ready
    })),
    onAllReady: null          // 开局由服务端的 startGame 驱动
  };
  renderReadyPanel();
}

function renderReadyPanel() {
  const box = document.getElementById('readyList');
  if (!box || !readyState) return;
  box.innerHTML = '';

  const escapers = readyState.players.filter((p) => !p.isHunter);
  const hunters = readyState.players.filter((p) => p.isHunter);

  // ---- 逃脱者 ----
  const escTitle = document.createElement('div');
  escTitle.className = 'ready-group-title';
  escTitle.textContent = `逃脱者（${escapers.length}）`;
  box.appendChild(escTitle);
  for (const p of escapers) box.appendChild(makeReadyRow(p));

  // ---- 分割线 ----
  if (hunters.length) {
    const sep = document.createElement('div');
    sep.className = 'ready-sep';
    const label = document.createElement('span');
    label.textContent = '追捕者';
    sep.appendChild(label);
    box.appendChild(sep);
    for (const p of hunters) box.appendChild(makeReadyRow(p));
  }
}

/** 渲染一行（逃脱者/追捕者共用；追捕者的技能固定为电弧） */
function makeReadyRow(p) {
  {
    const row = document.createElement('div');
    row.className = 'ready-row' + (p.ready ? ' is-ready' : '') + (p.isSelf ? ' is-me' : '');
    const left = document.createElement('div');
    left.className = 'rr-left';
    const name = document.createElement('div');
    name.className = 'rr-name';
    name.textContent = p.name + (p.isSelf ? '（你）' : '');
    const st = document.createElement('div');
    st.className = 'rr-state' + (p.ready ? ' ready' : '');
    st.textContent = p.ready ? '已就绪' : '未就绪';
    left.appendChild(name);
    left.appendChild(st);
    row.appendChild(left);

    // ---- 别人 / AI：只显示技能名（纯文本），不放任何按钮 ----
    if (!p.isSelf) {
      const sk = document.createElement('span');
      sk.className = 'rr-skill-text';
      sk.textContent = p.skill ? skillName(p.skill) : '—';
      row.appendChild(sk);
      return row;
    }

    // ---- 自己：可选的技能按钮 + 下拉 ----
    const wrap = document.createElement('div');
    wrap.className = 'rr-skill-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rr-skill';
    btn.textContent = (p.skill ? skillName(p.skill) : '选择技能') + ' ▾';
    btn.disabled = p.ready;
    wrap.appendChild(btn);

    if (!p.ready) {
      const menu = document.createElement('div');
      menu.className = 'rr-menu';
      menu.hidden = true;
      // 追捕者只有电弧；逃脱者三种
      const pool = p.isHunter ? [{ id: 'arc', name: '电弧' }] : ONLINE_SKILLS;
      // 已选的排最前
      const list = [...pool].sort((a, b) =>
        (a.id === p.skill ? -1 : 0) - (b.id === p.skill ? -1 : 0));
      for (const sk of list) {
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'rr-opt' + (sk.id === p.skill ? ' is-current' : '');
        opt.textContent = sk.name;
        opt.addEventListener('click', (e) => {
          e.stopPropagation();
          p.skill = sk.id;
          menu.hidden = true;
          renderReadyPanel();
        });
        menu.appendChild(opt);
      }
      wrap.appendChild(menu);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.hidden = !menu.hidden;
      });
    }
    row.appendChild(wrap);

    // 确定按钮
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'rr-confirm';
    ok.textContent = p.ready ? '已确定' : '确定';
    ok.disabled = p.ready || !p.skill;
    if (!p.ready) {
      ok.addEventListener('click', () => {
        if (!p.skill) return;
        if (net.isLobbyConnected()) {
          // 交给服务端：它会在全员就绪时下发 startGame
          net.setReadyReq(p.isHunter ? 'arc' : p.skill);
          p.ready = true;
          renderReadyPanel();
          return;
        }
        p.ready = true;
        renderReadyPanel();
        checkAllReady();
      });
    }
    row.appendChild(ok);

    return row;
  }
}

/** 每一帧：AI 自动选技能并确定 */
function updateReady(dt) {
  if (!readyState) return;
  if (net.isLobbyConnected()) return;   // 网络模式：就绪状态由服务端管理
  readyTimer += dt;
  if (readyTimer < 1.2) return;
  readyTimer = 0;

  let changed = false;
  for (const p of readyState.players) {
    if (!p.isBot || p.ready) continue;
    if (!p.skill) p.skill = ONLINE_SKILLS[(Math.random() * ONLINE_SKILLS.length) | 0].id;
    else { p.ready = true; changed = true; }
  }
  if (changed) renderReadyPanel();
  checkAllReady();
}

function checkAllReady() {
  if (!readyState) return;
  if (net.isLobbyConnected()) return;   // 开局由服务端的 startGame 驱动
  if (!readyState.players.every((p) => p.ready)) return;
  const cb = readyState.onAllReady;
  const players = readyState.players;
  readyState = null;
  const box = document.getElementById('readyList');
  if (box) box.innerHTML = '';
  if (cb) cb(players);
}

/**
 * 全部就绪 → 真正开一局。
 * @param {boolean} isHunter 自己是不是追捕者
 * @param {number} escapes 逃脱者人数
 * @param {object} room 房间
 * @param {Array} list 参战名单（含各自选的技能）
 */
/** 观战可选的目标：真逃脱者 / 追捕者 / 克隆体 */
function spectateTargets() {
  const list = [];
  if (player && player.visible !== false) list.push(player);
  // 追杀者（月城柳）：本地不可见时用远端模型代替
  for (const [, av] of remoteAvatars) list.push(av);
  for (const c of escapeClones) list.push(c);
  if (!list.length && enemy) list.push(enemy);
  return list;
}

function updateSpectateCamera(dt = 0.016) {
  // [联机] 观战 = 用目标玩家的第一人称视角（不是自由相机）
  const peers = [...net.getPeers().entries()]
    .filter(([, q]) => (q.seat === 'hunter' || q.seat === 'escape') && q.pos);
  if (!peers.length) return null;

  if (state.spectateIdx >= peers.length) state.spectateIdx = 0;

  // 左键：切换下一个观战对象
  if (input.mouseLeftClicked) {
    input.mouseLeftClicked = false;
    state.spectateIdx = (state.spectateIdx + 1) % peers.length;
    console.log('[观战] 切换到', peers[state.spectateIdx][1].seat);
  }

  const [id, q] = peers[state.spectateIdx];
  const rc = currentRoomId ? net.getRoomCache(currentRoomId) : null;
  const who = rc && rc.players ? rc.players.find((p) => p.id === id) : null;
  state.spectateName = (who && who.name) || (q.seat === 'hunter' ? '追捕者' : '逃脱者');
  state.spectateId = id;
  state.spectateSeat = q.seat;

  // 第一人称观战：只隐藏"正在被观战的那个人"的远端模型，其他人都正常显示
  for (const [oid, av] of remoteAvatars) {
    av.visible = (oid !== id);
  }

  // 把本地对应角色"挪到"目标的位置和朝向，之后用它的相机
  //   ⚠️ 上报的 yaw 是**模型朝向**，不是视角朝向：
  //      · 追捕者：enemy.rotation.y = input.yaw + PI  ⇒ 视角 = yaw - PI
  //      · 逃脱者：player.rotation.y = input.yaw - PI ⇒ 视角 = yaw + PI
  if (q.seat === 'hunter') {
    if (enemy) {
      enemy.position.set(q.pos.x, q.pos.y, q.pos.z);
      enemy.rotation.y = q.yaw || 0;
    }
    return updateEnemyCamera(enemy, player, (q.yaw || 0) - Math.PI, q.pitch || 0);
  }
  if (player) {
    player.position.set(q.pos.x, q.pos.y, q.pos.z);
    player.rotation.y = q.yaw || 0;
  }
  return updateCamera({
    player,
    yaw: (q.yaw || 0) + Math.PI,
    pitch: q.pitch || 0,
    headBound: false
  });
}

/** [联机] 顶部连接提示：'' = 隐藏。纯展示，不拦截点击。 */
function showConnHint(text) {
  let el = document.getElementById('connHint');
  if (!text) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'connHint';
    el.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);'
      + 'padding:8px 16px;border-radius:999px;z-index:70;pointer-events:none;'
      + 'background:rgba(12,16,24,.86);color:#cfe3ff;font-size:13px;'
      + 'border:1px solid rgba(140,190,255,.32);backdrop-filter:blur(6px)';
    document.body.appendChild(el);
  }
  el.textContent = text;
}

/** [联机] 观战者退出：清状态 + 回大厅（房间保留，只是离开） */
function leaveRoomFromSpectate() {
  state.spectating = false;
  state.onlineMode = false;
  input.remoteFrozen = false;
  input.frozen = false;
  player.visible = true;
  if (enemy) enemy.visible = true;
  clearEscapeClones();
  disposeRemoteAvatars();
  clearFrostOverlay();
  document.body.dataset.online = '';
  document.body.removeAttribute('data-online');
  if (document.pointerLockElement) document.exitPointerLock();
  resetGame();
  lobbyLeft = true;
  if (net.isLobbyConnected()) net.leaveRoomReq();
  currentRoomId = null;
  lobbyPage = 1;
  refreshLobby();
  setMode('lobby');
}

/**
 * [联机] 观战模式：坐在预备区的人进游戏后只能看，不能打。
 *   · 左键在存活角色之间切换视角
 *   · R 键暂停（只有"退出观战 / 返回游戏"两个按钮）
 *   · 游戏结束 → 自动回房间并弹提示
 */
function beginSpectate(msg) {
  const cached = net.getRoomCache(currentRoomId);
  const room = {
    id: currentRoomId,
    map: msg.map || (cached && cached.map) || 'random',
    players: cached ? cached.players : []
  };

  state.onlineMode = true;
  state.onlineRole = 'spectator';
  state.spectating = true;
  state.spectateIdx = 0;
  state.spectateYaw = Math.PI;   // 初始站在目标正后方
  state.onlineEscapes = (msg.players || []).filter((p) => p.seat === 'escape').length || 1;
  state.result = null;
  state.loseReason = null;

  // 地图 / 天气跟所有人一致
  const mapEl = document.getElementById('mapPick');
  if (mapEl && room.map) mapEl.value = room.map;
  setGoldenIndex(Number.isInteger(msg.goldenIndex) ? msg.goldenIndex : -1);

  applyPerksToConfig();
  resetGame(true);

  // 自己两个模型都不可见（不参战）
  if (player) player.visible = false;
  if (enemy) enemy.visible = false;
  spawnEscapeClones(0);

  // 观战时完全冻结输入，只保留左键切视角和 R 暂停
  input.frozen = false;          // R 键要能用
  input.remoteFrozen = false;    // 观战要能读 WASD 移动相机，角色移动另外拦截
  state.spectateOffset = new THREE.Vector3(0, 0, 0);

  document.body.dataset.online = '1';
  document.body.dataset.role = 'spectator';
  setMode('playing');
  console.log('[联机] 进入观战模式');
}

function beginOnlineMatch(isHunter, escapes, room, list) {
  pendingOnline = null;
  try {
    state.onlineMode = true;
    state.viewTarget = isHunter ? 'enemy' : 'player';
    state.onlineEscapes = escapes;

    const mapEl = document.getElementById('mapPick');
    if (mapEl && room.map) mapEl.value = room.map;

    applyPerksToConfig();
    resetGame(true);

    // 技能：清空上一局残留，按准备卡的选择发放（每人 2 次）
    resetExtSkills();
    const mine = list.find((p) => p.isSelf);
    // 只有逃脱者有额外技能；追捕者的 C 是电弧，不进队列
    if (mine && !mine.isHunter && mine.skill) {
      pushExtSkill(mine.skill, 1);   // 开局 1 次，之后靠冷却回充
      console.log(`[联机] 你的额外技能：${skillName(mine.skill)} ×2`);
    }

    // ⚠️ 只给"AI 逃脱者"造克隆体。
    //    真玩家会通过网络同步渲染成远端模型，再克隆就会多出一个站在出生点的假人。
    const botEscapes = list.filter((p) => p.isBot && !p.isHunter).length;
    spawnEscapeClones(Math.max(0, botEscapes));

    // [联机] 非自己操控的角色一律隐藏本地实例，统一由网络远端模型来表现：
    //   · 追捕者视角：本地星见雅隐藏（真的那个走网络），本地月城柳是"我"（相机挂在上面，本来也要隐藏）
    //   · 逃脱者视角：本地星见雅是"我"（第一人称），本地月城柳隐藏（追捕者走网络）
    //   不隐藏的话，场上会同时出现"本地版"和"远端版"两个角色。
    player.visible = !isHunter;
    enemy.visible = false;

    // 两种角色都要打上 arc 标记：
    //   · 追捕者：自己的 C 技能靠状态机推进
    //   · 逃脱者：要在本地看到远端放的电弧，同样需要状态机跑起来（auto=false，不会自己起手）
    if (enemy.userData) enemy.userData.buffId = 'arc';

    if (isHunter) {
      enemyCam.layers.enable(AIM_LAYER);
    }

    document.body.dataset.online = '1';
    document.body.dataset.role = isHunter ? 'hunter' : 'escape';

    // [联机·网络] 位置同步复用大厅那条 WebSocket，不再单开连接
    console.log('[联机] 位置同步已就绪（复用大厅连接）');

    setMode('playing');
    const tvf = document.getElementById('topViewFrame');
    if (tvf) tvf.hidden = false;
  } catch (err) {
    console.error('[联机] 开局失败：', err);
    state.onlineMode = false;
    state.viewTarget = 'player';
    showNotice('开局失败', String(err && err.message ? err.message : err));
    setMode('room');
  }
}

// ===================== [联机] 逃脱者投降投票 =====================

const VOTE_DURATION_SEC = 15;   // 投票有效期
const BOT_YES_CHANCE = 0.8;     // 人机投降概率
const BOT_INITIATE_SEC = 20;    // 人机发起投票的时间

function renderVoteBar() {
  const bar = document.getElementById('voteBar');
  const res = document.getElementById('voteResult');
  if (res) res.hidden = true;
  if (!bar) return;

  const v = state.vote;
  if (!v || !v.active) { bar.hidden = true; return; }

  bar.hidden = false;

  const yes = v.players.filter((p) => p.vote === 'yes').length;
  const setText = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  setText('vbYes', String(yes));
  setText('vbTotal', String(v.players.length));

  const list = document.getElementById('vbList');
  if (list) {
    list.innerHTML = '';
    for (const p of v.players) {
      const span = document.createElement('span');
      const cls = p.vote === 'yes' ? 'yes' : p.vote === 'no' ? 'no' : 'pending';
      span.className = `vb-item ${cls}`;
      span.textContent = `${p.name}:${p.vote === 'yes' ? '已投降' : p.vote === 'no' ? '未投降' : '待定'}`;
      list.appendChild(span);
    }
  }
}

function startVote(initiatorName) {
  // 已经在投票中，或刚结束还在冷却 → 不允许再发起
  if (state.vote && state.vote.active) return false;
  if (state.voteCooldown > 0) return false;

  const n = Math.max(1, state.onlineEscapes);
  const players = [];
  // 自己（逃脱者位）算 1 个，其余补 AI
  for (let i = 0; i < n; i++) {
    const isSelf = i === 0;
    players.push({
      id: isSelf ? 'self' : `bot-${i}`,
      name: isSelf ? '我' : `玩家${i + 1}`,
      isBot: !isSelf,
      vote: null
    });
  }
  state.vote = {
    active: true,
    players,
    remain: VOTE_DURATION_SEC,
    initiator: initiatorName || '我'
  };
  renderVoteBar();
  console.log(`[联机] ${initiatorName} 发起投降投票，${n} 名逃脱者参与`);
  return true;
}

function castVote(name, yes) {
  const v = state.vote;
  if (!v || !v.active) return;
  const p = v.players.find((x) => x.name === name);
  if (!p || p.vote !== null) return;
  p.vote = yes ? 'yes' : 'no';
  console.log(`[联机] ${name} 投票：${yes ? '投降' : '不投降'}`);
  renderVoteBar();
  checkVoteEnd();
}

function checkVoteEnd() {
  const v = state.vote;
  if (!v || !v.active) return;

  const allYes = v.players.every((p) => p.vote === 'yes');
  const anyNo = v.players.some((p) => p.vote === 'no');
  const allVoted = v.players.every((p) => p.vote !== null);

  if (allYes) {
    endVote('surrender');
    return;
  }
  if (anyNo || allVoted) {
    endVote('continue');
  }
}

function endVote(result) {
  const v = state.vote;
  if (!v || !v.active) return;
  v.active = false;

  const bar = document.getElementById('voteBar');
  if (bar) bar.hidden = true;

  state.voteCooldown = 20;   // 投票结束后 20 秒才能再发起

  if (result === 'surrender') {
    console.log('[联机] 全体投降 → 逃脱者认输');
    state.loseReason = 'surrender';
    state.result = 'lose';
    state.vote = null;
    // [联机] 通知对方：他赢了（投降必须让双方同时结束）
    console.log('[联机] 投降 → 发送广播｜onlineMode', state.onlineMode, 'lobby', net.isLobbyConnected());
    if (state.onlineMode && net.isLobbyConnected()) net.surrenderReq();
    setMode('gameover', 'lose');
    return;
  }

  // 继续游戏：显示结果文字，5 秒后消失
  console.log('[联机] 投票结束 → 继续游戏');
  const res = document.getElementById('voteResult');
  if (res) {
    res.textContent = '投票结果为继续游戏';
    res.hidden = false;
  }
  state.voteResultTimer = 5;
  state.vote = null;
}

/** 每帧驱动投票：玩家按键、人机随机、超时 */
function updateVote(dt) {
  if (state.voteCooldown > 0) state.voteCooldown = Math.max(0, state.voteCooldown - dt);

  // 结果文字倒计时（与投票本身独立）
  if (state.voteResultTimer > 0) {
    state.voteResultTimer -= dt;
    if (state.voteResultTimer <= 0) {
      const res = document.getElementById('voteResult');
      if (res) res.hidden = true;
    }
  }

  if (state.onlineMode && state.onlineRole === 'escape') {
    // [改] 取消"20 秒后自动发起投降"：只能由玩家自己在暂停界面发起

    // 玩家按 Y / N
    const key = consumeVote();
    if (key && state.vote && state.vote.active) {
      castVote('我', key === 'yes');
    }
  }

  const v = state.vote;
  if (!v || !v.active) return;

  // 人机随机投票（每个 tick 有概率决定，避免同帧全投完）
  for (const p of v.players) {
    if (!p.isBot || p.vote !== null) continue;
    if (Math.random() < 0.012) {
      castVote(p.name, Math.random() < BOT_YES_CHANCE);
    }
  }

  // 超时
  v.remain -= dt;
  if (v.remain <= 0) {
    endVote('continue');
  }
}

/**
 * [联机] 从游戏里回到**当前房间**（不退出房间）。
 *   和 returnToMenu 的区别只有最后一步：回房间而不是回开始界面。
 */
function returnToRoom() {
  state.onlineMode = false;
  state.viewTarget = 'player';
  state.onlineRole = 'hunter';
  state.aiming = false;
  state.aimingSmall = false;
  state.surrender = false;
  setAimActive(false);
  enemyCam.layers.disable(AIM_LAYER);
  delete document.body.dataset.online;
  delete document.body.dataset.role;
  if (player) player.visible = true;
  if (enemy) {
    enemy.visible = true;
    enemy.userData.buffId = null;
  }
  resetEnemyBuff();
  clearEscapeClones();
  net.disconnect();
  disposeRemoteAvatars();
  document.getElementById('netDebug')?.remove();
  clearFrostOverlay();
  const tvf = document.getElementById('topViewFrame');
  if (tvf) tvf.hidden = true;
  resetGame();

  // [联机] 告诉服务端"我已回房间"，所有人都回来才能再开一局
  if (net.isLobbyConnected()) net.backToRoomReq();

  const room = currentRoomId
    ? (net.isLobbyConnected() ? net.getRoomCache(currentRoomId) : getRoom(currentRoomId))
    : null;
  if (room) {
    renderRoom(room);
    setMode('room');
  } else {
    setMode('menu');
  }
}

/**
 * 被月城柳碰到。
 *
 * [新] **冲刺期间无敌**：技能释放中碰到敌人不会被抓。
 *   只覆盖"冲刺期间"这一小段（默认约 0.22 秒）—— 冲刺一结束就恢复常规判定，
 *   所以"直接冲进敌人怀里"仍然是有风险的，不是无限免疫。
 *
 *   注意 enemy.js 里 catchCooldown 是在调这个回调**之前**就设好的，
 *   所以无敌期间冷却照常走 —— 冲刺结束的下一次判定会正常触发，不会因为无敌把判定"吞掉"。
 */
function onCaught() {
  if (state.mode !== 'playing') return;
  if (player && isDashing(player)) return;      // ← 冲刺期间无敌
  // [新] 增益 2「守护冲刺」：冲刺结束后 2 秒内也无敌
  //   状态存在 gain 的 effects 里，HUD 会一并显示图标 + 倒计时
  if (hasEffect('invulnDash')) return;

  state.loseReason = 'caught';
  setMode('gameover', 'lose');
}

/** 被月城柳的落雷劈中 */
function onLightningHit() {
  if (state.mode !== 'playing') return;

  // 可配置：想恢复成"劈中直接判负"就把 lightning.lethal 改成 true
  if (CONFIG.lightning.lethal) {
    state.loseReason = 'lightning';
    setMode('gameover', 'lose');
    return;
  }

  // 不判负：把星见雅的速度压下来一段时间
  player.userData.stunTimer = CONFIG.lightning.hitSlowSec;
  state.playerStun = CONFIG.lightning.hitSlowSec;
  state.hitFlash = 0.35;   // 屏幕红闪，让玩家明确"我被劈中了"
  console.log(`[联机] 被落雷劈中 → 减速 ${CONFIG.lightning.hitSlowSec}s`);
}

/**
 * 被**侧雷**命中。
 * 侧雷在前进方向的斜前方左右各一处、范围只有 0.8 米 —— 但它不是奖励，而是**惩罚**：
 * 命中后星见雅的冲刺冷却会被**延长** 4 秒（对玩家来说就是"被劈中会让冲刺更晚才能用"）。
 *
 * 效果实现见 skill.js 的 addCooldown()：剩余冷却 +4，上限是满冷却 20 秒。
 * 技能本来就绪（0 秒）时同样生效 —— 会变成 4 秒。
 */
function onSecondaryHit() {
  if (state.mode !== 'playing') return;

  const added = addCooldown(player, CONFIG.lightning.secondary.cooldownAddSec);

  // [反馈] 状态栏把实际加了多少显示出来；已经到满冷却（加不进去）时也要提示，
  //   否则玩家看到"被劈中了却什么都没发生"会以为机制坏了。
  state.cooldownNoticeText = added > 0 ? `冷却 +${added.toFixed(1)}s` : '冷却已满';
  state.cooldownNotice = CONFIG.lightning.secondary.noticeSec;

  // 技能图标闪 0.5 秒红光（时长与计时都由状态驱动，不用 setTimeout，暂停时也会一起冻结）
  state.skillHitFlash = CONFIG.lightning.secondary.hitFlashSec;
}

/**
 * 用地图的碰撞表解算水平移动：不穿墙、贴墙滑行。
 *
 * 为什么要记"上一帧的位置"：解算是"从 A 移到 B 允不允许"，
 * 而移动已经发生了，所以得把上一帧的合法位置存下来当参照（存在 userData 上）。
 * 位置被改动之后地面高度也会变，但不用在这里重新贴地 ——
 * 下一帧的落地逻辑会按新位置把 Y 修正回来（最多差一帧，看不出来）。
 */
function resolveMapWalls(entity, radius) {
  if (!entity || !isCollisionReady()) return;

  const ud = entity.userData;
  const px = ud.mapPrevX === undefined ? entity.position.x : ud.mapPrevX;
  const pz = ud.mapPrevZ === undefined ? entity.position.z : ud.mapPrevZ;

  const r = resolveMovement(px, pz, entity.position.x, entity.position.z, radius);
  entity.position.x = r.x;
  entity.position.z = r.z;
  ud.mapPrevX = r.x;
  ud.mapPrevZ = r.z;
}

/**
 * 把碰撞线画出来（红色），用来直观检查"贴不贴模型"。
 * 懒创建：第一次按 L 才建几何体。
 */
let collisionLineObj = null;
function setCollisionLinesVisible(show) {
  if (!show) {
    if (collisionLineObj) collisionLineObj.visible = false;
    return;
  }
  if (!collisionLineObj) {
    const segs = getSegments();
    if (!segs || !segs.length) {
      console.warn('没有碰撞线可显示');
      return;
    }
    const n = segs.length / 4;
    const pts = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) {
      pts[i * 6] = segs[i * 4];
      pts[i * 6 + 1] = 0.15;              // 抬高一点，免得和地面 z-fighting
      pts[i * 6 + 2] = segs[i * 4 + 1];
      pts[i * 6 + 3] = segs[i * 4 + 2];
      pts[i * 6 + 4] = 0.15;
      pts[i * 6 + 5] = segs[i * 4 + 3];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pts, 3));
    // depthTest 打开：线会被墙正常遮挡 —— 这样"线到底压在哪面墙上"才看得准。
    // （关掉 depthTest 虽然哪里都能看见，但所有线都盖在最上层，反而分不清远近。）
    collisionLineObj = new THREE.LineSegments(
      geo,
      // fog: false —— 调试线不该被雾糊掉，不然远处的线根本看不清
      new THREE.LineBasicMaterial({ color: 0xff2d2d, depthTest: true, fog: false })
    );
    scene.add(collisionLineObj);
    console.log(`已显示 ${n} 条碰撞线`);
  }
  collisionLineObj.visible = true;
}

// ===================== 每帧的世界更新（只在 playing 时执行）=====================
// [新] 增益系统需要能"加蜜瓜 / 加技能"，用宿主对象注入，避免 gain.js 反过来 import main.js
const gainHost = {
  addMelon(n = 1) {
    state.melonCount += n;
    state.melonPop++;
  },
  pushSkill(id, charges = 1) { pushExtSkill(id, charges); }   // [新] 增益 7/9/10
};

/**
 * [新] 弹出三选一增益。
 * ⚠️ 不用 await：updateWorld 必须是同步的（主循环每帧调用）。
 *   用 .then 在选完之后把状态切回 playing。
 */
function beginGainPick() {
  // 需求：2 / 3 这类"待触发"的增益，到下一次抽取时还没用掉就作废
  clearPendings();
  // 需求：额外主动技能（7 / 9 / 10）同样——下次抽取前没用掉就移除
  resetExtSkills();
  const ids = rollThree();
  console.log('[增益抽取] 本次组合 =', ids, '（调试固定组合:', JSON.stringify(CONFIG.gain.debugFixedRoll), '）');
  setMode('picking');                  // 世界冻住（updateWorld 不再执行）
  // ⚠️ 一定要有 catch：抽取界面里任何异常都会让 Promise 永不 resolve，
  //    表现就是"卡在滚动界面、游戏再也不动"。兜底至少要能恢复游玩。
  // [改] 抽取机制改成「100 格按概率 + 手动停止 + 面积判定」，
  //   openGainPick 直接返回判定出的增益 id（不再是三选一的下标）。
  openGainPick().then((res) => {
    if (!res || !res.picked) { setMode('playing'); return; }
    const picked = res.picked;
    // 增益 8「全都要」：拿**另外两列**停下的那两个（不是随机抽）
    if (picked === 'takeAll') {
      const others = (res.all || []).filter((x, i) => i !== res.pickedIdx && x && x !== 'takeAll');
      for (const x of others) applyGain(x, gainHost);
      console.log('[增益] 全都要 → 额外获得:', others.join(', ') || '（无）');
    }
    applyGain(picked, gainHost);
    console.log('[增益] 选中', picked, '→ 当前效果:', JSON.stringify(getActiveEffects()));
    setMode('playing');
  }).catch((err) => {
    console.error('[增益抽取] 界面出错，已跳过本次抽取：', err);
    delete document.body.dataset.gain;
    setMode('playing');
  });
}

function updateWorld(dt, castSkill, extCast, extCycle, melonShoot, smallCast) {
  // [联机] 只有"坐在追捕者位"时才冻结星见雅；逃脱者位是正常操控星见雅
  const onlineHunter = state.onlineMode && state.onlineRole === 'hunter';

  // [关键] 切到敌人视角时，鼠标的 yaw **不能再驱动玩家朝向**
  //   否则转动视角会看到星见雅在原地跟着鼠标转（用户反馈的现象）。
  //   这里给 updatePlayer 传一个冻结的 yaw（切换那一刻的值）。
  //   ⚠️ 必须定义在函数开头 —— 后面 updatePlayer 和第 900 行的相机都要用它，
  //      写在后面会因为 const 的 TDZ 直接抛 ReferenceError。
  const yawForPlayer = state.viewTarget === 'enemy' ? state.lockedYaw : input.yaw;

  // ---- 生存计时与胜利判定 ----
  state.survivedSec += dt;

  // ---- [新] 三选一增益：持续效果倒计时 + 抽取计时 ----
  updateGains(dt);
  renderBuffBar(getActiveEffects());   // [新] 增益图标 + 倒计时（在技能图标上方）
  renderExtBar();                     // [新] 额外技能栏（蜜瓜下方）
  updateHazeImmunity(scene, CONFIG.weather.isNight, dt);   // [新] 增益 4：雾霾视野免疫（带渐变）

  // [新] 额外主动技能：冰锥飞行 / 命中
  updateExtSkills(dt, {
    enemy,
    onHitEnemy: (e) => {
      freezeEnemy(e, CONFIG.gain.freezeSec);
      // [联机] 冰球命中 → 远端追捕者也进入冰冻（不能动 / 不能转视角 / 屏幕结霜）
      if (state.onlineMode && net.isLobbyConnected()) {
        net.sendAction('freeze', { sec: CONFIG.gain.freezeSec });
        // 我这边看到的"远端追捕者"也要变蓝
        const rav = [...remoteAvatars.values()].find((o) => o.userData && o.userData.isHunterModel);
        if (rav) {
          applyIceTint(rav, true);
          rav.userData.iceTimer = CONFIG.gain.freezeSec;
        }
      }
    }
  });
  // [新] G 键：使用队列最上方的技能
  // [新] X 键：在多个额外技能之间轮换
  //   ⚠️ 这里的 extCycle / extCast / melonShoot 是**参数**，由 animate() 在顶层
  //      无条件取走后传进来 —— 不能再在这里调 consume*()，否则暂停时按的键
  //      会一直挂着，恢复游戏第一帧才突然生效。原因见 animate() 里的说明。
  if (extCycle) cycleExtSkill();
  if (extCast) {
    if (state.onlineMode && state.onlineRole === 'hunter') {
      // [联机·追捕者] C = 电弧，朝月城柳面朝方向释放
      if (enemy) {
        if (skillCd.arc > 0) {
          console.log(`[联机] 电弧冷却中，剩余 ${skillCd.arc.toFixed(1)}s`);
          return;
        }
        const dir = new THREE.Vector3(Math.sin(enemy.rotation.y), 0, Math.cos(enemy.rotation.y));
        const ok = forceArc(enemy, dir, scene);
        if (ok) skillCd.arc = SKILL_CD.arc;
        console.log('[联机] C 电弧', ok ? '释放' : '被拒（正在释放中）');
        // [联机] 广播给逃脱者：他能看到同样的预警线和电弧
        if (ok && net.isLobbyConnected()) {
          net.sendAction('arc', {
            x: enemy.position.x, z: enemy.position.z,
            dirX: dir.x, dirZ: dir.z
          });
        }
      }
    } else {
      const qBefore = getExtSkills();
      console.log('[额外技能] 按下 C ｜ 队列:', qBefore.length ? qBefore.map(x => x.id + 'x' + x.charges).join(', ') : '（空！）');
      const used = castExtSkill({ player, enemy, camera: cameraFPV });
      console.log('[额外技能] castExtSkill 返回:', used,
        '｜ 剩余:', getExtSkills().map(x => x.id + 'x' + x.charges).join(', ') || '（空）');
    }
  }
  // [新] F 键：集满蜜瓜后发射一颗，命中敌人即胜利
  //   一次机会：射出去就把计数清零（图标跟着暗回去），需要重新收集
  if (melonShoot) {
    const need = CONFIG.melonShot.needCount;
    if (state.melonCount >= need && !isMelonShotActive()) {
      if (fireMelon(player, cameraFPV)) {
        state.melonCount = 0;
        // [修] 原来这里有一句 `state.melonPop++`，本意是播一下反馈，
        //   但 melonPop 的语义是"**吃到**蜜瓜"，而这里是**消耗**了 5 个 ——
        //   一旦 #melonPop 里填了文字，就会冒出与事实相反的 "+1"。
        //   图标的可见反馈本来就有（ready 类消失、圆盘从满转空、F 徽章收起），
        //   这里不再动 melonPop，语义和画面都保持干净。
        console.log('[蜜瓜炮] 已发射（消耗 ' + need + ' 个）');
      }
    } else if (state.melonCount < need) {
      console.log('[蜜瓜炮] 蜜瓜不足：' + state.melonCount + '/' + need);
    }
  }

  if (getDifficulty().id === 'easy' && tickPickTimer(dt)) {
    beginGainPick();
    return;          // 这一帧就让世界停下来，别再继续更新
  }

  // [联机] 只有"逃脱者"阵营活满时长才算胜利；
  //   追捕者视角也跑同一个计时器，不能让他跟着一起赢。
  const escapeSide = (!state.onlineMode
    || (state.onlineRole === 'escape' && !state.spectating));
  // ⚠️ 观战者不参与胜负判定；这里不能 return（会中断整个 updateWorld）
  if (escapeSide && !state.spectating
      && state.survivedSec >= CONFIG.game.surviveTargetSec) {
    state.survivedSec = CONFIG.game.surviveTargetSec;
    setMode('gameover', 'win');
    // 通知追捕者：他输了
    if (state.onlineMode && net.isLobbyConnected()) {
      net.sendAction('timeUp', {});
    }
    return;
  }

  // [联机] 追捕者：逃脱者活满 = 我输
  //   （由对方的 timeUp 消息触发，见 action 处理）

  // ---- 道具定时刷新 ----
  state.itemTimer += dt;
  if (state.itemTimer >= CONFIG.item.refreshIntervalSec) {
    state.itemTimer = 0;
    refreshItems(scene);
  }

  // ---- 落雷造成的减速倒计时 ----
  // 必须放在取速度之前，本帧才生效
  if (player.userData.stunTimer > 0) {
    player.userData.stunTimer = Math.max(0, player.userData.stunTimer - dt);
    state.playerStun = player.userData.stunTimer;
  }

  // ---- 侧雷命中提示 / 图标闪红的倒计时 ----
  if (state.cooldownNotice > 0) {
    state.cooldownNotice = Math.max(0, state.cooldownNotice - dt);
    if (state.cooldownNotice === 0) state.cooldownNoticeText = '';
  }
  if (state.skillHitFlash > 0) {
    state.skillHitFlash = Math.max(0, state.skillHitFlash - dt);
  }

  // ---- 输入 → 世界空间的移动方向 ----
  forwardVec.set(0, 0, -1).applyAxisAngle(UP_AXIS, input.yaw);
  rightVec.set(1, 0, 0).applyAxisAngle(UP_AXIS, input.yaw);

  moveDir.set(0, 0, 0);
  let isMoving = false;
  // [联机] 观战者不控制任何角色
  const _noMove = state.onlineMode && state.spectating;
  if (!_noMove) {
  if (input.keys['KeyW']) { moveDir.add(forwardVec); isMoving = true; }
  if (input.keys['KeyS']) { moveDir.sub(forwardVec); isMoving = true; }
  if (input.keys['KeyA']) { moveDir.sub(rightVec); isMoving = true; }
  if (input.keys['KeyD']) { moveDir.add(rightVec); isMoving = true; }
  }   // end 非观战

  // ---- E 键 ----
  //   单机：星见雅冲刺（原逻辑，未改动）
  //   联机：月城柳切换落雷瞄准
  if (castSkill) {
    if (onlineHunter) {
      // E = 大雷瞄准；开大雷时自动关掉小雷
      state.aiming = !state.aiming;
      if (state.aiming) state.aimingSmall = false;
      setAimActive(state.aiming);
      console.log(state.aiming ? '[联机] 大雷瞄准' : '[联机] 退出瞄准');
    } else {
      tryCastSkill(player);
    }
  }

  // Q = 小雷瞄准（和大雷互斥，共用同一套白圈/光柱）
  if (smallCast && onlineHunter) {
    state.aimingSmall = !state.aimingSmall;
    if (state.aimingSmall) state.aiming = false;
    setAimActive(state.aimingSmall);
    console.log(state.aimingSmall ? '[联机] 小雷瞄准' : '[联机] 退出瞄准');
  }

  // ---- 玩家：普通移动（冲刺期间由 skill.js 接管，这里会自动跳过）----
  // 电弧减速：1 秒内线性恢复到正常速度
  if (state.arcSlowTimer > 0) {
    state.arcSlowTimer = Math.max(0, state.arcSlowTimer - dt);
    const A = CONFIG.enemyBuff.arc;
    state.arcSlowMul = Math.min(1, state.arcSlowMul + (A.slowAmount / A.slowDurationSec) * dt);
    if (state.arcSlowTimer === 0) state.arcSlowMul = 1;
  }

  const speed = getCurrentSpeed();
  state.currentSpeed = speed;
  // [新] 先推进骨骼动画（写基础姿态），updatePlayer 里的头部俯仰再叠加
  if (player.userData.mixer) {
    const ud = player.userData;
    // 落地段计时器在这边递减（蓄力计时器由 player.js 管，别重复递减）
    if (ud.jumpLandTimer > 0) ud.jumpLandTimer = Math.max(0, ud.jumpLandTimer - dt);

    player.userData.mixer.update(dt);

    // ---- 三段式动画选择（优先级从上到下）----
    //   1. 起跳段（按空格后 0.13s）
    //   2. 浮空段（不在地面；从高处走下来也是这个）
    //   3. 落地段（刚着地 0.18s，可被下一次起跳打断）
    //   4. 跑 / 站
    const am = ud.animMap;
    if (am) {
      // 这个角色**实际**有没有在移动（联机测试里星见雅是静态占位 → 永远 false）
      const animMoving = onlineHunter ? false : isMoving;

      let want;
      if (ud.jumpChargeTimer > 0) want = 'jumpStart';   // 蓄力中（还在地面）
      else if (!ud.isGrounded) want = 'jumpAir';
      else if (ud.jumpLandTimer > 0) want = 'jumpLand';
      // ⚠️ 必须用 animMoving 而不是 isMoving：
      //   联机测试里星见雅是静态占位，她不动，但玩家在按 WASD 操作月城柳。
      //   直接用 isMoving 会让星见雅播跑步动画（原地跑）。
      else if (animMoving) want = 'run';
      else want = 'zhanli';

      // 动画缺失时逐级回退，最后退回站立（保证任何时候都有动作）
      if (!am[want]) {
        if (am.jumpAir) want = 'jumpAir';
        else if (am.zhanli) want = 'zhanli';
        else want = Object.keys(am)[0];
      }

      if (ud.curAnim !== want && am[want]) {
        const prev = am[ud.curAnim];
        const isJumpCut = want === 'jumpStart' || want === 'jumpLand';
        const fade = isJumpCut ? 0.05 : 0.15;   // 跳跃段硬切（0.05），其他柔和过渡
        if (prev) prev.fadeOut(fade);
        am[want].reset().fadeIn(fade).play();
        ud.curAnim = want;
      }
    }
  }
  // [新] 蜜瓜自转（和 HUD 上的蜜瓜一致的手感）。必须在 mixer.update 之后 ——
  //   否则骨骼动画会把这个旋转覆盖掉。
  if (player.userData.melonMesh) player.userData.melonMesh.rotation.y += dt * 0.8;
  if (state.onlineMode && state.spectating) {
    // [联机] 观战：本地角色位置/朝向由 updateSpectateCamera 接管，这里什么都不做
  } else if (onlineHunter) {
    // [联机] 追捕者位：星见雅是静态占位，不读输入
    //   ⚠️ 不能传 player.rotation.y —— updatePlayer 内部会写
    //      player.rotation.y = yaw - π + modelRotationY，
    //      传自身当前值进去会每帧再减一次 π，模型越转越快（看起来像重影）。
    //      这里固定传一个不变的角度。
    updatePlayer(dt, player, _zeroDir, false, 0, Math.PI - CONFIG.player.modelRotationY, true);
  } else {
    updatePlayer(dt, player, moveDir, isMoving, speed, yawForPlayer);
  }

  // ---- [联机·网络] 上报自己 / 应用远端 ----
  if (state.onlineMode && !state.spectating && net.isLobbyConnected()) {
    // 上报（按 sendHz 限频）
    state.netSendAcc += dt;
    const interval = 1 / ((CONFIG.net && CONFIG.net.sendHz) || 20);
    if (state.netSendAcc >= interval) {
      state.netSendAcc = 0;
      const act = isMoving ? 'run' : 'idle';
      // pitch：必须用**相机实际用的值**，不是原始 input.pitch。
      //   追捕者相机把抬头夹到 maxPitchUpDeg（默认 10°），
      //   直接上报 input.pitch 会让别人看到他能一直往上抬。
      let pitchToSend = input.pitch;
      if (state.onlineRole === 'hunter') {
        const upLimit = (CONFIG.online.hunter.maxPitchUpDeg || 10) * Math.PI / 180;
        pitchToSend = Math.min(input.pitch, upLimit);
      }
      if (onlineHunter && enemy) {
        if (!state._posLogged) { state._posLogged = 1; console.log('[联机] 开始上报位置'); }
        const spd = CONFIG.online.hunter.speed * (enemy.userData.slowMultiplier || 1);
        net.sendPos(enemy.position.x, enemy.position.y, enemy.position.z, enemy.rotation.y, act, pitchToSend, spd);
      } else {
        net.sendPos(player.position.x, player.position.y, player.position.z, player.rotation.y, act, pitchToSend, state.currentSpeed || CONFIG.online.escape.speed);
      }
    }

    // 应用远端位置到真实模型（带插值和动画）
    // 不按时间清理：切后台 / 暂停都会让位置流短暂中断，
    // 真掉线由服务端发 peerLeave 处理（见下方 live 检查）

    // 屏幕上的调试提示（不用开控制台）
    {
      let hud = document.getElementById('netDebug');
      if (!hud) {
        hud = document.createElement('div');
        hud.id = 'netDebug';
        hud.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:50;'
          + 'font:12px/1.5 monospace;color:#cfe2ff;background:rgba(10,16,26,.72);'
          + 'padding:6px 10px;border-radius:6px;pointer-events:none;white-space:pre';
        document.body.appendChild(hud);
      }
      // [联机] 观战：左下角显示当前在观战谁
      if (state.onlineMode && state.spectating && state.spectateName) {
        hud.textContent = `观战中：${state.spectateName}`
          + `（${state.spectateSeat === 'hunter' ? '追捕者' : '逃脱者'}）`
          + '\n左键切换  R 暂停';
      } else {
      const arr = [...net.getPeers().entries()];
      hud.textContent = arr.length
        ? arr.map(([id, p]) => `远端 ${id.slice(0,4)} ${p.seat}\n  ${p.pos ? p.pos.x.toFixed(1)+','+p.pos.z.toFixed(1) : '无位置'}  ${p.act||''}`).join('\n')
        : '远端 0 人';
      }
    }

    // 每 2 秒报告一次远端状态（便于确认同步是否在跑）
    state._peerLogAcc = (state._peerLogAcc || 0) + dt;
    if (state._peerLogAcc >= 2) {
      state._peerLogAcc = 0;
      const list = [...net.getPeers().entries()]
        .map(([id, p]) => `${id.slice(0, 6)}${p.pos ? `(${p.pos.x.toFixed(1)},${p.pos.z.toFixed(1)})` : '(无位置)'}`);
      console.log('[联机] 远端 ' + (list.length ? list.join(' ') : '0 个'));
    }
    for (const [id, p] of net.getPeers()) {
      if (!p.pos) continue;

      let av = remoteAvatars.get(id);
      if (!av) {
        av = createRemoteAvatar(p.seat === 'hunter' ? 'hunter' : 'escape');
        if (!av) continue;
        remoteAvatars.set(id, av);
        av.userData.isHunterModel = (p.seat === 'hunter');
        av.position.set(p.pos.x, p.pos.y, p.pos.z);
        console.log('[联机] 远端玩家出现', id, p.seat);
      }

      // 插值：远端 20Hz 上报，直接赋值会一顿一顿的
      _remotePos.set(p.pos.x, p.pos.y, p.pos.z);
      av.position.lerp(_remotePos, Math.min(1, dt * 14));
      av.rotation.y = p.yaw;

      // [联机] 逃脱者视角：把本地月城柳"挪到"远端追捕者的位置。
      //   他不可见，但冰锥 / 电弧 / 落雷的命中判定都要用它当靶子。
      if (state.onlineRole !== 'hunter' && p.seat === 'hunter' && enemy) {
        enemy.position.set(p.pos.x, p.pos.y, p.pos.z);
        enemy.rotation.y = p.yaw;
        av.userData.mixer && null;   // 占位，保持结构清晰
      }

      // 动画：act === 'run' → 跑步，否则待机
      if (av.userData.mixer) {
        const moving = p.act === 'run';
        if (av.userData.runA) av.userData.runA.setEffectiveWeight(moving ? 1 : 0);
        if (av.userData.idleA) av.userData.idleA.setEffectiveWeight(moving ? 0 : 1);
        av.userData.mixer.update(dt);
      }

      // [联机] 远端追捕者被冻住 → 到点解除蓝色
      if (av.userData.iceTimer > 0) {
        av.userData.iceTimer = Math.max(0, av.userData.iceTimer - dt);
        if (av.userData.iceTimer === 0) applyIceTint(av, false);
      }

      // 头部俯仰：写"基线 - pitch"（绝对值，不用 += 累加）
      //   减号原因：第三方观察时头骨的 X 轴和第一人称相机是反向的 ——
      //   直接用 + 会出现"我低头、对面看我抬头"。
      if (av.userData.headBone) {
        av.userData.headBone.rotation.x = (av.userData.baseHeadX || 0) - (p.pitch || 0);
      }
    }

    // [联机] 角色间碰撞：不能穿进对方身体里
    //   · 只推自己（远端位置是网络来的，推它会抖）
    //   · 半径取两人身体半径之和
    if (state.onlineMode && (state.mode === 'playing' || state.mode === 'paused')
        && player && enemy) {
      const R = CONFIG.online.characterRadius || 0.42;
      const mind = R * 2;
      // 只推**自己操控**的那个（远端位置来自网络，推它会抖）
      const self = state.onlineRole === 'hunter' ? enemy : player;
      for (const [, q] of net.getPeers()) {
        if (!q.pos) continue;
        const dx = self.position.x - q.pos.x;
        const dz = self.position.z - q.pos.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.0001 || d >= mind) continue;
        const push = (mind - d) * 0.55;     // 每帧推一部分，别硬拽
        self.position.x += (dx / d) * push;
        self.position.z += (dz / d) * push;
      }
    }

    // [联机] 追捕者抓捕判定：靠近任意远端逃脱者就算抓住
    if (state.onlineMode && state.onlineRole === 'hunter' && enemy
        && (state.mode === 'playing' || state.mode === 'paused')) {
      const R = CONFIG.collision.catchDistance || 1.5;
      const now = performance.now();
      // ① 开局保护期：出生点可能贴得很近，前 2.5 秒不判抓
      const startedAt = state._onlineStartedAt || 0;
      // ② 逃脱者正在冰锥冻结 / 时停的持续期间，免疫抓捕
      const escapeImmune = remoteControl.freeze > 0 || remoteControl.timeStop > 0;
      const inGrace = (now - startedAt) < 2500;
      // ⚠️ 这里不能用 return —— 会直接退出整个 updateWorld，
      //    导致后面的远端清理 / 投票 / 技能 / 体力全被跳过。
      if (!inGrace && !escapeImmune
          && (!state._catchCheckAt || now - state._catchCheckAt > 120)) {
        state._catchCheckAt = now;
        for (const [id, q] of net.getPeers()) {
          if (q.seat === 'hunter' || !q.pos) continue;
          const dx = enemy.position.x - q.pos.x;
          const dz = enemy.position.z - q.pos.z;
          const dy = (enemy.position.y || 0) - (q.pos.y || 0);
          if (dx * dx + dz * dz + dy * dy <= R * R) {
            console.log('[联机] 抓住了', id.slice(0, 4));
            net.sendAction('caught', { targetId: id });
            state.result = 'win';
            state.loseReason = null;
            setMode('gameover', 'win');
            break;
          }
        }
      }
    }

    // 已经不在 peer 列表里的远端（掉线/离开）→ 把模型也删掉，
    // 否则会留下一个"卡在原地不动"的假人。
    const live = net.getPeers();
    for (const [id, obj] of remoteAvatars) {
      if (live.has(id)) continue;
      scene.remove(obj);
      obj.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
          else o.material.dispose();
        }
      });
      remoteAvatars.delete(id);
      console.log('[联机] 远端离开，模型已移除', id.slice(0, 4));
    }
  }

  // [联机] 投降投票
  if (state.onlineMode) updateVote(dt);

  // [联机测试] 克隆出来的星见雅：只推进待机动画
  if (escapeClones.length) updateEscapeClones(dt);

  // ---- 技能：冲刺位移 + 冷却倒计时 ----
  if (!onlineHunter) updateSkill(dt, player);   // 只有追捕者位才冻结星见雅技能

  // [新] 体力恢复（落地 1 秒后开始，每 0.1 秒 +1）
  updateStamina(dt, player.userData.isGrounded);   // 空中不回体力

  // 冲刺期间无敌（见 onCaught），状态栏要显示出来，否则玩家不知道自己正免疫
  state.isInvincible = isDashing(player);

  // ---- 地图墙碰撞（离线烘焙的碰撞表，见 collision.js）----
  // 放在技能位移之后 → 冲刺也会撞墙；放在障碍物之前 → 两套碰撞互不干扰
  resolveMapWalls(player, CONFIG.player.collideRadius);
  resolveMapWalls(enemy, CONFIG.enemy.collideRadius);

  // ---- 玩家与障碍物 ----
  // [改] 冲刺**不再能撞碎障碍物** —— 冲刺中同样被侧面挡住（只能被敌人撞碎）。
  // （脚底 ≥ 障碍物顶面时判定为"已经站上去了"，不做侧面推挤）
  resolvePlayerObstacles(player.position, CONFIG.player.collideRadius, player.position.y);
  clampToMap(player.position);            // 被推出去之后可能越过边界

  // ---- 记录角色的移动路线（敌人沿它追踪，见 enemy-path.js）----
  // 只在移动够了 trailSampleDist 才记一个点，所以不会有密集的冗余点。
  // 必须放在 updateEnemy 之前，本帧的新点本帧就能用上。
  recordPlayerTrail(player.position.x, player.position.z);

  // ---- [新] 时停：从这里开始，敌人 / 障碍物 / 道具 / 落雷 / 天气全部冻结 ----
  //   只有玩家和技能继续走（"只有角色能行动"）。
  // [新] 时停球：先推进扩散（球半径每帧变大），再取全局开关
  updateTimeStop(dt);
  // 时停的 HUD 倒计时从释放后 0.5 秒才开始（扩散初期球还没扫满，先不计时）
  if (consumeHudStart()) setTimedEffect('timeStop', CONFIG.gain.timeStopHudSec);
  const frozen = isTimeStopped();

  // ---- 敌人 ----
  // 时停球没扫到敌人时，敌人照常行动（球外的世界不受影响）
  const enemyFrozen = frozen && isFrozenAt(enemy.position.x, enemy.position.z);
  if (!enemyFrozen) {
    if (onlineHunter) {
      // [联机] 玩家操控月城柳：不走 AI，自己写移动/转向
      controlHunter(dt, moveDir, isMoving);
    } else if (!state.onlineMode) {
      updateEnemy(dt, enemy, player.position, { onCaught });
    } else {
      // [联机] 逃脱者位：AI 追捕者不移动、不追人，但播待机动画（站在那儿不能像雕像）
      const ud = enemy.userData || {};
      if (ud.mixer) {
        const runA = ud.mainAction;
        const idleA = ud.idleAction;
        if (idleA) {
          if (!idleA.enabled) { idleA.enabled = true; idleA.play(); }
          idleA.setEffectiveWeight(1);
          idleA.setEffectiveTimeScale(1);
        }
        if (runA) runA.setEffectiveWeight(0);
        ud.mixer.update(dt);
      }
    }
    // [新] 困难模式「电弧」：自动释放，冷却 20s
    updateEnemyBuff(dt, enemy, player, scene, (mul, sec) => {
      state.arcSlowMul = mul;
      state.arcSlowTimer = sec;
    }, !state.onlineMode);   // 联机：手动按 C 才放
  }
  // [联机] 暂停只断"我的操作"，世界（障碍/道具/落雷/天气）照常推进；
  // 死亡判定另有 `mode !== 'playing'` 守卫，暂停时不会莫名其妙判负。
  const worldActive = state.mode === 'playing'
    || (state.onlineMode && state.mode === 'paused');
  if (!worldActive) return;   // 上面可能已经切成 gameover 了

  // 注：这里原来有一句 resolvePlayerEnemyOverlap(...)，已在代码体检中确认是死代码并删除，
  //     原因见 enemy.js 文件末尾的说明。（当前规则是"碰到即死"，不需要推开玩家。）

  // ---- 月城柳撞毁障碍物：撞碎的同时会短暂减速 ----
  if (!enemyFrozen) {
    const crushedByEnemy = breakObstaclesAt(enemy.position, CONFIG.obstacle.enemyClearRadius);
    if (crushedByEnemy.length > 0) {
      // [联机] 撞碎的如果是"临时障碍"（逃脱者放的路障）→ 减速 40% 持续 2 秒
      const hasTemp = crushedByEnemy.some((b) => b.temp);
      if (hasTemp) {
        applySpeedPenalty(enemy, crushedByEnemy.length, 0.4, 2.0);
        if (state.onlineMode && net.isLobbyConnected()) {
          // 让逃脱者那边也知道"追捕者被路障绊住了"
          net.sendAction('hunterSlowed', { pct: 0.4, sec: 2.0 });
        }
      } else {
        applySpeedPenalty(enemy, crushedByEnemy.length);
      }
      // 技能障碍物的特效由 obstacles.js 内部播（用实际 mesh 高度），这里跳过避免双重
      for (const b of crushedByEnemy) {
        if (!b.temp) burstDebris(scene, b.x, b.y, b.z);
      }
    }
  }

  // [修] 每帧都要同步给 HUD，不能只在撞碎那一刻写一次。
  //      减速是**临时**的、会在 enemy.js 里自动恢复，
  //      只写一次的话 HUD 会永远停在 92% 不动。
  state.enemySlow = enemy.userData.slowMultiplier;

  // ---- 障碍物重生计时 + 碎裂特效 ----
  //   这两个是全局计时（没有单个位置概念），按"玩家是否在球内"近似
  const ambientFrozen = frozen && isFrozenAt(player.position.x, player.position.z);
  if (!ambientFrozen) {
    updateObstacles(dt);
    updateEffects(dt, scene);
  }

  // ---- 道具拾取 ----
  // 吃到蜜瓜分两条处理：
  //   ① 加速：吃到**任意**蜜瓜都生效（保持原有行为）
  //   ② 图标计数：**只有发金光（金色）的那个**才 +1（需求指定）
  // [新] 时停期间**仍然可以拾取蜜瓜**（只是蜜瓜不再自转、金光不脉动）
  {
    const { picked, pickedGolden, pickedPositions } = updateItems(dt, scene, player.position, frozen);
    if (picked > 0) {
      state.boostTimer = CONFIG.player.boostDurationSec;
      // [联机] 告诉别人"这些蜜瓜被吃掉了"（位置唯一，无需索引）
      if (state.onlineMode && net.isLobbyConnected()) {
        for (const pos of pickedPositions) net.sendAction('melonTaken', { x: pos.x, z: pos.z });
      }
    }
    if (pickedGolden > 0) {
      state.melonCount += pickedGolden;
      state.melonPop += pickedGolden;
    }
  }

  // ---- 蜜瓜炮：推进投射物 + 命中判定 ----
  //   命中 ⇒ 直接胜利（和"活满 300 秒"是同一种结算）
  if (isMelonShotActive() && updateMelonShot(dt, enemy)) {
    console.log('[蜜瓜炮] 命中敌人 → 胜利');
    setMode('gameover', 'win');
    return;
  }

  // ---- 加速衰减倒计时 ----
  if (state.boostTimer > 0) {
    state.boostTimer = Math.max(0, state.boostTimer - dt);
  }

  // ---- 月城柳的技能：落雷（主雷 + 侧雷）----
  // 放在最后，这样命中判定用的是本帧玩家移动完之后的位置
  // [新] 时停：落雷打在玩家脚下，所以**玩家在球内时才冻结**（球扫过来才停）
  const lightningFrozen = frozen && isFrozenAt(player.position.x, player.position.z);
  if (!lightningFrozen) {
    // [联机] 落雷改由玩家手动释放：施法者是月城柳，且禁用自动计时
    if (state.onlineMode && enemy) {
      // 联机两条视角判定对象不同：
      //   · 追捕者视角：判定"自己"（月城柳），不能被自己的雷劈 → 回调留空
      //   · 逃脱者视角：判定"自己"（星见雅），命中要减速 / 小雷要加 E 冷却
      const hunterView = state.onlineRole === 'hunter';
      updateLightning(dt, {
        playerPosition: hunterView ? enemy.position : player.position,
        moveDir,
        isMoving: false,
        playerYaw: hunterView ? enemy.rotation.y : player.rotation.y,
        onHit: hunterView ? () => {} : onLightningHit,
        onSecondaryHit: hunterView ? () => {} : onSecondaryHit
      }, false);
    } else {
      updateLightning(dt, {
        playerPosition: player.position,
        moveDir,
        isMoving,
        playerYaw: player.rotation.y,
        onHit: onLightningHit,
        onSecondaryHit
      });
    }
  }

  // ---- 天气：纯表现层的每帧更新（雨丝下落 / 水波扩散 / 雪花飘 / 雪地踩踏恢复）----
  // 用 player.position 当"镜头所在" —— 现在只有第一人称，两者本来就在同一个点，
  // 而且粒子盒子跟着它走，玩家跑到哪头顶都在下。
  // movers 传玩家 + 敌人：需求要求"积雪的消除敌人也能生效"。
  // [新] 时停期间天气粒子也冻住（雨丝悬在空中、涟漪静止）
  //   但雪天例外：仍要更新雪系统，否则玩家踩不出坑。内部会用 frozen 只放行"踩踏"。
  updateWeather(dt, player.position, [player, enemy], frozen);

  // 状态栏要用的坐标（P 键打开后显示，用来报地图边界）
  state.playerX = player.position.x;
  state.playerZ = player.position.z;
}

// ===================== 主循环 =====================
function animate() {
  requestAnimationFrame(animate);
  renderSpeedPanel();

  // [联机] 被冰锥冻住 → 屏幕结霜。**只有追捕者视角**才显示：
  //   逃脱者是释放方，自己屏幕上不该有冰霜。
  {
    const fz = state.onlineRole === 'hunter' ? remoteControl.freeze : 0;
    if (fz > 0) {
      const maxSec = CONFIG.gain.freezeSec || 3;
      // 刚冻上最浓，最后 0.6 秒淡出，避免突然消失
      const strength = Math.min(1, fz / Math.max(0.6, maxSec * 0.35));
      updateFrostOverlay(strength, 0.016);
    } else {
      updateFrostOverlay(0, 0.016);
    }
  }

  // 被落雷劈中的红闪
  {
    let flash = document.getElementById('hitFlash');
    if (!flash) {
      flash = document.createElement('div');
      flash.id = 'hitFlash';
      flash.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:55;'
        + 'background:radial-gradient(circle,rgba(255,60,40,0) 40%,rgba(255,60,40,.45) 100%);'
        + 'opacity:0;transition:opacity .12s';
      document.body.appendChild(flash);
    }
    flash.style.opacity = state.hitFlash > 0 ? '1' : '0';
    if (state.hitFlash > 0) state.hitFlash = Math.max(0, state.hitFlash - 0.016);
  }
  if (!player || !enemy) return;

  timer.update();
  const dt = Math.min(timer.getDelta(), CONFIG.loop.maxDeltaSec);

  // R 键：游玩中 → 暂停，暂停中 → 继续。其他状态不响应。
  if (consumePauseToggle()) {
    // [联机] 观战时 R = 正常暂停面板（按钮换成「继续观战 / 退出观战」）
    if (state.onlineMode && state.spectating) {
      if (state.mode === 'playing') setMode('paused');
      else if (state.mode === 'paused') setMode('playing');
      return;
    }
    if (state.mode === 'playing') setMode('paused');
    else if (state.mode === 'paused') setMode('playing');
  }

  // 这些请求始终取走，避免在菜单里按了键、进游戏后才突然生效
  const castSkill = consumeSkill();
  // [修] C（额外技能）/ X（轮换）/ F（发射蜜瓜）原来是在 updateWorld() **内部**消费的。
  //   但 updateWorld 只在 mode === 'playing' 时执行，于是：
  //     暂停中按 F → 标志一直挂着 → 按 R 恢复，第一帧就自动把 5 个蜜瓜射出去
  //     （方向还是暂停那一刻的相机朝向，玩家根本没机会瞄）。
  //   C / X 同理：暂停时按下，恢复瞬间直接放技能。
  //   这里统一挪到顶层无条件取走，和 castSkill 完全同一个模式。
  const extCast = consumeExtSkillKey();
  const extCycle = consumeExtSkillCycle();
  const melonShoot = consumeMelonShoot();
  const smallCast = consumeSmallSkill();   // [联机] Q 小雷瞄准

  // ---- P：显示/隐藏坐标（开关 = CONFIG.game.debugKeyCoord，当前是【关】）----
  // 导入 3D 地图后，"地图边界在哪"这件事没法凭空知道。
  // 打开这个开关，走到边界的那一点，把画面上显示的坐标报出来即可。
  if (consumeCoordToggle()) state.showCoords = !state.showCoords;

  // ---- L：显示/隐藏碰撞线（开关 = CONFIG.game.debugKeyLines，当前是【关】）----
  // 把烘焙出来的碰撞线画成红色线段叠在场景里，一眼就能看出贴不贴模型。
  // 判断"碰撞乱不乱"不用靠感觉，直接看。
  if (consumeLineToggle()) {
    state.showCollisionLines = !state.showCollisionLines;
    setCollisionLinesVisible(state.showCollisionLines);
  }

  // ---- Tab：显示/隐藏左下角的操作说明 ----
  // （进游戏时默认就是**显示**的 —— 所以第一次按 Tab 的效果是"关掉它"）
  // （Tab 的浏览器默认行为"切焦点"已在 input.js 里 preventDefault 掉了）
  if (consumeHelpToggle()) {
    state.showHelp = !state.showHelp;
    setTipVisible(state.showHelp);
  }

  // [联机] 多人游戏里"暂停"只等于**我自己不做操作**，世界照常运行：
  //   敌人移动、克隆体、落雷、投票计时、存活时间全部继续。
  //   本地输入由 input.frozen 封锁 → 我的角色只会站着播待机。
  //   单机仍是原来的规则：暂停 = 整个世界冻结。
  // 准备卡阶段：只推进"AI 选技能/就绪"的计时，世界不动
  if (state.mode === 'ready') updateReady(dt);

  const worldRunning = state.mode === 'playing'
    || (state.onlineMode && state.mode === 'paused');

  // [联机] 暂停时也要发一次心跳位置，否则对方 10 秒后把我当成掉线，模型会卡住
  if (state.onlineMode && net.isLobbyConnected() && state.mode === 'paused') {
    state.netSendAcc += dt;
    if (state.netSendAcc >= 1) {
      state.netSendAcc = 0;
      let pPitch = input.pitch;
      if (state.onlineRole === 'hunter') {
        const lim = (CONFIG.online.hunter.maxPitchUpDeg || 10) * Math.PI / 180;
        pPitch = Math.min(input.pitch, lim);
      }
      if (state.onlineRole === 'hunter' && enemy) {
        net.sendPos(enemy.position.x, enemy.position.y, enemy.position.z, enemy.rotation.y, 'idle', pPitch,
          CONFIG.online.hunter.speed * (enemy.userData.slowMultiplier || 1));
      } else {
        net.sendPos(player.position.x, player.position.y, player.position.z, player.rotation.y, 'idle', pPitch,
          state.currentSpeed || CONFIG.online.escape.speed);
      }
    }
  }

  if (worldRunning) {
    updateWorld(dt, castSkill, extCast, extCycle, melonShoot, smallCast);
  }

  // 相机和阴影始终更新：冻结时物体本来就不动，画面是静止的，
  // 这样也顺手解决了"菜单界面第一帧该怎么取景"的问题。
  // [改] updateCamera 直接返回它该用的相机，main.js 不再自己判断用哪个。
  // 玩家相机：完全保持原有逻辑（切视角时也不碰它，避免污染玩家状态）
  // [联机] 只更新月城柳的相机，**完全不碰玩家相机**。
  //   ⚠️ updateCamera 在 headBound 模式下每帧写
  //      player.userData.headBone.rotation.x = 基线 - pitch，
  //      联机时若还调用它，星见雅的头就会跟着月城柳的鼠标一起上下转
  //      —— 这正是"两个人同时转头"的原因。联机里星见雅是静态占位，头必须冻结。
  let activeCamera;
  // [联机] 观战：独立相机，直接看着目标
  if (state.onlineMode && state.spectating) {
    activeCamera = updateSpectateCamera(dt) || cameraFPV;
  } else {
  // [联机] 追捕者位才用月城柳相机；逃脱者位和单机一样用星见雅相机
  const hunterView = state.onlineMode
    ? state.onlineRole === 'hunter'
    : state.viewTarget === 'enemy';

  if (hunterView && enemy) {
    activeCamera = updateEnemyCamera(enemy, player);
  } else {
    activeCamera = updateCamera({
      player,
      yaw: input.yaw,
      pitch: input.pitch,
      headBound: isCameraBound()
    });
  }
  }
  updateSun(player.position);
  // [阶段 0] 把太阳方向和雾同步给自研材质（天气会改这两样，必须每帧刷）
  syncStyleUniforms(scene, dirLight, ambientLight);

  // [暂停] 自制天空已关闭（initSky 未调用），这段暂时不执行
  if (false) {
    const W = CONFIG.weather;
    const isHaze = W.current === 'haze';
    const isRainish = W.current === 'rain' || W.current === 'snow' || W.current === 'hail';
    skyTime += dt;
    if (scene.fog) {
      _skySun.subVectors(dirLight.position, dirLight.target.position).normalize();
      updateSky(cameraFPV, {
        dt,
        night: W.isNight ? 1 : 0,
        sunDir: _skySun,
        cloudCover: isHaze ? 0.9 : (isRainish ? 0.88 : (W.isNight ? 0.25 : 0.4))
      });
    }
  }
  renderHUD(state, getSkillHUD(player));
  renderMelonHUD(state.melonCount, state.melonPop);
  renderStamina();          // [新] 右下角体力条
  renderWeatherHUD(getWeather());
  renderDifficultyHUD(getDifficulty());
  // [新] 右上角敌人速度（基础速度 × 减速倍率；减速时数字变蓝）
  //   ⚠️ 必须每帧调用 —— 之前错插到 resetGame 里，只有重置时才刷一次。
  if (enemy) {
    const sm = enemy.userData.slowMultiplier ?? 1;
    const bm = enemy.userData.buffSpeedMul ?? 1;   // 困难模式「加速」增益
    // 注意：catchUpMult（落后补偿）是动态的，不纳入显示 —— 它反映的是"追击压力"，
    //   写进 HUD 会让数字一直跳，看不出真实移速。
    renderEnemySpeed(CONFIG.enemy.speed * sm * bm, sm < 0.999);
  }

  // ---- 主视图 ----
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, window.innerWidth, window.innerHeight);

  if (CONFIG.postfx && CONFIG.postfx.enabled) {
    // [新] 走自家后处理：场景 → 纹理 → 提亮部 → 模糊 → 合成（带辉光和色彩分级）
    const _w = getWeather();
    updatePostFX(dt, (_w && _w.id) || 'clear', CONFIG.weather.isNight);
    renderPostFX(scene, activeCamera);
  } else {
    renderer.render(scene, activeCamera);
  }

  // ---- [联机] 落雷瞄准：白圈 + 落点光柱 ----
  if (state.onlineMode && state.onlineRole === 'hunter' && (state.aiming || state.aimingSmall) && enemy) {
    state.aimPoint = updateAim(enemyCam, enemy.position, heightAt);
  } else if (state.aimPoint) {
    state.aimPoint = null;
  }

  // 冷却计时（联机追捕者）
  if (state.onlineMode) tickSkillCooldown(dt);

  // [联机] 追捕者是玩家操控，不走 updateEnemy —— 冻结 / 减速计时器要手动推进，
  //   否则被冻住永远是蓝的、被减速永远回不来。
  if (state.onlineMode && enemy) tickEnemyTimers(dt, enemy);

  // [联机] 被时停 / 冰冻控制：递减计时，期间封锁输入
  if (state.onlineMode) {
    for (const k of ['timeStop', 'freeze']) {
      if (remoteControl[k] > 0) remoteControl[k] = Math.max(0, remoteControl[k] - dt);
    }
    const controlled = remoteControl.timeStop > 0 || remoteControl.freeze > 0;
    if (controlled !== input.remoteFrozen) {
      input.remoteFrozen = controlled;
      input.keys = {};                 // 立刻松开所有键
      input.skillQueued = false;
      input.extSkillQueued = false;
      input.smallSkillQueued = false;
      console.log('[联机] 被控制', controlled ? '开始' : '结束');
    }
  }

  // ---- [联机] 技能条状态 ----
  if (state.onlineMode) {
    const osE = document.getElementById('osE');
    const osESub = document.getElementById('osESub');
    const osC = document.getElementById('osC');
    const osCSub = document.getElementById('osCSub');

    const osQ = document.getElementById('osQ');
    const osQSub = document.getElementById('osQSub');

    if (osE) osE.classList.toggle('active', state.aiming);
    if (osE) osE.classList.toggle('cooling', skillCd.lightning > 0);
    if (osESub) {
      osESub.textContent = skillCd.lightning > 0
        ? `${skillCd.lightning.toFixed(0)}s`
        : (state.aiming ? '瞄准中' : '点击切换');
    }

    if (osQ) osQ.classList.toggle('active', state.aimingSmall);
    if (osQ) osQ.classList.toggle('cooling', skillCd.small > 0);
    if (osQSub) {
      osQSub.textContent = skillCd.small > 0
        ? `${skillCd.small.toFixed(0)}s`
        : (state.aimingSmall ? '瞄准中' : '点击切换');
    }

    if (osC && osCSub) {
      const st = getArcState();
      const busy = st.phase !== 'idle';
      const cooling = busy || skillCd.arc > 0;
      osC.classList.toggle('cooling', cooling);
      osCSub.textContent = busy
        ? (st.phase === 'travel' ? '释放中' : '准备中')
        : (skillCd.arc > 0 ? `${skillCd.arc.toFixed(0)}s` : '');
    }
  }

  // ---- 右上角俯视小窗 ----
  //   单机：调试开关打开时跟随星见雅（原行为）
  //   联机：**自动开启**，跟随当前操控的角色（月城柳）
  const showTop = CONFIG.game.debugTopView || state.onlineMode;
  if (showTop && player) {
    const pw = CONFIG.game.debugTopViewSize || 300;
    const ph = Math.round(pw * 0.75);
    const margin = 16;
    const px = window.innerWidth - pw - margin;
    const py = window.innerHeight - ph - margin;   // gl 原点在左下角 → 这里是右上角

    // 追捕者位看月城柳，逃脱者位看自己（星见雅）
    const tgt = (state.onlineMode && state.onlineRole === 'hunter' && enemy) ? enemy : player;
    topCam.position.set(tgt.position.x, tgt.position.y + 2.5, tgt.position.z);
    topCam.lookAt(tgt.position.x, tgt.position.y + 0.5, tgt.position.z);

    // ⚠️ 第一人称会隐藏操控角色自己的模型（不然相机在模型内部看到内壁），
    //    但俯视小窗**必须看得到自己** —— 它就是用来看走位和朝向的。
    //    所以渲染小窗这一下临时显示，渲染完立刻恢复。
    const wasVisible = tgt.visible;
    tgt.visible = true;

    renderer.setScissorTest(true);
    renderer.setViewport(px, py, pw, ph);
    renderer.setScissor(px, py, pw, ph);
    renderer.render(scene, topCam);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, window.innerWidth, window.innerHeight);

    tgt.visible = wasVisible;
  }
}

// ===================== [阶段 0] 自研材质验证 =====================
// 在玩家出生点前方放两个立方体：左边 three 内置 PBR、右边自研材质，
// 贴同一张程序化贴图，用来 1:1 对比两套光照出来的差别。
//
// 【验收标准】
//   ① 右边能看到清晰的砖格 → 贴图采样正确
//   ② 左上红块 / 右下蓝块位置对 → UV 没镜像
//   ③ 右边上下两面明暗不同 → 半球光生效
//   ④ 右边有明暗分界线 → 硬光生效
//   ⑤ 远处看两个都融进雾里 → 雾同步生效
//
// 【回退】删掉 initGame 里的 addStyleTestCube(...) 一行即可，立方体不会再生成。

/** 程序化贴图：砖格 + 两个角标色块（用来判断 UV 朝向） */
function makeStyleTestTexture() {
  const S = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const g = canvas.getContext('2d');

  g.fillStyle = '#c8b89a';
  g.fillRect(0, 0, S, S);

  // 4×4 砖格
  g.fillStyle = '#8a7f6a';
  for (let i = 0; i <= 4; i++) {
    const p = i * 32;
    g.fillRect(0, p - 1, S, 2);
    g.fillRect(p - 1, 0, 2, S);
  }

  // 角标：左上红、右下蓝。如果 UV 镜像了，这两个会互换位置。
  g.fillStyle = '#e2574c';
  g.fillRect(10, 10, 22, 22);
  g.fillStyle = '#4c7fe2';
  g.fillRect(S - 32, S - 32, 22, 22);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;   // 贴图是 sRGB，必须标对，否则颜色会偏
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

function addStyleTestCube(sceneRef, playerRef) {
  const tex = makeStyleTestTexture();
  const GEO = new THREE.BoxGeometry(1.4, 1.4, 1.4);

  // 玩家朝向 -Z（input.yaw = 0），所以"前方"就是 z - 距离
  const cx = playerRef.position.x;
  const cy = playerRef.position.y + 0.85;
  const cz = playerRef.position.z - 5;

  // ---- 左：three 内置 PBR（对照组，保持原样）----
  const pbrMat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.85,
    metalness: 0.0
  });
  const cubePBR = new THREE.Mesh(GEO, pbrMat);
  cubePBR.position.set(cx - 1.4, cy, cz);
  cubePBR.castShadow = true;
  cubePBR.receiveShadow = true;
  sceneRef.add(cubePBR);

  // ---- 右：自研材质 ----
  const styleMat = createStyleMaterial({ map: tex });
  const cubeStyle = new THREE.Mesh(GEO, styleMat);
  cubeStyle.position.set(cx + 1.4, cy, cz);
  cubeStyle.castShadow = true;      // 投影可以（three 用独立的 depth 材质）
  // ⚠️ 不设 receiveShadow：阶段 0 的 shader 还没采样 shadow map，设了也没用
  sceneRef.add(cubeStyle);

  console.log('[自研材质] 测试立方体已放置：左=PBR 对照，右=自研材质');
}

// ===================== 启动 =====================
async function initGame() {
  try {
    initWorld();
    initAim(scene);   // 落雷瞄准的白圈/光柱（scene 必须先建好）
    setCameraAspect(window.innerWidth, window.innerHeight);
    initPostFX(renderer);                      // [新] 后处理（辉光 + 色彩分级）
    onResize((w, h) => {
      setCameraAspect(w, h);
      enemyCam.aspect = w / h;          // 敌人相机独立，也要跟着窗口变
      enemyCam.updateProjectionMatrix();
      resizePostFX(w, h);
    });
    initInput(renderer.domElement);

    // ---- [联机] 落雷的鼠标释放 ----
    //   左键：在光柱位置释放（只有当瞄准点落在白圈内才有效）
    //   右键：和单机一样用自动落点释放
    //   只在"联机 + 瞄准中 + 正在游玩"时响应，其他情况一律放过。
    renderer.domElement.addEventListener('mousedown', (e) => {
      // 大雷（aiming）和小雷（aimingSmall）都要放行
      if (!state.onlineMode || !(state.aiming || state.aimingSmall) || state.mode !== 'playing') return;
      if (!document.pointerLockElement) return;

      const ctx = {
        playerPosition: enemy ? enemy.position : player.position,
        moveDir: new THREE.Vector3(),
        isMoving: false,
        playerYaw: enemy ? enemy.rotation.y : 0,
        onHit: () => {},
        onSecondaryHit: () => {}
      };

      const isSmall = state.aimingSmall;
      // 联机大雷不带侧雷（小雷由玩家用 Q 单独放）
      const castAt = (x, z) => {
        // 冷却中直接拒绝
        const cdKey = isSmall ? 'small' : 'lightning';
        if (skillCd[cdKey] > 0) {
          console.log(`[联机] ${isSmall ? '小雷' : '落雷'}冷却中，剩余 ${skillCd[cdKey].toFixed(1)}s`);
          return false;
        }
        const ok = isSmall ? forceSmallAt(ctx, x, z) : forceCastAt(ctx, x, z, false);
        if (ok) skillCd[cdKey] = SKILL_CD[cdKey];
        // [联机] 放成功就广播，让逃脱者那边也看到同样的预警圈和闪电
        if (ok && net.isLobbyConnected()) {
          net.sendAction(isSmall ? 'lightningSmall' : 'lightning', { x, z });
        }
        return ok;
      };
      const tag = isSmall ? '小雷' : '大雷';

      if (e.button === 0) {
        // 左键：指定落点
        if (!state.aimPoint) {
          console.log('[联机] 瞄准点不在白圈内，忽略左键');
          return;
        }
        const ok = castAt(state.aimPoint.x, state.aimPoint.z);
        console.log(`[联机] 左键${tag}`, ok ? '成功' : '被拒（正在释放中）',
          `@ (${state.aimPoint.x.toFixed(1)}, ${state.aimPoint.z.toFixed(1)})`);
        e.preventDefault();
      }
      // [改] 右键自动锁定已取消：追捕者的落雷/小雷只能左键瞄准释放
    });

    // [联机] 观战：左键切换视角
    window.addEventListener('mousedown', (e) => {
      if (e.button === 0 && state.spectating) input.mouseLeftClicked = true;
    });

    // 右键菜单在游戏里要屏蔽，否则右键会弹出浏览器菜单
    renderer.domElement.addEventListener('contextmenu', (e) => {
      if (state.onlineMode) e.preventDefault();
    });

    // ---- 导入 3D 地图（最耗时的一步，放最前面并显示进度）----
    // 六分街这个 glb 有 154 MB，本地解析约 2 秒，但真实网络下载要 12 秒~2.6 分钟，
    // 所以必须有进度反馈。
    if (isMap3DEnabled()) {
      const mapInfo = await loadMap3D(scene, (loaded, total) => {
        setBootProgress('正在加载六分街地图…', total ? loaded / total : null);
      });
      if (mapInfo) {
        setBootProgress('正在准备碰撞数据…', 1);
        console.log('地图信息：', mapInfo);
        // 碰撞表是在"烘焙坐标系"里做的（Blender 导入会缩放模型），
        // 所以要带上：地图根节点平移量 + 真实模型包围盒 + map3d 采用的街面高度，
        // 让 collision.js 先算好归一化映射，才能和游戏里的模型对齐。
        await loadCollision(CONFIG.map3d.collisionPath, {
          offset: mapInfo.appliedOffset,
          modelBox: mapInfo.modelBox,
          floorY: mapInfo.floorY
        });
      }
    }

    setBootProgress('正在加载角色…', 1);
    player = await createPlayer();
    // [阶段 3] 角色也换成自研材质（顶点着色器已支持骨骼蒙皮）
    //   用 config.map3d.characterStyleMaterial 控制，方便和 PBR 对比
    if (CONFIG.map3d.characterStyleMaterial !== false) {
      convertMapMaterials(player, { label: '角色' });
    }
    scene.add(player);
    bindPlayerForCamera(player);
    // ⚠️ 先算一次正确位置再绑定（worldToLocal 需要相机已在世界坐标上）
    updateCamera({ player, yaw: input.yaw, pitch: input.pitch, headBound: false });
    bindCameraToHead(cameraFPV);
    // [暂停] 自制天空暂时关闭，以后再做。要恢复就取消下面这行注释。
    // initSky(scene);

    enemy = await createEnemy();
    if (CONFIG.map3d.characterStyleMaterial !== false) {
      convertMapMaterials(enemy, { label: '敌人' });
    }
    scene.add(enemy);

    await initItems();
    refreshItems(scene);
    initObstacles(scene);
  // [联机] 撞碎障碍物 → 广播给房里其他人
  setObstacleBreakHandler(({ x, z }) => {
    if (state.onlineMode && net.isLobbyConnected()) net.sendAction('obstacleBreak', { x, z });
  });
    initLightning(scene);
    initWeather(scene);        // [新] 天气系统（只准备，不生效；开局时 applyRandomWeather 才开）

    // [阶段 0] 自研材质对比立方体：已按要求移除（函数保留在文件里，需要时再调用）
    // addStyleTestCube(scene, player);

    initUI({
      // [通用] 弹提示（ui.js 里 1v多 等未开放项会用到）
      notice: (title, sub) => showNotice(title, sub),
      // [新] 存档流程
      newSave: () => {
        const id = createSlot();
        if (id == null) {
          showNotice('存档已满', '最多只能有 5 个存档，请先删除一个');
          return;
        }
        setActiveSlot(id);
        setMode('menu');
      },
      openSlots: () => {
        renamingSlot = null;
        renderSlots(listSlots());
        setMode('slots');
      },
      pickSlot: (id) => {
        // 列表渲染之后存档可能被删掉了（另一个标签页 / 清过缓存）
        if (!loadSlot(id)) {
          showNotice('这个存档已经不存在了', '请重新选择一个存档');
          renderSlots(listSlots());
          return;
        }
        setActiveSlot(id);
        setMode('menu');
      },
      // ---- 存档管理 ----
      deleteSlot: (id) => {
        const slot = listSlots().find((x) => x.id === id);
        if (!slot || slot.empty) return;
        showConfirm(
          `确定删除「${slot.name}」吗？`,
          '删除后无法恢复',
          () => {
            deleteSlotData(id);
            if (getActiveSlot() === id) clearActiveSlot();   // 删的是当前存档就清掉
            renamingSlot = null;
            renderSlots(listSlots());
          }
        );
      },
      renameSlot: (id) => {
        renamingSlot = id;
        renderSlots(listSlots(), renamingSlot);
      },
      commitRename: (id, name) => {
        renamingSlot = null;
        const clean = (name || '').trim();
        if (!clean) {                          // 空名字：直接取消，保持原名
          renderSlots(listSlots());
          return;
        }
        // 最多 6 个字符（一个汉字算 1），超了截断
        const short = Array.from(clean).slice(0, 6).join('');
        renameSlotData(id, short);
        renderSlots(listSlots());
      },
      cancelRename: () => {
        renamingSlot = null;
        renderSlots(listSlots());
      },
      // ---- 联机大厅 ----
      openLobby: () => {
        lobbyPage = 1;
        // [联机·网络] 进大厅就连服务端，拿到跨浏览器的房间列表
        if (CONFIG.net && CONFIG.net.enabled && !net.isLobbyConnected()) {
          net.connectLobby(null, {
            status: (st) => showConnHint(st === 'slow' ? '正在连接服务器（首次访问约需 30 秒）…' : ''),
            rooms: () => refreshLobby(),
            room: (room) => {
              if (!room) return;
              // 已经离开房间：迟到的房间推送一律忽略
              if (lobbyLeft) return;

              // 准备阶段：只刷新准备卡
              if (state.mode === 'ready') {
                syncReadyFromServer(room);
                return;
              }

              // 已经在游戏里（含暂停/结算）：房间数据变化只更新缓存，绝不切界面。
              //   否则开局后服务端一推 room，玩家就被踢回房间卡片。
              if (state.mode === 'playing' || state.mode === 'paused' || state.mode === 'gameover') {
                currentRoomId = room.id;
                // [联机] 兜底：房间里有"投降"标记且不是我 → 我赢
                if (room.surrenderBy && room.surrenderBy !== net.getLobbySelfId()
                    && (state.mode === 'playing' || state.mode === 'paused')) {
                  console.log('[联机] 房间广播显示对方已投降 → 我方胜利');
                  state.result = 'win';
                  state.loseReason = null;
                  setMode('gameover', 'win');
                }
                return;
              }

              currentRoomId = room.id;
              renderRoom(room);
              setMode('room');
            },
            kicked: (m) => {
              // [联机] 房主开始了，我不在阵容里 → 请出房间并提示
              console.log('[联机] 被请出房间：', m.msg);
              currentRoomId = null;
              lobbyLeft = true;
              setMode('lobby');
              lobbyPage = 1;
              refreshLobby();
              showNotice('游戏已开始', m.msg || '你不在本局阵容中，可以先在大厅等下一局');
            },
            matchEnded: () => {
              // [联机] 这一局结束了：观战者回房间，并弹卡告知
              if (!state.spectating) return;
              console.log('[联机] 观战：本局结束，回房间');
              state.spectating = false;
              state.onlineMode = false;
              input.remoteFrozen = false;
              input.frozen = false;
              if (player) player.visible = true;
              if (enemy) enemy.visible = true;
              clearEscapeClones();
              disposeRemoteAvatars();
              clearFrostOverlay();
              if (document.pointerLockElement) document.exitPointerLock();
              document.body.removeAttribute('data-online');
              document.body.removeAttribute('data-role');
              resetGame();
              const rm = currentRoomId
                ? (net.isLobbyConnected() ? net.getRoomCache(currentRoomId) : getRoom(currentRoomId))
                : null;
              if (rm) {
                renderRoom(rm);
                setMode('room');
              } else {
                setMode('lobby');
              }
              if (net.isLobbyConnected()) net.backToRoomReq();
              showNotice('游戏结束', '本局已经结束，可以等房主开始下一局');
            },
            peerLeave: (m) => {
              // [联机] 对手掉线 / 离开 → 我正在玩的话判我胜利，别让我对着空气打
              if (state.mode !== 'playing' && state.mode !== 'paused') return;
              console.log('[联机] 对手断开', m.id?.slice(0, 6));
              // 只有"阵容里没人了"才算对手掉线（观战者离开不影响）
              const stillThere = [...net.getPeers().values()]
                .some((q) => q.seat === 'hunter' || q.seat === 'escape');
              if (stillThere) return;
              state.result = 'win';
              state.loseReason = null;
              setMode('gameover', 'win');
              showNotice('对手已断开', '对方离开了本局，你获得胜利');
            },
            surrender: (m) => {
              // 对方投降 → 我直接胜利
              if (state.mode !== 'playing') return;
              console.log('[联机] 对方投降 → 我方胜利');
              state.result = 'win';
              state.loseReason = null;
              setMode('gameover', 'win');
            },
            action: (m) => {
              // 远端事件：目前只处理蜜瓜拾取
              if (m.kind === 'melonTaken' && m.data) {
                removeItemAt(m.data.x, m.data.z, scene);
              } else if (m.kind === 'obstacleBreak' && m.data) {
                breakObstacleAt(m.data.x, m.data.z);
              } else if (m.kind === 'timeStop' && m.data) {
                // 只有追捕者会被对方的时间停止冻住（释放者本人不受影响）
                if (state.onlineRole !== 'hunter') return;
                remoteControl.timeStop = m.data.sec || CONFIG.gain.timeStopSec || 3;
                // 视觉同步：在本地的"释放者位置"播一遍扩散球，让双方看到同一个效果
                const src = m.data.x != null
                  ? new THREE.Vector3(m.data.x, m.data.y || 1, m.data.z)
                  : (player ? player.position : new THREE.Vector3());
                startTimeStop(src, remoteControl.timeStop);
                console.log(`[联机] 被时间停止 ${remoteControl.timeStop}s`);
              } else if (m.kind === 'timeUp' && state.mode === 'playing') {
                // 逃脱者活满时长 → 追捕者失败
                if (state.onlineRole === 'hunter') {
                  console.log('[联机] 逃脱者撑满时长 → 追捕者失败');
                  state.loseReason = 'timeout';
                  state.result = 'lose';
                  setMode('gameover', 'lose');
                }
              } else if (m.kind === 'caught' && m.data) {
                console.log('[联机] 收到 caught 消息｜targetId', m.data.targetId,
                  '｜我', net.getLobbySelfId(), '｜mode', state.mode);
                // 追捕者抓住了我（当前 1v1，逃脱者只有一个；targetId 不匹配也认）
                if ((state.mode === 'playing' || state.mode === 'paused')
                    && state.onlineRole !== 'hunter') {
                  console.log('[联机] 被追捕者抓住了（当前 mode', state.mode, '）');
                  state.loseReason = 'caught';
                  state.result = 'lose';
                  setMode('gameover', 'lose');
                }
              } else if (m.kind === 'freeze' && m.data) {
                // 冰锥只冻追捕者；逃脱者是释放方，绝不能因此动不了
                if (state.onlineRole !== 'hunter') return;
                remoteControl.freeze = m.data.sec || CONFIG.gain.freezeSec || 3;
                console.log(`[联机] 被冰锥冻住 ${remoteControl.freeze}s`);
              } else if (m.kind === 'iceCone' && m.data) {
                // 对方发射冰锥：本地也生成一颗（能看到飞过来）
                spawnRemoteIceCone(m.data.x, m.data.y, m.data.z, m.data.angle);
              } else if (m.kind === 'tempBlock' && m.data) {
                // 对方放的临时障碍：本地也立一堵墙
                spawnRemoteBlock(m.data.x, m.data.z, m.data.rotY, m.data.life);
              } else if (m.kind === 'arc' && m.data) {
                // 远端追捕者放电弧：本地用他的位置 + 方向播一遍
                const fake = { position: new THREE.Vector3(m.data.x, 0, m.data.z) };
                const d = new THREE.Vector3(m.data.dirX || 0, 0, m.data.dirZ || 0);
                forceArc(fake, d, scene);
              } else if ((m.kind === 'lightning' || m.kind === 'lightningSmall') && m.data) {

                // 远端追捕者放的雷：在本地播一遍（警告圈 + 闪电），逃脱者能看见并躲开
                const ctx2 = {
                  playerPosition: player ? player.position : new THREE.Vector3(),
                  moveDir: new THREE.Vector3(),
                  isMoving: false,
                  playerYaw: 0,
                  onHit: onLightningHit,        // 被远端追捕者的雷劈中 → 减速（lethal=false 不判负）
                  onSecondaryHit: onSecondaryHit
                };
                if (m.kind === 'lightningSmall') forceSmallAt(ctx2, m.data.x, m.data.z);
                else forceCastAt(ctx2, m.data.x, m.data.z, false);
              }
            },
            swapRequest: (m) => {
              // 有人要和我换位：弹窗问
              showConfirm('换位申请', `${m.fromName} 想和你交换位置，同意吗？`, () => {
                net.resolveSwapReq(m.fromId, true);
                // 座位变化由服务端广播 room 驱动渲染
              }, () => {
                net.resolveSwapReq(m.fromId, false);
              });
            },
            swapResult: (m) => {
              if (m.accepted) {
                showNotice('换位成功', `「${m.byName}」同意了你的申请`);
              } else {
                showNotice('对方拒绝交换', `「${m.byName}」拒绝了你的换位申请`);
              }
            },
            enterReady: (room) => {
              console.log('[联机] 收到 enterReady，玩家数', room && room.players ? room.players.length : 'null');
              // 房主发起准备：所有人切到准备卡
              if (!room) return;
              state.onlineRole = (room.players.find((p) => p.isSelf) || {}).seat === 'hunter'
                ? 'hunter' : 'escape';
              syncReadyFromServer(room);
              setMode('ready');
              console.log('[联机] 进入准备阶段');
            },
            startGame: (msg) => {
              // [联机] 预备区的人：不参战，进游戏后观战
              if (msg.spectator) {
                beginSpectate(msg);
                return;
              }
              // 服务端判定全员就绪 → 大家一起开局
              const me = (msg.players || []).find((p) => p.id === net.getLobbySelfId())
                || (msg.players || []).find((p) => !p.isSelf && p.seat === state.onlineRole);
              const isHunter = me ? me.seat === 'hunter' : state.onlineRole === 'hunter';
              const escapes = (msg.players || []).filter((p) => p.seat === 'escape').length || 1;
              // ⚠️ 地图必须用服务端下发的确定值（房间设成"随机"时，服务端开局那刻才抽）
              const cached = net.getRoomCache(currentRoomId);
              const room = {
                id: currentRoomId,
                map: msg.map || (cached && cached.map) || 'random',
                players: cached ? cached.players : []
              };
              const list = (msg.players || []).map((p) => ({
                name: p.name,
                isSelf: p.id === net.getLobbySelfId(),
                isBot: /^AI/.test(p.name),
                isHunter: p.seat === 'hunter',
                skill: p.skill,
                ready: true
              }));
              console.log('[联机] 服务端下发开局', { isHunter, escapes, goldenIndex: msg.goldenIndex });
              // 金色蜜瓜：所有人用同一个索引
              setGoldenIndex(Number.isInteger(msg.goldenIndex) ? msg.goldenIndex : -1);
              beginOnlineMatch(isHunter, escapes, room, list);
            },
            error: (msg) => showNotice('联机提示', msg)
          }).catch((err) => {
            console.warn('[联机] 大厅连接失败：', err && err.message);
            showConnHint('');   // 收起"正在连接"提示，改弹失败说明
            // 让用户一眼看到：连不上服务端时会退回本地模式（只能看到自己建过的房间）
            showNotice('无法连接联机服务',
              `服务器可能正在唤醒，请稍等 30 秒后重试。\n（${err && err.message ? err.message : '连接失败'}）`);
            refreshLobby();
          });
        }
        refreshLobby();
        setMode('lobby');
      },
      createRoom: () => {
        // [联机·网络] 房间建在服务端，别的浏览器才能看到
        if (net.isLobbyConnected()) {
          // ⚠️ 不传回调：统一交给 openLobby 里那个带"模式判断"的监听器，
          //    否则这里传的简化回调会把 it 覆盖掉，导致准备阶段被强制切回房间界面。
          lobbyLeft = false;
          net.createRoomReq('玩家1');
          return;
        }
        const r = createRoom('玩家1');
        if (!r.ok) {
          showNotice('房间已满', '大厅最多 60 个房间，请先删掉一些');
          return;
        }
        currentRoomId = r.id;
        const j = joinRoom(r.id, '');
        if (!j.ok) {
          showNotice('无法进入', '房间创建失败');
          return;
        }
        renderRoom(j.room);
        setMode('room');
      },
      enterRoom: (id) => {
        if (net.isLobbyConnected()) {
          lobbyLeft = false;
          net.joinRoomReq(id, '');   // 同理：不传回调
          return;
        }
        const r = joinRoom(id, '玩家1');
        if (!r.ok) {
          if (r.reason === 'full') {
            showNotice('人数已满', '这个房间已经有 5 名玩家了');
          } else {
            showNotice('房间不存在', '这个房间可能已经被解散');
          }
          refreshLobby();
          return;
        }
        currentRoomId = id;
        renderRoom(r.room);
        setMode('room');
      },
      nextPage: () => {
        const max = totalPages();
        lobbyPage = Math.min(max, lobbyPage + 1);
        refreshLobby();
      },
      prevPage: () => {
        lobbyPage = Math.max(1, lobbyPage - 1);
        refreshLobby();
      },
      firstPage: () => {
        lobbyPage = 1;
        refreshLobby();
      },
      searchRoom: () => {
        const inp = document.getElementById('roomSearchInput');
        const id = (inp ? inp.value : '').trim();
        if (!/^\d{6}$/.test(id)) {
          showNotice('请输入房间号', '房间号是 6 位数字');
          return;
        }
        const r = searchRoomData(id);
        if (!r.found) {
          showNotice('未搜到该房间', `没有找到房间号 ${id}`);
          return;
        }
        lobbyPage = r.page;
        refreshLobby();
      },
      pickSeat: (seat) => {
        if (net.isLobbyConnected()) { net.setSeatReq(seat); return; }
        if (!currentRoomId) return;
        const r = switchSeat(currentRoomId, seat);
        if (!r.ok) {
          if (r.reason === 'seat-full') showNotice('座位已满', '换一个位置试试');
          return;
        }
        renderRoom(getRoom(currentRoomId));
      },
      renameSelf: () => {
        if (!currentRoomId) return;
        if (net.isLobbyConnected()) {
          // 网络模式下名字由服务端保管：先问当前名，再用输入框改
          const room = net.getRoomCache(currentRoomId);
          const me = room && room.players.find((p) => p.isSelf);
          showPrompt('修改名称', (me && me.name) || '玩家1', 6, (v) => {
            if (v && v.trim()) net.renameReq(v);
          });
          return;
        }
        const room = getRoom(currentRoomId);
        const me = room && room.players.find((p) => p.isSelf);
        if (!me) return;
        showPrompt('修改名称', me.name, 6, (v) => {
          if (!v || !v.trim()) return;
          renameSelf(currentRoomId, v);
          renderRoom(getRoom(currentRoomId));
        });
      },
      leaveRoom: () => {
        if (net.isLobbyConnected()) {
          lobbyLeft = true;
          net.leaveRoomReq();
          currentRoomId = null;
          lobbyPage = 1;
          refreshLobby();
          setMode('lobby');
          return;
        }
        clearTimeout(swapTimer);
        clearTimeout(swapHardTimer);
        swapTimer = null;
        swapHardTimer = null;
        clearSwapState();
        if (currentRoomId) {
          const r = leaveRoom(currentRoomId);
          if (r && r.destroyed) console.log('[联机] 房间已销毁（没有其他玩家）');
        }
        currentRoomId = null;
        lobbyPage = 1;
        refreshLobby();
        setMode('lobby');
      },
      roomSettings: (patch) => {
        if (!currentRoomId) return;
        if (net.isLobbyConnected()) {
          net.roomSettingsReq(patch);   // 服务端改 + 广播，所有人实时更新
          return;
        }
        updateRoomSettings(currentRoomId, patch);
        renderRoom(getRoom(currentRoomId));
      },
      requestSwap: (targetId) => {
        if (!currentRoomId) return;

        // [联机·网络] 申请发给服务端，由对方的客户端弹窗回应
        if (net.isLobbyConnected()) {
          net.requestSwapReq(targetId);
          return;
        }

        const r = requestSwapData(currentRoomId, targetId);
        if (!r.ok) {
          if (r.reason === 'cooldown') {
            showNotice('申请太频繁', `请等待 ${Math.ceil(r.left / 1000)} 秒后再申请`);
          } else if (r.reason === 'busy') {
            showNotice('当前玩家处于被申请状态', '无法再次收到申请');
          }
          return;
        }

        // 单机模拟：AI 在 2~3.5 秒后随机答复（70% 同意）
        //   ⚠️ 不弹"已发送"卡片 —— 弹了会挡住后面的结果卡，玩家要点两次。
        //      同意时座位直接互换（界面上看得出来），拒绝时才弹卡。
        clearTimeout(swapTimer);
        swapTimer = setTimeout(() => {
          if (!currentRoomId) return;
          const accept = Math.random() < 0.7;
          const res = resolveSwap(currentRoomId, accept);
          renderRoom(getRoom(currentRoomId));
          if (res.ok && !res.accepted) {
            showNotice('对方拒绝交换', `「${res.targetName}」拒绝了你的换位申请`);
          }
        }, 2000 + Math.random() * 1500);

        // 6 秒兜底：AI 卡住没答复就按自动拒绝处理
        clearTimeout(swapHardTimer);
        swapHardTimer = setTimeout(() => {
          if (!currentRoomId) return;
          const res = resolveSwap(currentRoomId, false);
          if (res.ok && !res.accepted) {
            renderRoom(getRoom(currentRoomId));
            showNotice('对方未响应', `「${res.targetName}」没有回应，已自动拒绝`);
          }
        }, SWAP_TIMEOUT_MS);
      },
      addBots: () => {
        // [禁] 1v1 模式不需要 AI 占位（会卡在阵容校验里）
        showNotice('暂不支持', '当前模式不需要添加 AI，请让对手坐到逃脱者或追捕者位置');
        return;
        if (net.isLobbyConnected()) { net.addBotsReq(4); return; }
        if (!currentRoomId) return;
        const r = addBotsToEscape(currentRoomId, 4);
        if (!r.ok) {
          if (r.reason === 'full') showNotice('逃脱者已满', '逃脱者区最多 4 人');
          return;
        }
        renderRoom(getRoom(currentRoomId));
      },
      startOnline: () => {
        if (!currentRoomId) {
          showNotice('不在房间里', '请先创建或进入一个房间');
          return;
        }
        // [联机·网络] 房间数据在服务端；本地模拟时读 localStorage
        const room = net.isLobbyConnected()
          ? net.getRoomCache(currentRoomId)
          : getRoom(currentRoomId);
        if (!room || !room.players) {
          showNotice('房间已失效', '这个房间可能已经被解散，请返回大厅');
          return;
        }

        const escapes = room.players.filter((p) => p.seat === 'escape').length;
        const hunters = room.players.filter((p) => p.seat === 'hunter').length;

        // 至少 1 个逃脱、1 个追捕才能开
        if (!escapes || !hunters) {
          showNotice('阵容不完整',
            `当前 逃脱者 ${escapes} 人 · 追捕者 ${hunters} 人\n需要至少各 1 人`);
          return;
        }
        if (room.mode === '1v1' && escapes > 1) {
          showNotice('模式不符',
            `1v1 只能有 1 名逃脱者（当前 ${escapes} 人）\n换成「1v多」或先调整阵容`);
          return;
        }
        // [联机] 先弹"准备卡"：所有人选额外技能并确定后才真正开局
        try {
          const me = room.players.find((p) => p.isSelf);
          const mySeat = me ? me.seat : SEAT.READY;
          const isHunter = mySeat === SEAT.HUNTER;

          state.onlineRole = isHunter ? 'hunter' : 'escape';
          state.vote = null;
          state.voteResultTimer = 0;
          state.botSurrenderSec = 0;
          state.voteCooldown = 0;

          pendingOnline = { room, escapes, isHunter };

          if (net.isLobbyConnected()) {
            // 网络模式：通知服务端广播「进入准备」，所有人的准备卡会一起弹出来
            console.log('[联机] 发送 beginReady，房号', currentRoomId);
            net.beginReadyReq();
            return;
          } else {
            // 本地模拟：原逻辑
            const players = [];
            for (const p of room.players) {
              if (p.seat === SEAT.READY) continue;
              players.push({
                name: p.name,
                isSelf: !!p.isSelf,
                isBot: !!p.isBot,
                isHunter: p.seat === SEAT.HUNTER,
                skill: p.seat === SEAT.HUNTER ? 'arc' : null,
                ready: false
              });
            }
            readyState = {
              players,
              onAllReady: (list) => beginOnlineMatch(isHunter, escapes, room, list)
            };
            readyTimer = 0;
            setMode('ready');
            renderReadyPanel();
          }
        } catch (err) {
          console.error('[联机] 开局失败：', err);
          state.onlineMode = false;
          state.viewTarget = 'player';
          showNotice('开局失败', String(err && err.message ? err.message : err));
        }
      },

      // ---- 升级 ----
      openUpgrade: () => {
        const sv = getActiveSave();
        if (!sv) {
          showNotice('还没有选择存档', '请先新建或读取一个存档');
          return;
        }
        renderUpgrade(sv);
        setMode('upgrade');
      },
      buyUpgrade: (perkId) => {
        const id = getActiveSlot();
        if (!id) return;
        const r = buyUpgradeData(id, perkId);
        if (!r.ok) {
          if (r.reason === 'no-points') {
            showNotice('积分不足', `本次升级需要 ${r.cost} 积分，当前只有 ${r.points}`);
          } else if (r.reason === 'maxed') {
            showNotice('已满级', `这一项最多升级 ${r.maxLevel} 次`);
          }
          return;
        }
        renderUpgrade(getActiveSave());   // 刷新等级 / 积分 / 已升级次数
      },
      backToMenu: () => setMode('menu'),

      // 从地图页或存档页回标题页。当前槽位保留 —— 玩家可能只是想换个存档看看。
      backToTitle: () => setMode('title'),
      start: () => beginGame(),                              // 开始：困难模式会先看增益说明
      resume: () => setMode('playing'),
      // [联机] 发起投降：先弹确认卡，确认后判负
      surrender: () => {
        const isEscaper = state.onlineMode && state.onlineRole === 'escape';
        showConfirm('发起投降',
          isEscaper ? '发起投票，由全体逃脱者决定是否投降？' : '投降后本局判定为失败，确定吗？',
          () => {
            if (isEscaper) {
              // 正在投票 / 冷却中都不能再发起
              if (state.vote && state.vote.active) {
                showNotice('无法发起', '当前已经在投票中');
                return;
              }
              if (state.voteCooldown > 0) {
                showNotice('无法发起', `投票冷却中，还需 ${Math.ceil(state.voteCooldown)} 秒`);
                return;
              }
              // 逃脱者：发起投票，回到游戏里等其他人表态
              setMode('playing');
              startVote('我');
            } else {
              // 追捕者：直接投降 = 本局失败
              state.loseReason = 'surrender';
              state.result = 'lose';
              // [联机] 必须广播：否则对方还在游戏里毫无感知
              if (state.onlineMode && net.isLobbyConnected()) net.surrenderReq();
              setMode('gameover', 'lose');
            }
          });
      },
      // [联机] 观战者：退出观战回大厅
      leaveSpectate: () => {
        if (!state.spectating) return;
        state.spectating = false;
        leaveRoomFromSpectate();
      },
      // [联机] 结算后回房间
      toRoom: () => returnToRoom(),
      buffDetail: () => toggleBuffDetail(),
      buffConfirm: () => setMode('playing'),
      restart: () => beginGame(),                            // 重来：不记分（只有正常结束才算）
      toMenu: () => returnToMenu(),          // 暂停回开始界面：不记分
      reload: () => window.location.reload()
    });

    // [改] 左下角操作说明**默认显示**（需求）——
    //   state.showHelp 初值已经是 true，但 body[data-tip] 必须真的写上 'on'
    //   才会命中 CSS 规则。少了这一行，第一帧是"显示不出来"的，
    //   而且第一次按 Tab 还会"看起来没反应"（因为视觉本来就还没亮）。
    //   ⚠️ 只在这里同步这一次：之后玩家的开关选择会一直保留（resetGame 不动它）。
    setTipVisible(state.showHelp);

    // 浏览器里按 ESC 会解除指针锁定。这种时候如果还在游玩就自动暂停，
    // 否则玩家会陷入"看不到鼠标、也没法转视角"的尴尬状态。
    // 注意：请求锁定失败时不会触发暂停（因为从来没锁上过）。
    document.addEventListener('pointerlockchange', () => {
      const locked = !!document.pointerLockElement;
      if (hadPointerLock && !locked && state.mode === 'playing') setMode('paused');
      hadPointerLock = locked;
    });

    setMode('title');         // [新] 先进标题页：新建 / 读取存档

    timer.connect(document);
    timer.reset();
    animate();
  } catch (err) {
    // 把堆栈单独打一行纯文本 —— 浏览器里 err 对象要点开才看得到 stack，
    // 这样可以直接整行复制。
    console.error('❌ 启动异常：', err);
    console.error('❌ 堆栈：\n' + (err && err.stack ? err.stack : '(无 stack)'));

    // [诊断] 同时把前 4 个调用帧**贴到错误页面上**，
    //   不打开控制台也能直接截图定位。
    const msg = err && err.message ? err.message : String(err);
    const stack = err && err.stack ? String(err.stack) : '';
    const frames = stack
      .split('\n')
      .filter((l) => /^\s+at /.test(l))
      .slice(0, 4)
      .map((l) => l.trim().replace(/^at\s+/, ''))
      .join('  ／  ');

    showBootError('启动失败：' + msg + (frames ? '  ／  ' + frames : ''));
  }
}

initGame();
