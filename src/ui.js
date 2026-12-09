// ===================== 界面 / HUD / 开始·暂停·结束面板 =====================
// 所有对 DOM 的操作都收在这里。
//
// 【设计要点】界面显隐完全由 <body data-mode="..."> 这一个属性驱动，CSS 负责一切。
// JS 只切换这个属性，不去逐个 show/hide 元素 —— 这样状态只有一份，不会有"面板和逻辑对不上"的问题。

import { CONFIG } from './config.js';
import { UPGRADES, upgradeCost } from './save.js';
import { hasPending } from './gain.js';
import { gainIconHTML } from './gain-ui.js';
import { getExtSkills, getExtSkillsRev, getExtSkillSelected } from './extskill.js';
import { getStamina, getStaminaMax, getJumpCost } from './stamina.js';

const $ = (id) => document.getElementById(id);

/** 带空值保护地设置文字，元素不存在也不会抛错 */
function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

export function setStatus(text) {
  setText('status', text);
}

/**
 * 显示/隐藏左下角的操作说明（Tab 切换）。
 * 和面板显隐一个套路：JS 只改 <body> 上的属性，具体规则交给 CSS ——
 * 这样"什么时候该显示"只有一份定义（见 index.html 里 #tip 的规则：
 * 只在 data-mode="playing" 且 data-tip="on" 时才出现，其余一律不显示）。
 */
export function setTipVisible(v) {
  document.body.dataset.tip = v ? 'on' : 'off';
}

/**
 * 切换整体界面状态。
 * @param mode 'menu' | 'playing' | 'paused' | 'gameover'
 */
let _handlers = null;

export function setUIMode(mode, state) {
  document.body.dataset.mode = mode;

  // 暂停界面要按"**当前天气 + 昼夜**"铺对应的底图（index.html 里用 body[data-wk] 挑 --pause-bg）。
  //   值格式和开始界面「选择地图」的 value 一致（如 "hail|night"），方便两边对照。
  //   ⚠️ 天气还没初始化时 current 是 'clear'、isNight 是 false → 自然落到 "clear|day" ✓
  const w = CONFIG.weather;
  document.body.dataset.wk = `${w.current}|${w.isNight ? 'night' : 'day'}`;

  if (mode === 'gameover') {
    const win = state.result === 'win';
    const { playerName } = CONFIG.game;
    // [改] 失败标题 `被 ${enemyName} 抓住了` → **「被抓住了」**（用户要求：去掉敌人名）。
    // ⚠️ "被闪电劈中了" 这条保留 —— 它和被抓住是两种不同的死法，
    //    用户只说了"改为被抓住了"，没要求合并这一支。
    const loseTitle = state.loseReason === 'surrender' ? '游戏失败'
      : state.loseReason === 'lightning' ? '被闪电劈中了'
        : '被抓住了';

    // [联机] 追捕者视角的文案和逃脱者不同：
    //   逃脱者赢 = 成功逃脱；追捕者赢 = 游戏胜利（不是"某人成功逃脱"）
    let title;
    if (state.onlineMode && state.onlineRole === 'hunter') {
      title = win ? '游戏胜利' : '游戏失败';
    } else {
      title = win ? `${playerName} 成功逃脱` : loseTitle;
    }
    setText('gameoverTitle', title);

    // 新纪录提示（按**当前难度**判断，不是全局纪录）
    const rec = document.getElementById('gameoverRecord');
    if (rec) {
      const lr = state.lastRecord;
      const parts = [];
      if (lr && lr.isDiffBestTime) {
        parts.push(`生存 <b>${(state.survivedSec || 0).toFixed(1)}</b> 秒`);
      }
      if (lr && lr.isDiffBestMelon && (state.melonCount || 0) > 0) {
        parts.push(`收集 <b>${state.melonCount}</b> 个蜜瓜`);
      }
      // 两行：本局存活 / 本难度最高（数据全部来自当前存档，不会跨存档串）
      const cur = state.survivedSec || 0;
      const best = (lr && lr.diffBestTime) || cur;
      const lines = [];

      if (parts.length) lines.push(`<span class="rec-new">新纪录！${parts.join(' · ')}</span>`);
      lines.push(
        `<span class="rec-line">本局存活 <b>${cur.toFixed(1)}</b> 秒</span>` +
        `<span class="rec-line">本难度最高 <b>${best.toFixed(1)}</b> 秒</span>`
      );

      rec.innerHTML = lines.join('');
      rec.hidden = false;
    }
    // [删] 副标题（"坚持了 X 秒 / 目标 300 秒"）按需求去掉了 ——
    //      结算界面只剩标题 + 两个按钮 —— 所以 surviveTargetSec 也不再需要解构。
    //      对应的 `<p id="gameoverDetail">` 已从 index.html 删除，
    //      它占的 34px 挪进了标题的 margin-bottom，保证"被抓住了"的位置不变。
  }
}

/**
 * 每帧刷新 HUD。内部做了字符串比对，值没变就不碰 DOM，
 * 所以每帧调用也不会造成无谓的重排。
 */
let lastTimerText = '';
let lastStatusText = '';
let lastSkillPct = -1;
let lastSkillText = '';
let lastSkillReady = null;

export function renderHUD(state, skill) {
  const timerText = `${state.survivedSec.toFixed(1)} / ${CONFIG.game.surviveTargetSec} 秒`;
  if (timerText !== lastTimerText) {
    lastTimerText = timerText;
    setText('hudTimer', timerText);
  }

  // 速度实时显示。被落雷劈中（麻痹）的优先级最高，因为它会盖过蜜瓜加速
  let speedText;
  if (state.playerStun > 0) {
    speedText = `${state.currentSpeed.toFixed(1)} m/s（麻痹 ${state.playerStun.toFixed(1)}s）`;
  } else if (state.boostTimer > 0) {
    speedText = `${state.currentSpeed.toFixed(1)} m/s（加速 ${state.boostTimer.toFixed(1)}s）`;
  } else {
    speedText = `${state.currentSpeed.toFixed(1)} m/s`;
  }
  // [改] 右上角**取消对敌人的描述**（用户要求）：
  //   原来是 ` | 月城柳 100%`（它撞碎障碍物时会累积的减速百分比）。
  //   ⚠️ state.enemySlow 本身还在（那是玩法数据，敌人在用），只是 HUD 不显示了。
  // 侧雷命中提示：减了多少冷却，或"冷却已满"（已经没有剩余可减）
  const notice = state.cooldownNotice > 0 && state.cooldownNoticeText
    ? ` | ${state.cooldownNoticeText}`
    : '';
  // P 键打开的坐标显示：用来确认地图边界在哪
  const coords = state.showCoords && state.playerX !== undefined
    ? ` | 坐标 x=${state.playerX.toFixed(1)} z=${state.playerZ.toFixed(1)}`
    : '';
  // L 键打开的碰撞线：也给个反馈，否则按下去只有控制台有一行日志，看不出是开还是关。
  // （默认关闭，所以默认状态下这行什么都不加、画面和以前一模一样。）
  const lines = state.showCollisionLines ? ' | 碰撞线：开' : '';
  // 冲刺期间无敌：必须让玩家知道，否则"这次怎么没被抓"会变成一件莫名其妙的事
  const invincible = state.isInvincible ? ' | ⚡无敌' : '';
  // [改] 原来这里会显示"视角：第一/第三人称"。Tab 切换已取消、只剩第一人称，
  //      再显示这一项就是废话，去掉。
  const statusText = `速度：${speedText}`
    + invincible
    + notice
    + coords
    + lines;
  if (statusText !== lastStatusText) {
    lastStatusText = statusText;
    setStatus(statusText);
  }

  if (skill) renderSkillHUD(skill, state);
}

