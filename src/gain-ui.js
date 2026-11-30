// ===================== 三选一增益：图标 + 抽取界面 =====================
// 界面参考老式密码锁：3 个框同时高速滚动 → 3.0 / 3.4 / 3.8 秒依次停下 → 选 1 个。
//
// ⚠️ 图标全部用内联 SVG 画（32×32 视口），不用外部图片 —— 好处是不用等美术资源、
//   颜色能跟着主题走，坏处是复杂图形画不了。目前 10 个都够识别。

import { CONFIG } from './config.js';
import { GAINS } from './gain.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- 图标
// 统一语言：24 底色牌由 CSS 给，这里只画"主体图形"。
const ICON_SVG = {
  // 三道速度线 + 一只鞋（加速 5 秒）
  speed5: `<g stroke-linecap="round" fill="none" stroke-width="2.6">
    <path d="M4 9h9M3 16h12M4 23h8" stroke="#8fd6ff"/>
    <path d="M17 24c0-4 2-7 5-7l3 3h4v4z" fill="#ffe27a" stroke="#fff" stroke-width="1.2"/>
    <circle cx="19" cy="25" r="1.6" fill="#333"/>
  </g>`,
  // 盾牌 + 闪电（冲刺后无敌）
  invulnDash: `<g>
    <path d="M16 4l9 4v8c0 6-4 10-9 12-5-2-9-6-9-12V8z" fill="#ffd45e" stroke="#fff" stroke-width="1.4"/>
    <path d="M17 10l-4 7h3l-1 6 5-8h-3z" fill="#7a4a00"/>
  </g>`,
  // 双箭头 + 残影（冲刺距离翻倍）
  dashDouble: `<g stroke-linecap="round" stroke-linejoin="round" fill="none">
    <path d="M7 8l5 8-5 8" stroke="#c9a2ff" stroke-width="3" opacity=".55"/>
    <path d="M13 8l6 8-6 8" stroke="#b085ff" stroke-width="3"/>
    <path d="M20 8l6 8-6 8" stroke="#fff" stroke-width="3"/>
  </g>`,
  // 圆罩 + 挡住的雨滴（环境免疫）
  envImmune: `<g>
    <path d="M6 18a10 10 0 0 1 20 0" fill="none" stroke="#9fe1cb" stroke-width="2.6"/>
    <path d="M6 18h20" stroke="#9fe1cb" stroke-width="2.6" stroke-linecap="round"/>
    <g stroke="#8fd6ff" stroke-width="2" stroke-linecap="round">
      <path d="M10 6v3M16 4v3M22 6v3"/>
    </g>
    <circle cx="9" cy="24" r="1.8" fill="#8fd6ff"/>
    <circle cx="16" cy="26" r="1.8" fill="#8fd6ff"/>
    <circle cx="23" cy="24" r="1.8" fill="#8fd6ff"/>
  </g>`,
  // 蜜瓜 + 星芒（闪光蜜瓜）
  melon: `<g>
    <ellipse cx="16" cy="19" rx="10" ry="8" fill="#7ed957" stroke="#2f6d22" stroke-width="1.4"/>
    <path d="M6 19h20" stroke="#2f6d22" stroke-width="1" opacity=".6"/>
    <path d="M9 15l2 8M16 13v11M23 15l-2 8" stroke="#2f6d22" stroke-width="1" opacity=".5"/>
    <path d="M16 4l1.6 3.4L21 9l-3.4 1.6L16 14l-1.6-3.4L11 9l3.4-1.6z" fill="#fff2a8"/>
  </g>`,
  // 两道速度线（加速 3 秒，比 speed5 少一道）
  speed3: `<g stroke-linecap="round" fill="none" stroke-width="2.8">
    <path d="M5 11h14M4 18h18" stroke="#8fd6ff"/>
    <path d="M11 25h10" stroke="#8fd6ff" opacity=".55"/>
  </g>`,
  // 冰锥 + 结霜（冻结）
  freeze: `<g>
    <path d="M16 3l3.5 13-3.5 13-3.5-13z" fill="#cfeeff" stroke="#6cb6ea" stroke-width="1.2"/>
    <path d="M16 3v26" stroke="#fff" stroke-width="1" opacity=".8"/>
    <g stroke="#9fe1cb" stroke-width="1.8" stroke-linecap="round">
      <path d="M6 8l3 3M26 8l-3 3M6 24l3-3M26 24l-3-3"/>
    </g>
  </g>`,
  // 三张叠牌 + 加号（全都要）
  takeAll: `<g>
    <rect x="4" y="9" width="12" height="16" rx="2" fill="#ffd45e" stroke="#fff" stroke-width="1" transform="rotate(-12 10 17)"/>
    <rect x="10" y="8" width="12" height="16" rx="2" fill="#ffb84d" stroke="#fff" stroke-width="1"/>
    <g stroke="#7a4a00" stroke-width="2.4" stroke-linecap="round">
      <path d="M16 12v8M12 16h8"/>
    </g>
  </g>`,
  // 沙漏（时停）
  timeStop: `<g>
    <path d="M9 4h14M9 28h14" stroke="#ffd45e" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M10 5c0 6 6 7 6 11s-6 5-6 11h12c0-6-6-7-6-11s6-5 6-11z" fill="#fff4c2" stroke="#d9a300" stroke-width="1.2"/>
    <circle cx="16" cy="23" r="1.4" fill="#d9a300"/>
  </g>`,
  // 半透明方块 + 数字 3（路障）
  block3: `<g>
    <rect x="5" y="12" width="22" height="14" rx="2" fill="#a9c3d9" fill-opacity=".55" stroke="#dcecfa" stroke-width="1.6" stroke-dasharray="3 2"/>
    <text x="16" y="24" font-size="12" font-weight="700" fill="#fff" text-anchor="middle" font-family="sans-serif">3</text>
  </g>`
};

