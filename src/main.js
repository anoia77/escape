// ===================== 主入口：状态机 + 主循环 =====================
// 具体逻辑都在各模块里，这里只负责"什么时候调用谁"以及游戏状态切换。

import * as THREE from 'three';
import { CONFIG, applyDifficulty, getDifficulty } from './config.js';
import { consumeExtSkillKey, consumeExtSkillCycle, consumeMelonShoot, input, initInput, consumePauseToggle, consumeSkill, consumeCoordToggle, consumeLineToggle, consumeHelpToggle } from './input.js';
import { setUIMode, renderHUD, renderMelonHUD, resetMelonHUD, renderStamina, renderWeatherHUD, resetWeatherHUD, getPickedWeather, initUI, showBootError, setBootProgress, setTipVisible, getPickedDifficulty, renderDifficultyHUD, resetDifficultyHUD, renderBuffBar, resetBuffBar, renderExtBar, resetExtBar,
  renderEnemySpeed,
  showBuffIntro, toggleBuffDetail, renderSlots, showConfirm, showNotice, renderUpgrade
} from './ui.js';
import { initWorld, onResize, scene, renderer, updateSun, clampToMap, dirLight, ambientLight } from './world.js';
import { createStyleMaterial, syncStyleUniforms } from './materials/style-mat.js';
import { convertMapMaterials } from './materials/convert.js';
import { initPostFX, resizePostFX, renderPostFX, updatePostFX } from './postfx.js';
import { rollEnemyBuff, updateEnemyBuff, resetEnemyBuff } from './enemy-buff.js';
import { initSky, updateSky } from './sky.js';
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
import { resetTerrain } from './terrain.js';
import { loadMap3D, isMap3DEnabled } from './map3d.js';
import { loadCollision, isCollisionReady, resolveMovement, getSegments } from './collision.js';
import { cameraFPV, setCameraAspect, updateCamera } from './camera.js';
import { createPlayer, updatePlayer, resetPlayer, bindPlayerForCamera, bindCameraToHead, isCameraBound } from './player.js';
import { createEnemy, updateEnemy, resetEnemy, applySpeedPenalty, recordPlayerTrail } from './enemy.js';
import { initItems, refreshItems, updateItems } from './items.js';
import { initObstacles, resetObstacles, updateObstacles, resolvePlayerObstacles, breakObstaclesAt } from './obstacles.js';
import { tryCastSkill, updateSkill, isDashing, getSkillHUD, addCooldown } from './skill.js';
import { burstDebris, updateEffects, clearEffects } from './fx.js';
import { initLightning, resetLightning, updateLightning } from './lightning.js';
import { initWeather, applyRandomWeather, updateWeather, hideWeather, showWeather, getWeather, updateHazeImmunity } from './weather.js';
// [新] 三选一增益（仅简单模式）
import { resetGains, tickPickTimer, applyGain, updateGains, getGainSpeedMul, getActiveEffects, clearPendings, hasEffect, setTimedEffect, rollThree } from './gain.js';
import { openGainPick } from './gain-ui.js';
// [新] 额外主动技能（G 键）
import { pushExtSkill, castExtSkill, updateExtSkills, bindExtSkillScene, resetExtSkills, getExtSkills, isTimeStopped, cycleExtSkill } from './extskill.js';
import { freezeEnemy } from './enemy.js';
import { updateStamina, resetStamina } from './stamina.js';
import { bindTimeStopScene, updateTimeStop, isFrozenAt, consumeHudStart } from './timestop.js';
// 场景在 world.js 里创建，这里拿到后交给额外技能用（冰锥要加进场景）
import { fireMelon, updateMelonShot, isMelonShotActive, resetMelonShot, bindMelonShotScene } from './melon-shot.js';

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
    return Math.min(P.baseSpeed, CONFIG.lightning.hitSpeed) * hailMul * gainMul * arcMul;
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

/** 正在改名的槽位号（null = 没有） */
let renamingSlot = null;