/**
 * 左侧技能图标。
 * 进度用"从下往上填充的色块"表示 —— 填充元素的 height 从 0% 涨到 100%。
 * 以后要换成贴图渐变，改 index.html 里 #skillFill 的 background 即可，这里不用动。
 */
function renderSkillHUD(skill, state) {
  const pct = Math.round(skill.progress * 100);
  if (pct !== lastSkillPct) {
    lastSkillPct = pct;
    const fill = $('skillFill');
    // [改] 用 scaleY 而不是 height —— 视觉一样，但不触发布局（见 index.html 的说明）
    if (fill) fill.style.transform = `scaleY(${pct / 100})`;
  }

  const text = skill.ready ? 'E' : String(Math.ceil(skill.remaining));
  if (text !== lastSkillText) {
    lastSkillText = text;
    setText('skillText', text);
  }

  if (skill.ready !== lastSkillReady) {
    lastSkillReady = skill.ready;
    const icon = $('skill');
    if (icon) icon.classList.toggle('ready', skill.ready);
  }

  renderSkillHitFlash(state.skillHitFlash);
}

let lastHitFlash = false;

/**
 * 被侧雷命中时，技能图标闪 0.5 秒红光。
 * 用状态计时驱动（而不是 setTimeout），所以暂停时会一起冻结、重开时会被清掉。
 * 时长从 config 读并写进 animationDuration，改配置不用同步改 CSS。
 */
function renderSkillHitFlash(flashTimer) {
  const flashing = flashTimer > 0;
  if (flashing === lastHitFlash) return;
  lastHitFlash = flashing;

  const icon = $('skill');
  if (!icon) return;

  if (flashing) {
    icon.style.animationDuration = `${CONFIG.lightning.secondary.hitFlashSec}s`;
  }
  icon.classList.toggle('hit', flashing);
}

/**
 * 开始界面的「选择地图」—— 读出当前选中的天气。
 *
 * 只在开始界面生效：游戏里点重来一律随机（main.js 传 null 进来）。
 * 选到还没实现的天气 / 选了"随机" → 返回 null，交给 applyRandomWeather 去抽签。
 *
 * @returns {{id: string, night: boolean} | null}
 */
export function getPickedWeather() {
  const el = $('mapPick');
  if (!el) return null;
  const v = el.value;
  if (!v || v === 'random') return null;
  const [id, dayNight] = v.split('|');
  if (!id || !dayNight) return null;
  return { id, night: dayNight === 'night' };
}

let lastWeatherLabel = '';

/**
 * 左上角的天气标。
 * 天气会改玩法（暴雨有转向惯性），所以它不是装饰 —— 玩家必须一眼看到今天是什么天。
 * 写成"白天 · 暴雨"这种完整句子，因为后面还有夜晚的 6 种。
 */
export function renderWeatherHUD(w) {
  const el = $('weather');
  if (!el) return;
  const label = `${w && w.night ? '夜晚' : '白天'} · ${(w && w.name) || '晴天'}`;
  if (label === lastWeatherLabel) return;
  lastWeatherLabel = label;
  setText('weatherName', label);
  el.setAttribute('data-w', (w && w.id) || 'clear');
}

/** 重开一局：清掉缓存，让下一帧一定重新渲染 */
export function resetWeatherHUD() {
  lastWeatherLabel = '';
}

let lastMelonCount = -1;
let lastMelonPop = -1;

/**
 * 蜜瓜图标（技能图标下方）。
 * @param count    当前持有数量 —— 0 显示灰色瓜，> 0 显示金色瓜
 * @param popToken 自增的"吃到蜜瓜"信号，用来触发 +1 冒字动画
 *   （不能用 boolean：连续吃到两个时第二次 boolean 没变化，动画就不会重播）
 */
const MELON_FULL = 5;   // 集满 5 个 ⇒ 图标全亮

export function renderMelonHUD(count, popToken) {
  const icon = $('melon');
  if (!icon) return;

  // 首次调用：把底层 SVG 克隆一份做"点亮层"（只有它露出金色）
  if (!icon.querySelector('#melonArtFill')) {
    const base = icon.querySelector('#melonArt');
    if (base) {
      const fill = base.cloneNode(true);
      fill.id = 'melonArtFill';
      fill.removeAttribute('id');      // 先去掉避免重复 id
      fill.setAttribute('id', 'melonArtFill');
      icon.appendChild(fill);
    }
  }

  if (count !== lastMelonCount) {
    lastMelonCount = count;
    setText('melonCount', String(count));
    // 每 1 个点 1/5 扇形 = 72°，5 个满 360°
    const deg = Math.max(0, Math.min(360, (count / MELON_FULL) * 360));
    icon.style.setProperty('--fillDeg', deg + 'deg');
    icon.classList.toggle('empty', count <= 0);
    icon.classList.toggle('hasMelon', count > 0);
    // [新] 集满 ⇒ 右下角出现 F 提示（可以按 F 发射蜜瓜）
    icon.classList.toggle('ready', count >= MELON_FULL);
  }

  if (popToken !== lastMelonPop) {
    lastMelonPop = popToken;
    icon.classList.remove('pop');
    void icon.offsetWidth;        // 强制重排，让动画能从头播放
    icon.classList.add('pop');
  }
}

/** 重开一局：把蜜瓜计数的缓存清掉（图标会跟着 state 重新渲染） */
export function resetMelonHUD() {
  lastMelonCount = -1;
  lastMelonPop = -1;
  const icon = $('melon');
  if (icon) icon.classList.remove('pop');
}

/**
 * 更新启动加载进度。
 * 3D 地图有 150 MB 量级，没有进度条玩家会以为卡死了。
 * @param stage 当前在做什么（一句话）
 * @param pct   0~1；传 null 表示"进度未知"（进度条走成不确定态）
 */