/** 返回一个图标容器的 HTML（内联 SVG） */
export function gainIconHTML(id) {
  const svg = ICON_SVG[id] || ICON_SVG.speed5;
  return `<span class="g-icon" data-g="${id}"><svg viewBox="0 0 32 32" width="100%" height="100%">${svg}</svg></span>`;
}

// ---------------------------------------------------------------- 抽取界面
const CELL_H = 84;            // 每个图标格的高度（px），要和 CSS 对齐
const REPEAT = 6;             // 图标条重复几轮（保证滚动时不会看到空白）
// 图标条从第几轮开始对齐（避免一开始就贴边）
// ⚠️ 必须定义在 openGainPick 之上 —— const 不提升，写在文件末尾会在调用时抛 TDZ 异常，
//    表现就是"抽取界面卡在滚动中"，Promise 永不 resolve。
const ALL_START = 2;

let raf = 0;
let resolvePick = null;
let rejectPick = null;

/**
 * 弹出抽取界面，等玩家选一个。
 * @param {string[]} ids 三个增益 id（可重复）
 * @returns {Promise<number>} 选中的下标 0/1/2
 */
// ---------------------------------------------------------------- 抽取界面（手动停止）
// 机制：
//   · 每列生成 SLOT_COUNT 个图标，**按 weights 比例分配**（12% → 12 格），然后打乱
//   · 进界面立刻满速滚动，三列用**同一个偏移** ⇒ 完全同步
//   · 玩家点「停止」（或空格/回车/点格子）→ 线性减速到 0
//   · 停稳后算"显示窗口里哪张图占的面积最多"，那张就是结果
const SLOT_COUNT = 100;     // 每列多少个图标
const WIN_H = 116;          // 显示窗口高度（= .g-box 高度），要和 CSS 对齐
// 点停止后：**匀速（线性）减速**，2 秒整减到 0。
// 减速度 = 当前速度 / STOP_SEC，所以不管当时转多快，停下来都是 1 秒。
const STOP_SEC = 1.0;
const SETTLE_MS = 520;      // 停稳后停留多久再关界面

/** 滚动速度（px/秒）：配置里是"格/秒"，乘格子高度换成像素 */
function rollPxPerSec() {
  const G = CONFIG.gain;
  const gps = G.rollSpeedMin + Math.random() * ((G.rollSpeedMax ?? G.rollSpeedMin) - G.rollSpeedMin);
  return gps * CELL_H;
}

/**
 * 按权重生成一个"图标袋"并打乱。
 * weights 是百分比（合计 100），所以 12% → 12 格。
 */
function buildBag(weights, total) {
  const ids = Object.keys(weights || {});
  if (!ids.length) return [];
  const counts = {};
  let sum = 0;
  for (const id of ids) {
    counts[id] = Math.round(((weights[id] || 0) / 100) * total);
    sum += counts[id];
  }
  // 四舍五入误差补到刚好 total
  let guard = 0;
  while (sum !== total && guard++ < 2000) {
    if (sum < total) {
      let maxId = ids[0];
      for (const id of ids) if ((weights[id] || 0) > (weights[maxId] || 0)) maxId = id;
      counts[maxId]++; sum++;
    } else {
      let maxId = ids[0];
      for (const id of ids) if (counts[id] > counts[maxId]) maxId = id;
      if (counts[maxId] <= 0) break;
      counts[maxId]--; sum--;
    }
  }
  const bag = [];
  for (const id of ids) for (let i = 0; i < counts[id]; i++) bag.push(id);
  // Fisher-Yates
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = bag[i]; bag[i] = bag[j]; bag[j] = t;
  }
  return bag;
}