// 天空云的漂移需要连续时间（重开一局不重置，否则云会跳一下)
let skyTime = 0;
const _skySun = new THREE.Vector3();

// ===================== 状态切换 =====================
function setMode(next, result = null) {
  state.mode = next;
  state.result = result;
  setUIMode(next, state);

  // [新] 进入结算界面时，把这一局的成绩写进当前存档（只记一次）
  if (next === 'gameover') recordRun();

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
    //      不销毁 —— 下次开局直接复用，省一次构建开销。
    hideWeather();
  } else {
    hideWeather();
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
  applyDifficulty(getPickedDifficulty());
  // ⚠️ 敌人增益必须在 applyDifficulty **之后**抽 —— 这个函数只改 CONFIG.difficulty.current，
  //    放在前面的话读到的还是上一局的难度（困难→普通时会误发增益）。
  rollEnemyBuff(enemy);

  applyRandomWeather(usePick ? getPickedWeather() : null);   // 开始界面选的 or 随机
  refreshItems(scene);
  clearEffects(scene);          // 清掉上一局残留的碎片
  resetLightning();             // 清掉落雷的预警圈 / 闪电，倒计时归零

  state.survivedSec = 0;
  state.runRecorded = false;      // 新一局：允许重新记录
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
  state.currentSpeed = CONFIG.player.baseSpeed;
  state.enemySlow = 1;
  state.arcSlowMul = 1;
  state.arcSlowTimer = 0;
  resetEnemyBuff();
  state.playerStun = 0;
  state.cooldownNotice = 0;
  state.cooldownNoticeText = '';
  state.skillHitFlash = 0;
  state.loseReason = null;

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
  resetGame();                  // 先把场景恢复干净，再回开始界面
  setMode('menu');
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

function updateWorld(dt, castSkill, extCast, extCycle, melonShoot) {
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
    onHitEnemy: (e) => freezeEnemy(e, CONFIG.gain.freezeSec)
  });
  // [新] G 键：使用队列最上方的技能
  // [新] X 键：在多个额外技能之间轮换
  //   ⚠️ 这里的 extCycle / extCast / melonShoot 是**参数**，由 animate() 在顶层
  //      无条件取走后传进来 —— 不能再在这里调 consume*()，否则暂停时按的键
  //      会一直挂着，恢复游戏第一帧才突然生效。原因见 animate() 里的说明。
  if (extCycle) cycleExtSkill();
  if (extCast) {
    const qBefore = getExtSkills();
    console.log('[额外技能] 按下 C ｜ 队列:', qBefore.length ? qBefore.map(x => x.id + 'x' + x.charges).join(', ') : '（空！）');
    const used = castExtSkill({ player, enemy, camera: cameraFPV });
    console.log('[额外技能] castExtSkill 返回:', used,
      '｜ 剩余:', getExtSkills().map(x => x.id + 'x' + x.charges).join(', ') || '（空）');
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

  if (state.survivedSec >= CONFIG.game.surviveTargetSec) {
    state.survivedSec = CONFIG.game.surviveTargetSec;
    setMode('gameover', 'win');
    return;
  }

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
  if (input.keys['KeyW']) { moveDir.add(forwardVec); isMoving = true; }
  if (input.keys['KeyS']) { moveDir.sub(forwardVec); isMoving = true; }
  if (input.keys['KeyA']) { moveDir.sub(rightVec); isMoving = true; }
  if (input.keys['KeyD']) { moveDir.add(rightVec); isMoving = true; }

  // ---- 技能起手：要在朝向确定之后，否则冲刺方向会差一帧 ----
  if (castSkill) tryCastSkill(player);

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
      let want;
      if (ud.jumpChargeTimer > 0) want = 'jumpStart';   // 蓄力中（还在地面）
      else if (!ud.isGrounded) want = 'jumpAir';
      else if (ud.jumpLandTimer > 0) want = 'jumpLand';
      else if (isMoving) want = 'run';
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
  updatePlayer(dt, player, moveDir, isMoving, speed, input.yaw);

  // ---- 技能：冲刺位移 + 冷却倒计时 ----
  updateSkill(dt, player);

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
    updateEnemy(dt, enemy, player.position, { onCaught });
    // [新] 困难模式「电弧」：自动释放，冷却 20s
    updateEnemyBuff(dt, enemy, player, scene, (mul, sec) => {
      state.arcSlowMul = mul;
      state.arcSlowTimer = sec;
    });
  }
  if (state.mode !== 'playing') return;   // 上面可能已经切成 gameover 了

  // 注：这里原来有一句 resolvePlayerEnemyOverlap(...)，已在代码体检中确认是死代码并删除，
  //     原因见 enemy.js 文件末尾的说明。（当前规则是"碰到即死"，不需要推开玩家。）

  // ---- 月城柳撞毁障碍物：撞碎的同时会短暂减速 ----
  if (!enemyFrozen) {
    const crushedByEnemy = breakObstaclesAt(enemy.position, CONFIG.obstacle.enemyClearRadius);
    if (crushedByEnemy.length > 0) {
      applySpeedPenalty(enemy, crushedByEnemy.length);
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
    const { picked, pickedGolden } = updateItems(dt, scene, player.position, frozen);
    if (picked > 0) {
      state.boostTimer = CONFIG.player.boostDurationSec;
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
  if (!lightningFrozen) updateLightning(dt, {
    playerPosition: player.position,
    moveDir,
    isMoving,
    playerYaw: player.rotation.y,
    onHit: onLightningHit,
    onSecondaryHit
  });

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
  if (!player || !enemy) return;

  timer.update();
  const dt = Math.min(timer.getDelta(), CONFIG.loop.maxDeltaSec);

  // R 键：游玩中 → 暂停，暂停中 → 继续。其他状态不响应。
  if (consumePauseToggle()) {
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

  // 只有 playing 推进世界。菜单 / 暂停 / 结束状态下，一切冻结。
  if (state.mode === 'playing') {
    updateWorld(dt, castSkill, extCast, extCycle, melonShoot);
  }

  // 相机和阴影始终更新：冻结时物体本来就不动，画面是静止的，
  // 这样也顺手解决了"菜单界面第一帧该怎么取景"的问题。
  // [改] updateCamera 直接返回它该用的相机，main.js 不再自己判断用哪个。
  const activeCamera = updateCamera({
    player,
    yaw: input.yaw,
    pitch: input.pitch,
    headBound: isCameraBound()
  });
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

  // ---- 调试：右上角俯视小窗 ----
  if (CONFIG.game.debugTopView && player) {
    const pw = CONFIG.game.debugTopViewSize || 300;
    const ph = Math.round(pw * 0.75);
    const margin = 16;
    const px = window.innerWidth - pw - margin;
    const py = window.innerHeight - ph - margin;   // gl 视口原点在左下角

    topCam.position.set(player.position.x, player.position.y + 2.5, player.position.z);
    topCam.lookAt(player.position.x, player.position.y + 0.5, player.position.z);

    renderer.setScissorTest(true);
    renderer.setViewport(px, py, pw, ph);
    renderer.setScissor(px, py, pw, ph);
    renderer.render(scene, topCam);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, window.innerWidth, window.innerHeight);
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
    setCameraAspect(window.innerWidth, window.innerHeight);
    initPostFX(renderer);                      // [新] 后处理（辉光 + 色彩分级）
    onResize((w, h) => { setCameraAspect(w, h); resizePostFX(w, h); });
    initInput(renderer.domElement);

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
    initLightning(scene);
    initWeather(scene);        // [新] 天气系统（只准备，不生效；开局时 applyRandomWeather 才开）

    // [阶段 0] 自研材质对比立方体：已按要求移除（函数保留在文件里，需要时再调用）
    // addStyleTestCube(scene, player);

    initUI({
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