export function setBootProgress(stage, pct) {
  setText('bootStage', stage);

  const bar = document.getElementById('bootBar');
  const pctEl = document.getElementById('bootPct');
  if (!bar || !pctEl) return;

  if (pct === null || pct === undefined || !isFinite(pct)) {
    bar.style.width = '100%';
    bar.style.opacity = '.35';
    pctEl.textContent = '';
    return;
  }

  const clamped = Math.max(0, Math.min(1, pct));
  bar.style.opacity = '1';
  bar.style.width = (clamped * 100).toFixed(1) + '%';
  pctEl.textContent = (clamped * 100).toFixed(0) + '%';
}

/** 启动失败时切到错误界面。放在这里而不是弹 alert，是为了不打断开发流程。 */
export function showBootError(message) {
  setText('bootErrorText', message);
  document.body.dataset.mode = 'error';
}

/**
 * 绑定面板按钮。用事件委托，所以三个面板里的按钮共用一套逻辑。
 * @param handlers { start, resume, restart, reload }
 */
export function initUI(handlers) {
  // [改] 这里原来会把 surviveTargetSec / 玩家名 / 敌人名填进开始界面 ——
  //   那几段文字（.cast 和操作说明段落）已按需求从 index.html 删掉，
  //   填充代码跟着删，不留死代码。
  //   （setText 本身有判空、querySelectorAll 空集也安全，所以就算漏删也不会报错，
  //     但会白白多做几次无用的 DOM 查询。）

  // [新] 选择地图：原生 select 换不了带图案的选项，所以外面套一层可视下拉。
  //   值仍然写回 #mapPick，下面的 getPickedWeather() 不用改。
  initMapPicker();
  initDiffPicker();   // [新] 选择难度（同一套下拉组件）

  const overlay = $('overlay');
  if (!overlay) return;

  _handlers = handlers;   // renderSlots 里绑改名输入框要用

  // ---- 联机：地图 / 模式下拉 ----
  const mapSel = document.getElementById('roomMapPick');
  if (mapSel) {
    mapSel.addEventListener('change', () => {
      if (handlers.roomSettings) handlers.roomSettings({ map: mapSel.value });
    });
  }
  const modeSel = document.getElementById('roomModePick');
  if (modeSel) {
    modeSel.addEventListener('change', () => {
      // [暂未开放] 1v多还在开发中：弹提示并回退到 1v1
      if (modeSel.value === '1vN') {
        modeSel.value = '1v1';
        if (handlers.notice) handlers.notice('暂未开放', '1v多模式还在开发中，当前只支持 1v1');
        return;
      }
      if (handlers.roomSettings) handlers.roomSettings({ mode: modeSel.value });
    });
  }

  // ---- 联机：搜索框只允许数字（粘贴也过滤）----
  const searchInp = document.getElementById('roomSearchInput');
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      searchInp.value = searchInp.value.replace(/\D/g, '').slice(0, 6);
    });
  }

  overlay.addEventListener('click', (e) => {
    // [新] 联机大厅：点房间进入
    const roomItem = e.target.closest('.room-item[data-room]');
    if (roomItem) {
      roomItem.blur();
      if (handlers.enterRoom) handlers.enterRoom(roomItem.dataset.room);
      return;
    }

    // 房间内：申请换位
    const swapBtn = e.target.closest('[data-swap]');
    if (swapBtn) {
      swapBtn.blur();
      if (handlers.requestSwap) handlers.requestSwap(swapBtn.dataset.swap);
      return;
    }

    // 房间内：改名（只有自己的框有这个按钮）
    const renSelf = e.target.closest('[data-rename-self]');   // ⚠️ dataset.renameSelf → data-rename-self
    if (renSelf) {
      renSelf.blur();
      if (handlers.renameSelf) handlers.renameSelf();
      return;
    }

    // 房间内：点空座位 = 自己坐过去
    const emptySlot = e.target.closest('.seat-slot.is-empty[data-seat]');
    if (emptySlot) {
      if (handlers.pickSeat) handlers.pickSeat(emptySlot.dataset.seat);
      return;
    }

    // [新] 升级界面的购买按钮
    const buy = e.target.closest('[data-buy]');
    if (buy) {
      buy.blur();
      if (handlers.buyUpgrade) handlers.buyUpgrade(buy.dataset.buy);
      return;
    }

    // [新] 存档卡片内部的操作按钮：删除 / 改名（要先于卡片选中处理）
    const act = e.target.closest('[data-del], [data-ren]');
    if (act) {
      e.stopPropagation();
      if (act.dataset.del) {
        if (handlers.deleteSlot) handlers.deleteSlot(parseInt(act.dataset.del, 10));
      } else if (act.dataset.ren) {
        if (handlers.renameSlot) handlers.renameSlot(parseInt(act.dataset.ren, 10));
      }
      return;
    }

    // 卡片本身：点击进入该存档
    const card = e.target.closest('.slot-card[data-slot]');
    if (card) {
      if (card.classList.contains('is-empty')) return;
      if (card.querySelector('.slot-rename')) return;    // 改名态不触发进入
      if (handlers.pickSlot) handlers.pickSlot(parseInt(card.dataset.slot, 10));
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;

    // [重要] 点完必须 blur。否则按钮会保持焦点，之后按空格（跳跃）或回车
    //        会被浏览器当成"再次点击"，导致游戏中意外触发重来。
    btn.blur();

    const handler = handlers[btn.dataset.action];
    if (handler) handler();
  });
}

// ===================== 选择地图：可视下拉 + 马赛克天气图案 =====================
//
// ⚠️ 【为什么必须自制下拉，而不是给 option 加图案】
//   原生 <select> 的 <option> **只能渲染纯文本**：
//     · 里面塞 <img>/<svg> 不合法，会被丢弃；
//     · 给它设 background-image 在 Chrome/Edge 上不生效（option 的可样式化程度极低）。
//   所以真正的下拉开在这里，原来的 #mapPick 退居"**值的事实源**"：
//     点选项 → 写 sel.value → 派发 change → ui.js 的 getPickedWeather() 照旧读 sel.value
//   ⇒ 取值逻辑**一行都不用改**，天气清单也仍然只有 option 这一份数据源。

const ICON_N = 6;     // 6×6 的像素格 —— 格子少才有"马赛克"味
const ICON_PX = 6;    // 每格 6px → 36×36 的图（显示 18px，2x 屏上也不糊）