/**
 * 窗口内"哪张图占的面积最多"。
 * @param {number} gapY 当前视觉偏移（px，0~cycleH）
 * @param {string[]} bag 图标序列
 * @returns {string|null}
 */
function judgeByArea(gapY, bag) {
  const n = bag.length;
  if (!n) return null;
  const idx0 = Math.floor(gapY / CELL_H);
  const off = gapY - idx0 * CELL_H;
  const score = Object.create(null);
  const lastK = Math.ceil((off + WIN_H) / CELL_H);
  for (let k = 0; k <= lastK; k++) {
    const cellTop = k * CELL_H - off;
    const cellBot = cellTop + CELL_H;
    const vis = Math.min(WIN_H, cellBot) - Math.max(0, cellTop);
    if (vis <= 0) continue;
    const id = bag[(((idx0 + k) % n) + n) % n];
    score[id] = (score[id] || 0) + vis;
  }
  let best = null, bestV = -1;
  for (const id in score) if (score[id] > bestV) { bestV = score[id]; best = id; }
  return best;
}

/**
 * 弹出抽取界面，等玩家按停止后判定结果。
 * @returns {Promise<string|null>} 判定出的增益 id
 */
export function openGainPick() {
  return new Promise((resolve, reject) => {
    resolvePick = resolve;
    rejectPick = reject;
    const root = $('gainPick');
    if (!root) { resolve(null); return; }

    root.dataset.phase = 'rolling';
    // ⚠️ 按钮上一轮可能被 hidden=true，必须每次重置，否则第二次进来就没有停止键
    const stopBtnInit = $('gainStopBtn');
    if (stopBtnInit) stopBtnInit.hidden = false;
    for (let i = 0; i < 3; i++) {
      const d = $(`gainDesc${i}`), b = root.querySelector(`.g-info[data-i="${i}"]`);
      if (d) { d.hidden = true; d.innerHTML = ''; }
      if (b) { b.classList.remove('is-open'); b.textContent = '详情'; }
      const box = document.getElementById(`gainBox${i}`);
      if (box) { box.classList.remove('picked'); box.dataset.settled = '0'; }
    }
    document.body.dataset.gain = 'open';
    const hint = $('gainHint');
    const setHint = (txt) => { if (hint) hint.textContent = txt; };

    // ---- 三列各自独立洗牌（顺序随机，互不相同）----
    const bags = [];
    const cycles = [];
    const offsets = [];      // 每列当前视觉偏移（px）
    const speeds = [];       // 每列当前速度（px/秒）
    const stopping = [];     // 每列是否在减速
    const decels = [];       // 每列自己的减速度（px/秒²，进入减速时按当时速度算）
    const settled = [];      // 每列是否已停稳
    const results = [];      // 每列判定出的增益 id
    const stopStartAt = [0, 0, 0];   // 每列开始减速的时刻（诊断用）
    const settleCost = [0, 0, 0];    // 每列实际减速耗时（诊断用）

    // [调试] 指定了 debugFixedColumn 就把那一列填成 100% 同一个增益
    const fixedCols = CONFIG.gain.debugFixedColumn;

    for (let i = 0; i < 3; i++) {
      let bag;
      if (Array.isArray(fixedCols) && fixedCols[i]) {
        bag = new Array(SLOT_COUNT).fill(fixedCols[i]);
      } else {
        bag = buildBag(CONFIG.gain.weights, SLOT_COUNT);
      }
      bags.push(bag);
      cycles.push(Math.max(CELL_H * 2, bag.length * CELL_H - WIN_H));
      offsets.push(Math.random() * CELL_H);     // 起始相位随机，避免三列完全一样
      speeds.push(rollPxPerSec() * 5);          // [改] 转速 ×5
      stopping.push(false);
      decels.push(0);
      settled.push(false);
      results.push(null);

      const strip = document.getElementById(`gainStrip${i}`);
      if (strip) strip.innerHTML = bag.map((id) => `<div class="g-cell">${gainIconHTML(id)}</div>`).join('');
    }

    let nextToStop = 0;        // 下一次点停止要停第几列
    let allSettled = false;
    let raf = 0;
    let last = 0;

    setHint('');

    // 最高速度（用来算模糊程度）
    const MAX_SPEED = (CONFIG.gain.rollSpeedMax || 204) * CELL_H * 5;

    function render() {
      for (let i = 0; i < 3; i++) {
        const strip = document.getElementById(`gainStrip${i}`);
        if (!strip) continue;
        strip.style.transform = `translateY(${-offsets[i]}px)`;
        // [新] 动态模糊：速度越快越糊 ⇒ 减速过程肉眼可见（否则 780 格/秒看不出在减速）
        const k = Math.min(1, speeds[i] / MAX_SPEED);
        const blur = k * k * 7;            // 满速 7px，停下 0
        strip.style.filter = blur > 0.15 ? `blur(${blur.toFixed(1)}px)` : 'none';
      }
    }

    function teardown() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      root.removeEventListener('click', onClick);
      root.removeEventListener('click', onInfo);
      const w = typeof window !== 'undefined' ? window : null;
      if (w) w.removeEventListener('keydown', onKey, true);
      const btn = $('gainStopBtn');
      if (btn) btn.removeEventListener('click', onStop);
      resolvePick = null;
    }

    // 停稳一列：判定 + **把胜出图标吸附到框正中**
    function settleColumn(i) {
      if (settled[i]) return;
      settled[i] = true;
      const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      settleCost[i] = (nowMs - stopStartAt[i]) / 1000;
      const bag = bags[i], cycleH = cycles[i];
      const picked = judgeByArea(offsets[i], bag);
      results[i] = picked;

      // ⚠️ 吸附的必须是 **picked 这个图标** 的格子，不能取"单格面积最大"——
      //   因为 judgeByArea 是按图标累加的（同一图标可能出现两格各占一半，
      //   加起来比一个完整的别家格子还大），两者会给出不同的结果。
      //   这里在可见格子里找**第一个 id === picked 且可见面积最大**的。
      const idx0 = Math.floor(offsets[i] / CELL_H);
      const off = offsets[i] - idx0 * CELL_H;
      const lastK = Math.ceil((off + WIN_H) / CELL_H);
      let winCell = -1, bestVis = -1;
      for (let k = 0; k <= lastK; k++) {
        const cellTop = k * CELL_H - off;
        const vis = Math.min(WIN_H, cellTop + CELL_H) - Math.max(0, cellTop);
        if (vis <= 0) continue;
        const abs = idx0 + k;
        const id = bag[((abs % bag.length) + bag.length) % bag.length];
        if (id !== picked) continue;
        if (vis > bestVis) { bestVis = vis; winCell = ((abs % bag.length) + bag.length) % bag.length; }
      }
      if (winCell < 0) winCell = ((idx0 % bag.length) + bag.length) % bag.length;

      // 让这一格居中：窗口显示 [gapY, gapY+WIN_H]，格占 [winCell*CELL_H, +CELL_H]
      // ⇒ 格中心对齐窗口中心：gapY = winCell*CELL_H + CELL_H/2 - WIN_H/2
      const centerOff = CELL_H / 2 - WIN_H / 2;      // = -16
      let target = winCell * CELL_H + centerOff;
      target = ((target % cycleH) + cycleH) % cycleH;
      offsets[i] = target;
      speeds[i] = 0;

      const box = document.getElementById(`gainBox${i}`);
      if (box) box.dataset.settled = '1';
      render();

      const g = GAINS[picked];
      // [新] 把这一列的增益详情填进 g-desc（点「详情」才展开）
      const descEl = $(`gainDesc${i}`);
      if (descEl && g) {
        const kindText = g.kind === 'skill' ? '主动技能（按 C 使用）'
          : g.kind === 'pending' ? '待触发（下次满足条件时生效）'
          : '立即生效';
        descEl.innerHTML =
          `<b style="color:#ffe27a">${g.name}</b>`
          + `<span style="color:#9fb6cc;font-size:11px;margin-left:6px">${kindText}</span>`
          + `<div style="margin-top:4px;color:#cfe3f5;line-height:1.5">${g.desc || '（暂无说明）'}</div>`;
      }
      console.log(`[抽取] 第 ${i + 1} 列停稳 →`, picked, g ? '（' + g.name + '）' : '',
        '｜ 耗时', settleCost[i].toFixed(2) + 's');
    }

    function frame(now) {
      if (!last) last = now;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;

      let anyMoving = false;
      for (let i = 0; i < 3; i++) {
        if (settled[i]) continue;
        anyMoving = true;
        if (stopping[i]) {
          speeds[i] -= decels[i] * dt;
          if (speeds[i] <= 0) { settleColumn(i); continue; }
        }
        offsets[i] += speeds[i] * dt;
        if (offsets[i] >= cycles[i]) offsets[i] -= cycles[i] * Math.floor(offsets[i] / cycles[i]);
      }
      render();

      if (!anyMoving && !allSettled) {
        allSettled = true;
        onAllSettled();
        return;
      }
      raf = requestAnimationFrame(frame);
    }

    function onAllSettled() {
      root.dataset.phase = 'ready';
      const btn = $('gainStopBtn');
      if (btn) btn.hidden = true;
      setHint('');
      // 三列都停稳后，点任意框 = 选那一列的结果
      root.addEventListener('click', onPickBox);
    }

    function onPickBox(e) {
      if (!allSettled) return;
      if (e.target.closest('.g-info') || e.target.closest('.g-desc')) return;
      const box = e.target.closest('.g-box');
      if (!box) return;
      const i = Number(box.dataset.i);
      const picked = results[i];
      if (!picked) return;
      e.stopPropagation();
      finish(picked, i);
    }

    function finish(picked, colIdx) {
      if (root.dataset.phase === 'done') return;
      root.dataset.phase = 'done';
      const box = document.getElementById(`gainBox${colIdx}`);
      if (box) box.classList.add('picked');
      const g = GAINS[picked];
      setHint('');
      setTimeout(() => {
        delete document.body.dataset.gain;
        const fn = resolvePick;
        teardown();
        root.removeEventListener('click', onPickBox);
        // [改] 把**三列的结果**一起返回 —— 「全都要」要拿另外两列的那两个
        fn?.({ picked, pickedIdx: colIdx, all: results.slice() });
      }, 520);
    }

    function onStop(e) {
      if (e) e.preventDefault();
      if (allSettled) return;
      if (nextToStop >= 3) return;
      // 减速度按"当前速度 / STOP_SEC"算 ⇒ 不管转多快，都是 STOP_SEC 秒停住
      decels[nextToStop] = Math.max(1, speeds[nextToStop] / STOP_SEC);
      stopping[nextToStop] = true;
      stopStartAt[nextToStop] = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      console.log(`[抽取] 第 ${nextToStop + 1} 列开始减速，当前速度 ${(speeds[nextToStop] / CELL_H).toFixed(0)} 格/秒`,
        '｜ 减速度', (decels[nextToStop] / CELL_H).toFixed(0), '格/秒²',
        '｜ 预计', STOP_SEC, '秒停');
      nextToStop++;
      setHint('');
    }

    function onClick(e) {
      if (e.target.closest('.g-info') || e.target.closest('.g-desc')) return;
      if (e.target.closest('#gainStopBtn')) return;
      // 三列都停稳后由 onPickBox 单独处理（它自己注册了监听），这里不再重复
      if (allSettled) return;
      onStop();
    }

    function onInfo(e) {
      const btn = e.target.closest('.g-info');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const i = Number(btn.dataset.i);
      const d = $(`gainDesc${i}`);
      if (!d) return;
      // 还没停稳的列没有"对应增益"，给个提示而不是空白
      if (!settled[i]) {
        d.innerHTML = '<span style="color:#9fb6cc">这一列还在转，停下后才能看详情</span>';
        d.hidden = false;
        btn.classList.add('is-open');
        btn.textContent = '收起';
        return;
      }
      d.hidden = !d.hidden;
      btn.classList.toggle('is-open', !d.hidden);
      btn.textContent = d.hidden ? '详情' : '收起';
    }

    function onKey(e) {
      if (e.code === 'Space' || e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        if (allSettled) return;
        onStop();
      } else if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
        if (!allSettled) return;
        const i = Number(e.code.slice(-1)) - 1;
        if (results[i]) finish(results[i], i);
      }
    }

    root.addEventListener('click', onClick);
    root.addEventListener('click', onInfo);
    const w = typeof window !== 'undefined' ? window : null;
    if (w) w.addEventListener('keydown', onKey, true);
    for (const id of ['gainStopBtn', 'gainStopBtn2', 'gainStopBtn3']) {
      const b = $(id);
      if (b) b.addEventListener('click', onStop);
    }

    raf = requestAnimationFrame(frame);
  });
}


function rollSpeed() {
  const G = CONFIG.gain;
  return G.rollSpeedMin + Math.random() * (G.rollSpeedMax - G.rollSpeedMin);
}
