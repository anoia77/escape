// ===================== 冰霜覆盖层 =====================
//
// 追捕者被冰锥冻住时，屏幕四周结一层霜（覆盖约 40% 视野）。
// 完全用 canvas 画，不依赖图片：
//   · 径向渐变：中心清晰 → 边缘浓白霜
//   · 高斯噪声：霜面粗糙质感
//   · 冰晶枝杈：从边缘往中心生长的分叉纹路
//
// 静态纹理只生成一次并缓存，之后每帧只改整体透明度 —— 开销可以忽略。

let canvas = null;
let ctx2d = null;
let texCanvas = null;       // 预渲染的霜纹（离屏）
let visible = 0;            // 0 = 不显示，1 = 完全显示（用于淡入淡出）

const COVER = 0.58;         // 霜从边缘往中心覆盖的比例（0.58 ≈ 挡住约 55~60% 视野）

/** 伪随机（固定种子，保证每次生成的霜纹一样，不会闪） */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 画一根冰晶枝杈（从边缘往中心的分叉线） */
function drawBranch(g, x, y, angle, len, width, rand, depth) {
  if (depth <= 0 || len < 4) return;
  const x2 = x + Math.cos(angle) * len;
  const y2 = y + Math.sin(angle) * len;

  g.strokeStyle = `rgba(255,255,255,${0.12 + rand() * 0.20})`;
  g.lineWidth = width;
  g.beginPath();
  g.moveTo(x, y);
  // 轻微弯曲，别画成直线
  const mx = (x + x2) / 2 + (rand() - 0.5) * len * 0.28;
  const my = (y + y2) / 2 + (rand() - 0.5) * len * 0.28;
  g.quadraticCurveTo(mx, my, x2, y2);
  g.stroke();

  // 分叉
  const forks = 2 + Math.floor(rand() * 2);
  for (let i = 0; i < forks; i++) {
    const a = angle + (rand() - 0.5) * 1.1;
    drawBranch(g, x2, y2, a, len * (0.48 + rand() * 0.22), width * 0.62, rand, depth - 1);
  }
}

/** 生成一张霜纹纹理（离屏 canvas） */
function buildTexture(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  const rand = mulberry32(20261208);

  // ---- 1. 边缘霜层：径向渐变（中心透明 → 边缘浓白）----
  const cx = w / 2;
  const cy = h / 2;
  const inner = Math.min(w, h) * (0.5 - COVER * 0.5);   // 中心清晰区半径
  const outer = Math.hypot(w, h) / 2;
  const grd = g.createRadialGradient(cx, cy, inner, cx, cy, outer);
  grd.addColorStop(0, 'rgba(255,255,255,0)');
  grd.addColorStop(0.28, 'rgba(226,240,255,0.14)');
  grd.addColorStop(0.55, 'rgba(228,244,255,0.50)');
  grd.addColorStop(0.85, 'rgba(240,250,255,0.78)');
  grd.addColorStop(1, 'rgba(252,255,255,0.94)');
  g.fillStyle = grd;
  g.fillRect(0, 0, w, h);

  // ---- 2. 高斯噪声：粗糙霜面 ----
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    // 中心透明区不噪，边缘才有颗粒感
    const n = (rand() + rand() + rand() - 1.5) * 26;
    d[i] = Math.max(0, Math.min(255, d[i] + n));
    d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
    d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n));
    // 噪声同时扰动 alpha：让霜看起来"有颗粒、有薄有厚"
    const aNoise = (rand() - 0.5) * 34;
    d[i + 3] = Math.max(0, Math.min(255, d[i + 3] + aNoise));
  }
  g.putImageData(img, 0, 0);

  // ---- 3. 冰晶枝杈：从四周往中心长 ----
  const edgeCount = Math.round((w + h) / 42);
  for (let i = 0; i < edgeCount; i++) {
    // 随机挑一边
    const side = Math.floor(rand() * 4);
    let x; let y; let ang;
    if (side === 0) { x = rand() * w; y = 0; ang = Math.PI / 2; }
    else if (side === 1) { x = w; y = rand() * h; ang = Math.PI; }
    else if (side === 2) { x = rand() * w; y = h; ang = -Math.PI / 2; }
    else { x = 0; y = rand() * h; ang = 0; }

    ang += (rand() - 0.5) * 0.9;
    drawBranch(g, x, y, ang, 30 + rand() * Math.min(w, h) * 0.22, 1.6 + rand() * 1.4, rand, 4);
  }

  // ---- 4. 中心一层极薄的雾（让边界不生硬）----
  const veil = g.createRadialGradient(cx, cy, inner * 0.62, cx, cy, inner * 1.5);
  veil.addColorStop(0, 'rgba(220,240,255,0)');
  veil.addColorStop(1, 'rgba(220,240,255,0.14)');
  g.fillStyle = veil;
  g.fillRect(0, 0, w, h);

  return c;
}

function ensureCanvas() {
  if (canvas) return;
  canvas = document.createElement('canvas');
  canvas.id = 'frostOverlay';
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;'
    + 'pointer-events:none;z-index:56;opacity:0;transition:opacity .18s';
  document.body.appendChild(canvas);
  ctx2d = canvas.getContext('2d');
  resize();
  window.addEventListener('resize', resize);
}

function resize() {
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.floor(window.innerWidth * dpr);
  const h = Math.floor(window.innerHeight * dpr);
  canvas.width = w;
  canvas.height = h;
  texCanvas = buildTexture(w, h);
}

/**
 * 每帧调用。
 * @param {number} strength 0~1，冰冻剩余时间的强弱（刚冻上最浓，快结束时变淡）
 * @param {number} dt
 */
export function updateFrostOverlay(strength, dt) {
  if (!strength) {
    // 不显示时彻底移除，避免常驻一张全屏 canvas
    if (canvas) {
      canvas.remove();
      canvas = null;
      ctx2d = null;
      texCanvas = null;
      visible = 0;
    }
    return;
  }

  ensureCanvas();
  if (!ctx2d || !texCanvas) return;

  // 透明度平滑跟随
  visible += (strength - visible) * Math.min(1, dt * 10);
  canvas.style.opacity = visible.toFixed(3);

  // 每帧重绘一次（把缓存纹理贴上去，加一点呼吸感）
  ctx2d.clearRect(0, 0, canvas.width, canvas.height);
  ctx2d.drawImage(texCanvas, 0, 0);
}

/** 强制清除（退出游戏 / 回房间时用） */
export function clearFrostOverlay() {
  if (canvas) {
    canvas.remove();
    canvas = null;
    ctx2d = null;
    texCanvas = null;
  }
  visible = 0;
}