// 每种天气的图案。'.' = 透明（露底色），其它字符去 FG 里取颜色。
// 只求"一眼看出是什么天"，不画细节。
const ICON_ROWS = {
  // 太阳
  clear: ['..YY..', '.YYYY.', 'YYYYYY', 'YYYYYY', '.YYYY.', '..YY..'],
  // 斜向雨丝
  rain: ['..R...', 'R...R.', '..R..R', 'R...R.', '..R.R.', 'R...R.'],
  // 雪花（十字/六角的散点）
  snow: ['S..S..', '..S.S.', '.SS.SS', 'S..S..', '..S.S.', '.SS...'],
  // 横向雾带
  haze: ['......', 'MMMM..', '......', '..MMMM', '......', 'MMM...'],
  // 冰粒（方块状 —— 和雪花的十字形区分开）
  hail: ['I..I..', '.II.II', 'I..I..', '..I.I.', 'III..I', '.II...'],
  // 随机：四色小方块（黄=晴 / 蓝=雨 / 白=雪 / 灰=霾）
  random: ['YY.BB.', 'YY.BB.', '......', 'WW.GG.', 'WW.GG.', '......']
};

// 晴天夜里画月牙 —— 否则"晴天·白天"和"晴天·夜晚"只靠底色区分，太像
const ICON_ROWS_NIGHT = {
  clear: ['..CCCC', '.CCCCC', 'CCC...', 'CCC...', '.CCCCC', '..CCCC']
};

const ICON_BG = {
  clear: '#3f7fc4', rain: '#26374d', snow: '#3d6180',
  haze: '#5c6672', hail: '#31506e', random: '#3a404c'
};
const ICON_FG = {
  clear: { Y: '#ffd23f' },
  rain: { R: '#a8cbe8' },
  snow: { S: '#ffffff' },
  haze: { M: '#c2ccd6' },
  hail: { I: '#eaf4ff' },
  random: { Y: '#ffd23f', B: '#6cb6ea', W: '#ffffff', G: '#9aa6b2' }
};
// 夜晚：统一深底；晴天换成月亮色，其余天气保留自己的图案色（夜里更要显眼）
const NIGHT_BG = '#111826';
const NIGHT_FG = { C: '#e8eef5' };

// ---------------------------------------------------------------- 难度图标
// 和天气图标同一套 6×6 马赛克画法。**用形状本身表达难度**（不靠文字）：
//   实心圆（无棱角 = 温和） → **空心方块**（有棱角但封闭 = 中性） → 叉（尖锐 = 危险）
// ⚠️ 形状要能一眼区分，别做两个相似的 —— 18px 下细节会糊。
//   原来的普通档是"三角"，但三角读起来像"警告"，和"普通"不搭，改成了空心方块。
//   方块用**空心**：实心方块视觉重量接近困难档，空心更像"中性"。
const DIFF_ROWS = {
  easy:   ['..EE..', '.EEEE.', 'EEEEEE', 'EEEEEE', '.EEEE.', '..EE..'],
  normal: ['TTTTTT', 'T....T', 'T....T', 'T....T', 'T....T', 'TTTTTT'],
  hard:   ['HH..HH', 'HH..HH', '.HHHH.', '..HH..', '.HHHH.', 'HH..HH']
};
const DIFF_BG = { easy: '#16332b', normal: '#3a2c12', hard: '#3a1717' };
const DIFF_FG = {
  easy:   { E: '#5DCAA5' },
  normal: { T: '#EF9F27' },
  hard:   { H: '#E24B4A' }
};

const diffIconCache = new Map();

/**
 * 画一张"马赛克难度图标"，返回 data URL（带缓存）。
 * @param {string} id 'easy' | 'normal' | 'hard'
 */
export function getDiffIconUrl(id) {
  const key = DIFF_ROWS[id] ? id : 'normal';
  if (diffIconCache.has(key)) return diffIconCache.get(key);
  const rows = DIFF_ROWS[key];
  const fg = DIFF_FG[key];
  const bg = DIFF_BG[key];

  const cv = document.createElement('canvas');
  cv.width = ICON_N * ICON_PX;
  cv.height = ICON_N * ICON_PX;
  const g = cv.getContext('2d');
  g.fillStyle = bg;
  g.fillRect(0, 0, cv.width, cv.height);
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    for (let x = 0; x < row.length; x++) {
      const c = fg[row[x]];
      if (!c) continue;                     // '.' = 露底色
      g.fillStyle = c;
      g.fillRect(x * ICON_PX, y * ICON_PX, ICON_PX, ICON_PX);
    }
  }
  const url = cv.toDataURL();
  diffIconCache.set(key, url);
  return url;
}

const iconCache = new Map();

/**
 * 画一张"马赛克天气图案"，返回 data URL（带缓存 —— 同一个 value 只画一次）。
 * @param value option 的 value：'random' / 'clear|day' / 'hail|night' …
 */
export function getMapIconUrl(value) {
  const key = String(value || 'random');
  if (iconCache.has(key)) return iconCache.get(key);

  const [id, dn] = key.split('|');
  const night = dn === 'night';
  const base = ICON_ROWS[id] ? id : 'random';
  const useMoon = night && !!ICON_ROWS_NIGHT[base];
  const rows = useMoon ? ICON_ROWS_NIGHT[base] : ICON_ROWS[base];
  const fg = useMoon ? NIGHT_FG : ICON_FG[base];
  const bg = night ? NIGHT_BG : ICON_BG[base];

  const cv = document.createElement('canvas');
  cv.width = ICON_N * ICON_PX;
  cv.height = ICON_N * ICON_PX;
  const g = cv.getContext('2d');
  g.fillStyle = bg;
  g.fillRect(0, 0, cv.width, cv.height);
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    for (let x = 0; x < row.length; x++) {
      const c = fg[row[x]];
      if (!c) continue;                       // '.' 或没定义的字符 → 露底色
      g.fillStyle = c;
      g.fillRect(x * ICON_PX, y * ICON_PX, ICON_PX, ICON_PX);
    }
  }
  const url = cv.toDataURL();
  iconCache.set(key, url);
  return url;
}

/** 生成一个菜单项：图案 + 文字 */
function makePickItem(op) {
  const li = document.createElement('li');
  li.className = 'pick-item';
  li.dataset.v = op.value;
  li.setAttribute('role', 'option');

  const chip = document.createElement('img');
  chip.className = 'pick-chip';
  chip.alt = '';
  chip.src = getMapIconUrl(op.value);

  const text = document.createElement('span');
  text.textContent = op.textContent.trim();

  li.append(chip, text);
  return li;
}

/**
 * 把开始界面的"选择地图"变成带天气图案的可视下拉。
 * 菜单项**从 #mapPick 的 option 列表生成** —— 天气清单始终只有一个数据源。
 */
export function initMapPicker() {
  const sel = $('mapPick');
  const head = $('pickHead');
  const menu = $('pickMenu');
  const headChip = $('pickHeadChip');
  const headText = $('pickHeadText');
  if (!sel || !head || !menu) return;

  // ---- 1) 生成菜单（保留 optgroup 的分组标题）----
  menu.innerHTML = '';
  for (const node of Array.from(sel.childNodes)) {
    if (node.nodeType !== 1) continue;            // 跳过换行 / 注释
    if (node.tagName === 'OPTGROUP') {
      const g = document.createElement('li');
      g.className = 'pick-group';
      g.textContent = node.label;
      menu.appendChild(g);
      for (const op of Array.from(node.children)) menu.appendChild(makePickItem(op));
    } else if (node.tagName === 'OPTION') {
      menu.appendChild(makePickItem(node));
    }
  }

  // ---- 2) 头部显示 + 选中高亮，永远跟着 select 走 ----
  function syncHead() {
    const op = sel.options[sel.selectedIndex];
    if (headChip) headChip.src = getMapIconUrl(sel.value);
    if (headText) headText.textContent = op ? op.textContent.trim() : sel.value;
    for (const li of menu.children) {
      li.classList.toggle('is-sel', li.dataset.v === sel.value);
    }
  }

  function setOpen(v) {
    menu.hidden = !v;
    head.setAttribute('aria-expanded', String(v));
    if (!v) return;
    // 展开前量一下可用空间：下方不够就往上弹；高度也压到可用范围内（配合 overflow-y）
    const r = head.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 16;
    const above = r.top - 16;
    const up = below < 220 && above > below;
    menu.classList.toggle('up', up);
    menu.style.maxHeight = Math.max(140, Math.min(360, up ? above : below)) + 'px';
    syncHead();
  }

  head.addEventListener('click', () => setOpen(menu.hidden));

  menu.addEventListener('click', (e) => {
    const li = e.target.closest('.pick-item');
    if (!li || !li.dataset.v) return;
    sel.value = li.dataset.v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));   // 让别处的监听也能收到
    setOpen(false);
    head.blur();   // 和面板按钮一个道理：点完失焦，免得空格/回车又被当成"再点一次"
  });

  // 点别处 / 按 Esc → 收起
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !e.target.closest('#pick')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) { setOpen(false); head.blur(); }
  });

  sel.addEventListener('change', syncHead);
  syncHead();
}

// ---------------------------------------------------------------- 难度：选择
/**
 * 读出开始界面选中的难度。
 * @returns {'easy'|'normal'|'hard'}
 */
export function getPickedDifficulty() {
  const sel = $('diffPick');
  const v = sel && sel.value;
  return (v === 'easy' || v === 'hard') ? v : 'normal';
}

/**
 * 把开始界面的"选择难度"变成带马赛克图案的可视下拉。
 * 结构和 initMapPicker 完全一致（原生 select 当值的事实源，可视下拉由 JS 生成），
 * 但难度只有三个平铺项、没有分组标题，所以更短。
 * ⚠️ "点别处收起"用的是 #diffPickWrap，不是天气那个 #pick —— 两个下拉互不干扰。
 */
export function initDiffPicker() {
  const sel = $('diffPick');
  const head = $('diffHead');
  const menu = $('diffMenu');
  const headChip = $('diffHeadChip');
  const headText = $('diffHeadText');
  if (!sel || !head || !menu) return;

  menu.innerHTML = '';
  for (const op of Array.from(sel.children)) {
    if (op.tagName !== 'OPTION') continue;
    const li = document.createElement('li');
    li.className = 'pick-item';
    li.dataset.v = op.value;
    li.setAttribute('role', 'option');
    const chip = document.createElement('img');
    chip.className = 'pick-chip';
    chip.alt = '';
    chip.src = getDiffIconUrl(op.value);
    const text = document.createElement('span');
    text.textContent = op.textContent.trim();
    li.append(chip, text);
    menu.appendChild(li);
  }

  function syncHead() {
    const op = sel.options[sel.selectedIndex];
    if (headChip) headChip.src = getDiffIconUrl(sel.value);
    if (headText) headText.textContent = op ? op.textContent.trim() : sel.value;
    for (const li of menu.children) li.classList.toggle('is-sel', li.dataset.v === sel.value);
  }

  function setOpen(v) {
    menu.hidden = !v;
    head.setAttribute('aria-expanded', String(v));
    if (v) syncHead();
  }

  head.addEventListener('click', () => setOpen(menu.hidden));
  menu.addEventListener('click', (e) => {
    const li = e.target.closest('.pick-item');
    if (!li || !li.dataset.v) return;
    sel.value = li.dataset.v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    setOpen(false);
    head.blur();
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !e.target.closest('#diffPickWrap')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) { setOpen(false); head.blur(); }
  });
  sel.addEventListener('change', syncHead);
  syncHead();
}

// ---------------------------------------------------------------- 难度：HUD
let lastDiffId = '';

/**
 * 左上角的难度标（排在天气标的**左边**）。
 * 难度会改玩法（敌速 / 落雷间隔 / 蜜瓜刷新），所以和天气一样是"必须一眼看到"的信息。
 * @param {{id:string,label:string}} d
 */
export function renderDifficultyHUD(d) {
  const el = $('difficulty');
  if (!el) return;
  const id = (d && d.id) || 'normal';
  if (id === lastDiffId) return;
  lastDiffId = id;
  el.dataset.d = id;
  const icon = $('diffIcon');
  if (icon) icon.innerHTML = '<img src="' + getDiffIconUrl(id) + '" alt="">';
  setText('diffName', (d && d.label) || '普通');
}

/** 回菜单时清缓存，保证下次进来按当前难度重画 */
export function resetDifficultyHUD() {
  lastDiffId = '';
}

// ---------------------------------------------------------------- 增益图标栏
// 位置在技能图标 E 的**上方**（CSS 里 #buffBar 定位好了）。
// 每帧调用，但只在「图标集合或倒计时秒数变化」时才动 DOM —— 否则 60fps 重绘会白烧 CPU。
let lastBuffSig = '';

/**
 * 渲染生效中的增益：图标 + 下方倒计时。
 * @param {Array<{id:string, remain:number, total:number}>} effects
 */
export function renderBuffBar(effects) {
  const bar = $('buffBar');
  if (!bar) {
    if (!renderBuffBar._warned) {
      renderBuffBar._warned = true;
      console.warn('[增益图标栏] 找不到 #buffBar 元素 —— index.html 没同步？');
    }
    return;
  }
  if (!renderBuffBar._once) {
    renderBuffBar._once = true;
    console.log('[增益图标栏] 已挂载，容器存在 ✓');
  }

  // 技能图标发光：不依赖下面那套签名（它的状态和 effects 不同步），每帧都查一次
  //   内部已经做了 dataset 对比，值没变不会碰 DOM。
  syncSkillGlow();

  // 用「id + 向上取整的秒数」当签名：秒数不变就不重绘
  const sig = effects.map((e) => e.id + ':' + Math.ceil(e.remain)).join('|');
  if (sig === lastBuffSig) return;
  lastBuffSig = sig;

  if (!effects.length) {
    bar.innerHTML = '';
    return;
  }

  bar.innerHTML = effects.map((e) => {
    const sec = Math.max(0, Math.ceil(e.remain));
    const ending = e.remain <= 2 ? ' ending' : '';
    return `<div class="buff-item${ending}" data-g="${e.icon || e.id}">` +
             gainIconHTML(e.icon || e.id) +
             `<span class="buff-sec">${sec}</span>` +
           `</div>`;
  }).join('');
}

/** 回菜单/重开时清标记，保证下次进来重绘 */
export function resetBuffBar() {
  lastBuffSig = '';
  const bar = $('buffBar');
  if (bar) bar.innerHTML = '';
}

/** 技能图标的发光状态：增益 2 金光 / 增益 3 紫光 */
function syncSkillGlow() {
  const el = $('skill');
  if (!el) return;
  const gold = hasPending('invulnDash');
  const purple = hasPending('dashDouble');
  // 两个都有 → 'both'，CSS 里让金光和紫光来回闪（用户要求）
  let g = '';
  if (gold && purple) g = 'both';
  else if (gold) g = 'gold';
  else if (purple) g = 'purple';
  if (el.dataset.gain !== g) el.dataset.gain = g;
}

// ---------------------------------------------------------------- 额外主动技能栏
// 位置在蜜瓜图标下方（CSS 里 #extBar 定位好了）。队列第一个是 G 键会先用掉的那个，高亮显示。
let lastExtRev = -1;

/** 每帧调用；只有队列变化时才重绘 */
let lastExtBarTime = 0;

export function renderExtBar() {
  const bar = $('extBar');
  if (!bar) return;
  const rev = getExtSkillsRev();
  // [联机] 冷却在跑的时候要持续刷新倒计时
  const anyCooling = getExtSkills().some((it) => it.cdMax > 0 && (it.cd || 0) > 0);
  if (rev === lastExtRev && !anyCooling) return;
  // 冷却中限频，别每帧重建 DOM
  if (anyCooling) {
    const now = performance.now();
    if (now - (lastExtBarTime || 0) < 200) return;
    lastExtBarTime = now;
  }
  lastExtRev = rev;

  const list = getExtSkills();
  if (!list.length) { bar.innerHTML = ''; return; }

  const sel = getExtSkillSelected();
  bar.innerHTML = list.map((it, i) => {
    // 联机：冷却中显示倒计时，否则显示层数；单机：只显示剩余次数（>1 才显示）
    const online = it.cdMax > 0;
    const cd = online ? (it.cd || 0) : 0;
    const maxCh = it.maxCharges || 1;
    let badge = '';
    if (online && cd > 0) badge = `<span class="ext-count">${Math.ceil(cd)}s</span>`;
    else if (maxCh > 1 || it.charges > 1) badge = `<span class="ext-count">${it.charges}</span>`;
    const cls = (i === sel ? 'ext-slot selected' : 'ext-slot') + (cd > 0 ? ' cooling' : '');
    return `<div class="${cls}" data-s="${it.id}">` +
             badge +
             `<div class="ext-icon">${gainIconHTML(it.id)}</div>` +
             `<span class="ext-key">C</span>` +
           `</div>`;
  }).join('');
}

/** 回菜单/重开时清标记 */
export function resetExtBar() {
  lastExtRev = -1;
  const bar = $('extBar');
  if (bar) bar.innerHTML = '';
}

/** 右下角体力条：宽度按比例，体力不够跳一次时变橙红 */
export function renderStamina() {
  const hud = $('staminaHUD');
  const fill = $('staminaFill');
  if (!hud || !fill) return;
  const v = getStamina();
  const max = getStaminaMax();
  const pct = max > 0 ? Math.max(0, Math.min(1, v / max)) : 0;
  fill.style.width = (pct * 100).toFixed(1) + '%';
  hud.classList.toggle('low', v < getJumpCost());
}

// ---------------------------------------------------------------- 敌人速度
let lastEnemySpeedText = '';
let lastEnemySlowed = false;

/**
 * 右上角的敌人速度。
 * @param {number} speed 当前移动速度（m/s）
 * @param {boolean} slowed 是否处于撞碎障碍物后的减速状态
 */
export function renderEnemySpeed(speed, slowed) {
  // 一位小数就够看：恢复过程中每帧都在变，两位会让 DOM 更新更频繁
  const text = speed.toFixed(1);
  if (text !== lastEnemySpeedText) {
    lastEnemySpeedText = text;
    setText('enemySpeedValue', text);
  }
  if (slowed !== lastEnemySlowed) {
    lastEnemySlowed = slowed;
    const el = document.getElementById('enemySpeed');
    if (el) el.classList.toggle('slowed', slowed);
  }
}

// ===================== 困难模式：敌人增益说明 =====================
const BUFF_TEXT = {
  speed: {
    name: '加速',
    desc: '敌人的移动速度提升 10%。\n\n追击时会更难甩掉 —— 拉开的距离会被慢慢吃掉。'
  },
  immune: {
    name: '免疫',
    desc: '敌人撞碎障碍物时不再减速。\n\n原本撞碎障碍能拖慢它 10%，这个增益把这条反制手段去掉了。'
  },
  arc: {
    name: '额外技能 · 电弧',
    desc: '敌人会朝你的方向发射一道贴地电弧。\n\n' +
          '· 最远 60 米，速度 14 米/秒\n' +
          '· 发射前地面会先出现一条预警\n' +
          '· 命中后减速 20%，2 秒内逐渐恢复\n' +
          '· 冷却 20 秒'
  }
};

/** 填内容并复位「说明」的展开状态 */
export function showBuffIntro(buffId) {
  const t = BUFF_TEXT[buffId] || { name: String(buffId), desc: '' };
  setText('buffIntroName', t.name);

  const desc = document.getElementById('buffIntroDesc');
  if (desc) {
    desc.textContent = t.desc;
    desc.hidden = true;
  }
  const btn = document.querySelector('#panelBuffIntro [data-action="buffDetail"]');
  if (btn) btn.textContent = '说明';
}

/** 「说明」按钮：展开 / 收起 */
export function toggleBuffDetail() {
  const desc = document.getElementById('buffIntroDesc');
  const btn = document.querySelector('#panelBuffIntro [data-action="buffDetail"]');
  if (!desc) return;
  desc.hidden = !desc.hidden;
  if (btn) btn.textContent = desc.hidden ? '说明' : '收起';
}

// ===================== 存档槽位渲染 =====================
/**
 * 把 5 个槽位画进 #slotRow。
 *
 * ⚠️ 卡片必须是 <div> 而不是 <button> —— 卡片内部还要放「删除 / 改名」两个按钮，
 *    而 HTML 不允许 <button> 嵌套 <button>（浏览器会自动闭合，结构就乱了）。
 *    所以卡片用 div + role="button"，键盘可访问性靠 tabindex 补。
 *
 * @param {Array} slots listSlots() 的返回值
 * @param {number|null} renamingId 正在改名的槽位（渲染成输入框）
 */
export function renderSlots(slots, renamingId = null) {
  const row = document.getElementById('slotRow');
  if (!row) return;
  row.innerHTML = '';

  for (const s of slots) {
    const el = document.createElement('div');
    el.className = 'slot-card' + (s.empty ? ' is-empty' : '');
    el.dataset.slot = String(s.id);
    el.setAttribute('role', 'button');
    el.tabIndex = 0;

    if (s.empty) {
      el.setAttribute('aria-disabled', 'true');
      el.innerHTML = `
        <div class="slot-name">槽位 ${s.id}</div>
        <div class="slot-empty-text">空存档</div>`;
    } else if (renamingId === s.id) {
      // 改名态：名称换成输入框
      el.innerHTML = `
        <input class="slot-rename" type="text" maxlength="6"
               value="${escapeHtml(s.name)}" aria-label="存档名称">
        <div class="slot-rename-hint">回车保存 · Esc 取消</div>`;
    } else {
      el.innerHTML = `
        <div class="slot-name">${escapeHtml(s.name)}</div>
        <div class="slot-lv">Lv.${s.level}</div>
        <div class="slot-points">${s.points}<sub>积分</sub></div>
        <div class="slot-actions">
          <button type="button" class="slot-act danger" data-del="${s.id}">删除存档</button>
          <button type="button" class="slot-act" data-ren="${s.id}">修改名称</button>
        </div>`;
    }
    row.appendChild(el);
  }

  // 改名态：绑定回车 / Esc / 失焦
  const inp = row.querySelector('.slot-rename');
  if (inp) {
    const id = parseInt(inp.closest('.slot-card').dataset.slot, 10);
    let done = false;

    const commit = () => {
      if (done) return;
      done = true;
      const v = inp.value.trim();
      if (_handlers && _handlers.commitRename) _handlers.commitRename(id, v);
    };
    const cancel = () => {
      if (done) return;
      done = true;
      if (_handlers && _handlers.cancelRename) _handlers.cancelRename();
    };

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    // 失焦也保存（点别处等于确认），但 Esc/Enter 已经处理过的就不重复
    inp.addEventListener('blur', () => setTimeout(commit, 0));

    setTimeout(() => { inp.focus(); inp.select(); }, 0);
  }
}

// ===================== 通用确认弹窗 =====================
/**
 * 弹一个白底确认卡片（风格和「本局敌人增益」一致），不用浏览器原生 confirm。
 * @param {string} title 主问题
 * @param {string} sub   副说明
 * @param {Function} onYes 点「是」的回调
 */
function _confirmOpen(title, sub, buttonsHtml, onPick) {
  const mask = document.getElementById('confirmMask');
  if (!mask) return;
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmSub').textContent = sub || '';

  const btns = mask.querySelector('.confirm-btns');
  btns.innerHTML = buttonsHtml;
  mask.hidden = false;

  const close = () => {
    mask.hidden = true;
    mask.onclick = null;
  };

  mask.onclick = (e) => {
    const btn = e.target.closest('[data-confirm]');
    if (!btn) {
      if (e.target === mask) close();   // 点遮罩空白 = 取消
      return;
    }
    const v = btn.dataset.confirm;
    close();
    onPick(v);
  };
}

/**
 * 双按钮确认（是 / 否）
 */
export function showConfirm(title, sub, onYes, onNo) {
  _confirmOpen(
    title, sub,
    '<button type="button" class="ghost" data-confirm="no">否</button>' +
    '<button type="button" class="danger" data-confirm="yes">是</button>',
    (v) => {
      if (v === 'yes' && onYes) onYes();
      else if (v === 'no' && onNo) onNo();
    }
  );
}

/**
 * 文本输入卡片（改名用，替代原生 prompt）
 * @param {string} title
 * @param {string} defaultValue
 * @param {number} maxLen 最多字符数
 * @param {Function} onOk (value) => void
 */
export function showPrompt(title, defaultValue, maxLen, onOk) {
  const mask = document.getElementById('confirmMask');
  if (!mask) return;

  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmSub').textContent = `最多 ${maxLen} 个字符`;

  const btns = mask.querySelector('.confirm-btns');
  btns.innerHTML =
    '<input class="confirm-input" type="text" maxlength="' + maxLen + '" ' +
    'value="' + String(defaultValue || '').replace(/"/g, '&quot;') + '">' +
    '<button type="button" class="ghost" data-confirm="no">取消</button>' +
    '<button type="button" data-confirm="yes">确定</button>';

  // 输入框单独占一行
  const input = btns.querySelector('.confirm-input');
  mask.hidden = false;

  const close = () => {
    mask.hidden = true;
    mask.onclick = null;
  };

  const commit = () => {
    const v = input ? input.value : '';
    close();
    if (onOk) onOk(v);
  };

  mask.onclick = (e) => {
    const btn = e.target.closest('[data-confirm]');
    if (!btn) { if (e.target === mask) close(); return; }
    if (btn.dataset.confirm === 'yes') commit();
    else close();
  };

  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    setTimeout(() => { input.focus(); input.select(); }, 0);
  }
}

/**
 * 单按钮提示（只有「确定」）
 */
export function showNotice(title, sub) {
  _confirmOpen(
    title, sub,
    '<button type="button" data-confirm="ok">确定</button>',
    () => {}
  );
}

/** 防止存档名里的特殊字符破坏 HTML */
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

// ===================== 升级界面渲染 =====================
/**
 * @param {object} save 当前存档（loadSlot 的返回值）
 */
export function renderUpgrade(save) {
  if (!save) return;

  const lv = document.getElementById('upLevel');
  const pt = document.getElementById('upPoints');
  if (lv) lv.textContent = `Lv.${save.level}`;
  if (pt) pt.textContent = String(save.points);

  const list = document.getElementById('upList');
  if (!list) return;
  list.innerHTML = '';

  const cost = upgradeCost(save.level);
  const canBuy = save.points >= cost;

  for (const u of UPGRADES) {
    const owned = (save.perks && save.perks[u.id]) || 0;
    const maxed = owned >= u.maxLevel;
    const total = owned * u.gainPerLevel;
    const totalStr = u.id === 'speed' ? total.toFixed(1) : String(total);
    const buyable = canBuy && !maxed;

    const el = document.createElement('div');
    el.className = 'up-item';
    // 介绍横向排布：名称、增益、已升级次数全在一行（空间不够自动换行）
    el.innerHTML = `
      <div class="up-info">
        <span class="up-name">${u.name}</span>
        <span class="up-desc-inline">${u.desc}</span>
        <span class="up-sep">·</span>
        <span class="up-owned">已升级 ${owned}/${u.maxLevel} 次（累计 +${totalStr}）</span>
      </div>
      <div class="up-actions">
        <button type="button" class="up-buy${buyable ? '' : ' is-poor'}${maxed ? ' is-max' : ''}"
                data-buy="${u.id}"${maxed ? ' disabled' : ''}>${maxed ? '已满级' : '升级'}</button>
        <div class="up-cost${buyable ? '' : ' is-poor'}">${maxed ? '—' : cost}</div>
      </div>`;
    list.appendChild(el);
  }
}

// ===================== 联机大厅渲染 =====================
/**
 * @param {{page:number,totalPages:number,rooms:Array}} meta
 */
export function renderLobby(meta) {
  const list = document.getElementById('roomList');
  if (!list) return;
  list.innerHTML = '';

  if (!meta.rooms.length) {
    list.innerHTML = '<div class="room-empty">还没有房间，点右侧「创建房间」开一个</div>';
  } else {
    for (const r of meta.rooms) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'room-item';
      el.dataset.room = r.id;
      el.innerHTML = `
        <span class="ri-id">房间 ${escapeHtml(r.id)}</span>
        <span class="ri-meta">${r.players} 人 · ${r.mode === '1vN' ? '1v多' : '1v1'}</span>`;
      list.appendChild(el);
    }
  }

  const info = document.getElementById('lobbyPageInfo');
  if (info) info.textContent = `第 ${meta.page} / ${meta.totalPages} 页`;
}

// ===================== 房间内渲染 =====================
const SEAT_META = [
  { key: 'escape', box: 'escapeSlots', cap: 4, countEl: 'escapeSeatCount', label: '逃脱者' },
  { key: 'hunter', box: 'hunterSlots', cap: 1, countEl: 'hunterSeatCount', label: '追捕者' }
];

/**
 * @param {object} room getRoom() 的返回值
 */
export function renderRoom(room) {
  if (!room) return;

  const idEl = document.getElementById('roomIdLabel');
  const cntEl = document.getElementById('roomCountLabel');
  if (idEl) idEl.textContent = `房间 ${room.id}`;
  if (cntEl) cntEl.textContent = `${room.players.length}/5`;

  // 房主标识 + 非房主禁用开始/设置
  const me = room.players.find((p) => p.isSelf);
  const iAmHost = !!(me && me.isHost);
  const panel = document.getElementById('panelRoom');
  if (panel) panel.classList.toggle('is-host', iAmHost);
  const badge = document.getElementById('hostBadge');
  if (badge) badge.hidden = !iAmHost;

  for (const meta of SEAT_META) {
    const box = document.getElementById(meta.box);
    if (!box) continue;
    box.innerHTML = '';

    const inSeat = room.players.filter((p) => p.seat === meta.key);
    const countEl = document.getElementById(meta.countEl);
    if (countEl) countEl.textContent = `${inSeat.length}/${meta.cap}`;

    for (let i = 0; i < meta.cap; i++) {
      box.appendChild(makeSlot(inSeat[i], meta.key));
    }
  }

  // 预备区
  const readyBox = document.getElementById('readySlots');
  if (readyBox) {
    readyBox.innerHTML = '';
    const inReady = room.players.filter((p) => p.seat === 'ready');
    const rc = document.getElementById('readySeatCount');
    if (rc) rc.textContent = `${inReady.length}/5`;
    for (let i = 0; i < 5; i++) {
      readyBox.appendChild(makeSlot(inReady[i], 'ready'));
    }
  }

  // 地图下拉：把开始界面的选项复制过来（同一套天气/昼夜组合）
  const mapSel = document.getElementById('roomMapPick');
  if (mapSel) {
    if (!mapSel.options.length) {
      const src = document.getElementById('mapPick');
      mapSel.innerHTML = src ? src.innerHTML
        : '<option value="random">随机</option>';
    }
    mapSel.value = room.map || 'random';
  }

  const modeSel = document.getElementById('roomModePick');
  if (modeSel) modeSel.value = room.mode || '1v1';

  const summary = document.getElementById('roomSummary');
  if (summary) {
    const mapText = mapSel && mapSel.selectedOptions[0]
      ? mapSel.selectedOptions[0].textContent : '随机';
    summary.textContent = `当前选择：${mapText}，${(room.mode === '1vN') ? '1v多' : '1v1'}`;
  }
}

/** 造一个座位框：有玩家就显示名字 + 操作，没玩家就显示「空」 */
function makeSlot(p, seat) {
  const el = document.createElement('div');
  el.className = 'seat-slot' + (p ? '' : ' is-empty') + (p && p.isSelf ? ' is-me' : '');
  el.dataset.seat = seat;
  if (seat === 'ready') el.classList.add('ready-slot');

  if (!p) {
    el.textContent = '空';
    return el;
  }

  const nameEl = document.createElement('span');
  nameEl.className = 'slot-name';
  // [联机] 还在游戏里的玩家，名字后面标「（游戏中）」
  nameEl.textContent = p.name + (p.inGame ? '（游戏中）' : '');
  // 自己的名字本身也能点（比只有小按钮更好点）
  if (p.isSelf) nameEl.dataset.renameSelf = '1';
  el.appendChild(nameEl);

  // 自己的框：改名按钮
  if (p.isSelf) {
    const ops = document.createElement('div');
    ops.className = 'slot-ops';

    const ren = document.createElement('button');
    ren.type = 'button';
    ren.className = 'slot-mini';
    ren.dataset.renameSelf = '1';
    ren.textContent = '改名';
    ops.appendChild(ren);

    el.appendChild(ops);
  } else if (seat === 'escape' || seat === 'hunter') {
    // 别人的框：只有在逃脱者 / 追捕者列才有「申请换位」
    //   （预备区的人不在阵容里，没有"换掉他"的意义）
    const ops = document.createElement('div');
    ops.className = 'slot-ops';

    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'slot-mini';
    sw.dataset.swap = p.id;
    sw.textContent = '申请换位';
    ops.appendChild(sw);

    el.appendChild(ops);
  }

  return el;
}
