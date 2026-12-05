/* ============================================================
   103 · 行星轨道主视觉（Canvas 2D 自写 3D）
   ------------------------------------------------------------
   不引入 Three.js：把三维轨道点做透视投影后画到 Canvas 上。
   - 中央校徽 PNG 作为行星本体，叠加球面柔光、金色轮廓与刻度环；
   - 三条不同倾角 / 偏航的椭圆轨道，轨道字符按深度缩放、变淡，
     z > 0 的字符画在校徽之上，z < 0 的被校徽遮住，形成前后穿插；
   - 轨道点阵、刻度、彗尾和星尘都用缓存径向雪碧图，避免逐帧
     shadowBlur / filter，DPR 上限 2，目标 60fps；
   - 鼠标只做轻微视差；离开视口或标签页隐藏时停帧；
   - prefers-reduced-motion 下只画一帧静态图。
   ============================================================ */

(function () {
  "use strict";

  const host = document.querySelector("[data-crest]");
  if (!host) return;
  const canvas = host.querySelector(".crest-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return;

  const TAU = Math.PI * 2;
  const DEG = Math.PI / 180;
  const FONT =
    '"MiSans","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif';
  const BADGE_SRC = "assets/images/school-badge.png";

  const reduceQuery =
    typeof matchMedia === "function"
      ? matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  const hoverQuery =
    typeof matchMedia === "function" ? matchMedia("(hover: hover)") : null;
  let reduceMotion = !!(reduceQuery && reduceQuery.matches);

  const view = { w: 320, h: 200, dpr: 1, cx: 160, cy: 100 };
  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  const cam = { yaw: 0, pitch: 0, x: 0, y: 0 };
  const state = { t: 0, running: false, visible: true, raf: 0, prev: 0 };

  let coreR = 64;
  let focal = 960;
  let palette = null;
  let glows = null;
  const glyphs = new Map();
  let stars = [];
  let rings = [];

  /* ---------- 配色：深色 / 浅色 / 黑绿皮肤 ---------- */
  function readPalette() {
    const root = document.documentElement;
    const swarm = root.getAttribute("data-skin") === "swarm";
    const light = root.getAttribute("data-theme") === "light";

    if (swarm) {
      return {
        goldRGB: "120,255,190",
        cyanRGB: "120,240,255",
        gold: "#d8ffee",
        goldDeep: "#00e07a",
        goldGlow: "rgba(0,255,136,0.80)",
        cyanGlow: "rgba(90,235,255,0.72)",
        rimA: "rgba(170,255,215,0.55)",
        rimB: "rgba(90,230,255,0.26)"
      };
    }
    if (light) {
      return {
        light: true,
        goldRGB: "255,206,96",
        cyanRGB: "120,216,255",
        gold: "#f6bd33",
        goldDeep: "#b8790a",
        goldGlow: "rgba(255,193,68,0.78)",
        cyanGlow: "rgba(92,205,255,0.66)",
        rimA: "rgba(255,241,204,0.58)",
        rimB: "rgba(120,214,255,0.24)"
      };
    }
    return {
      goldRGB: "255,204,112",
      cyanRGB: "126,228,255",
      gold: "#fff0c8",
      goldDeep: "#f0b90b",
      goldGlow: "rgba(255,190,60,0.82)",
      cyanGlow: "rgba(92,220,255,0.72)",
      rimA: "rgba(255,238,190,0.55)",
      rimB: "rgba(110,215,255,0.24)"
    };
  }

  function makeGlow(rgb) {
    const S = 128;
    const c = document.createElement("canvas");
    c.width = c.height = S;
    const g = c.getContext("2d");
    const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grd.addColorStop(0, "rgba(" + rgb + ",0.95)");
    grd.addColorStop(0.16, "rgba(" + rgb + ",0.55)");
    grd.addColorStop(0.42, "rgba(" + rgb + ",0.16)");
    grd.addColorStop(1, "rgba(" + rgb + ",0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, S, S);
    return c;
  }

  function rebuildGlow() {
    glows = {
      gold: makeGlow(palette.goldRGB),
      cyan: makeGlow(palette.cyanRGB),
      red: makeGlow("228,68,54"),
      white: makeGlow("255,250,235")
    };
  }

  function glowAt(sprite, x, y, radius, alpha) {
    if (radius <= 0 || alpha <= 0) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
  }

  /* ---------- 字符雪碧图：一次烘焙辉光，逐帧只贴图 ---------- */
  const SPRITE_SIZE = 54;
  const SPRITE_PAD = 20;
  const SPRITE_SS = 2;

  function glyphFor(ch, kind) {
    const key = kind + "|" + ch;
    const cached = glyphs.get(key);
    if (cached) return cached;

    const probe = document.createElement("canvas").getContext("2d");
    probe.font = "700 " + SPRITE_SIZE + "px " + FONT;
    const textW = Math.max(SPRITE_SIZE * 0.5, probe.measureText(ch).width);
    const c = document.createElement("canvas");
    c.width = Math.ceil((textW + SPRITE_PAD * 2) * SPRITE_SS);
    c.height = Math.ceil((SPRITE_SIZE * 1.3 + SPRITE_PAD * 2) * SPRITE_SS);

    const g = c.getContext("2d");
    g.scale(SPRITE_SS, SPRITE_SS);
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = "700 " + SPRITE_SIZE + "px " + FONT;

    const cx = c.width / (2 * SPRITE_SS);
    const cy = c.height / (2 * SPRITE_SS);
    const lg = g.createLinearGradient(0, cy - SPRITE_SIZE * 0.6, 0, cy + SPRITE_SIZE * 0.6);
    let glowColor;

    if (kind === "en") {
      lg.addColorStop(0, palette.light ? "#e6f8ff" : "#ffffff");
      lg.addColorStop(0.55, palette.light ? "#b9e6fc" : "#eaf8ff");
      lg.addColorStop(1, palette.light ? "#6fb6dd" : "#bfe8ff");
      glowColor = palette.cyanGlow;
    } else {
      lg.addColorStop(0, palette.light ? "#ffe6a4" : "#fffbea");
      lg.addColorStop(0.52, palette.gold);
      lg.addColorStop(1, palette.goldDeep);
      glowColor = palette.goldGlow;
    }

    // 深色细描边：亮视频背景上也能把字从画面里拎出来
    g.lineJoin = "round";
    g.strokeStyle = kind === "en" ? "rgba(4,18,28,0.40)" : "rgba(20,13,4,0.44)";
    g.lineWidth = 3.2;
    g.strokeText(ch, cx, cy);

    g.fillStyle = lg;
    g.shadowColor = glowColor;
    g.shadowBlur = 26;
    g.fillText(ch, cx, cy);
    g.shadowBlur = 11;
    g.fillText(ch, cx, cy);
    g.shadowBlur = 0;
    g.fillText(ch, cx, cy);

    const entry = {
      img: c,
      w: c.width / SPRITE_SS,
      h: c.height / SPRITE_SS,
      size: SPRITE_SIZE
    };
    glyphs.set(key, entry);
    return entry;
  }

  function drawGlyph(ch, kind, x, y, fontPx, alpha) {
    if (alpha <= 0.015) return;
    const sp = glyphFor(ch, kind);
    const k = fontPx / sp.size;
    if (k <= 0.02) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(
      sp.img,
      x - (sp.w * k) / 2,
      y - (sp.h * k) / 2,
      sp.w * k,
      sp.h * k
    );
  }

  /* ---------- 场景尺寸与轨道参数 ---------- */
  function layout() {
    coreR = Math.max(
      56,
      Math.min(100, view.w * 0.215, view.h * 0.30)
    );
    focal = view.w * 2.4;
    view.cx = view.w * 0.5;
    view.cy = view.h * 0.5;

    const W = view.w;
    const probe = document.createElement("canvas").getContext("2d");

    rings = [
      {
        radius: W * 0.41,
        tilt: 54 * DEG,
        yaw: -26 * DEG,
        roll: -10 * DEG,
        speed: 0.18,
        phase: 0.4,
        tokens: ["素养领军班", "素养领军班"],
        kind: "cn",
        font: Math.max(13, Math.min(16, W * 0.038)),
        color: "gold",
        comet: 1.2
      },
      {
        radius: W * 0.38,
        tilt: 34 * DEG,
        yaw: 30 * DEG,
        roll: 16 * DEG,
        speed: -0.26,
        phase: 2.1,
        tokens: ["LITERACY", "VANGUARDS", "CLASS 103"],
        kind: "en",
        font: Math.max(9, Math.min(11, W * 0.022)),
        color: "cyan",
        ticks: true,
        comet: 4.1
      },
      {
        radius: W * 0.46,
        tilt: 74 * DEG,
        yaw: -10 * DEG,
        roll: 5 * DEG,
        speed: 0.12,
        phase: 4.3,
        tokens: ["1902", "2026", "103"],
        kind: "num",
        font: Math.max(11, Math.min(14, W * 0.029)),
        color: "gold",
        comet: 2.8
      }
    ];

    rings.forEach(function (ring) {
      // 按最长词牌半宽回收半径：词牌转到最左/最右时也不会被画布裁掉
      probe.font = "700 " + ring.font + "px " + FONT;
      let half = 0;
      for (let i = 0; i < ring.tokens.length; i++) {
        half = Math.max(half, probe.measureText(ring.tokens[i]).width * 0.5);
      }
      const cap = view.w * 0.5 - half - 6;
      ring.radius = Math.min(ring.radius, Math.max(view.w * 0.24, cap));

      ring.cosT = Math.cos(ring.tilt);
      ring.sinT = Math.sin(ring.tilt);
      ring.cosY = Math.cos(ring.yaw);
      ring.sinY = Math.sin(ring.yaw);
      ring.cosR = Math.cos(ring.roll);
      ring.sinR = Math.sin(ring.roll);
      const span = Math.abs(ring.radius * ring.sinT);
      ring.pMin = focal / (focal + span);
      ring.pMax = focal / (focal - span);
    });

    buildStars();
  }

  function buildStars() {
    const count = Math.round(
      Math.min(88, Math.max(44, (view.w * view.h) / 1250))
    );
    stars = [];
    for (let i = 0; i < count; i++) {
      const a = Math.random() * TAU;
      const rad = Math.sqrt(Math.random());
      stars.push({
        x: Math.cos(a) * rad * view.w * 0.5,
        y: Math.sin(a) * rad * view.h * 0.47,
        z: (Math.random() * 2 - 1) * view.w * 0.32,
        r: 0.35 + Math.random() * 1.35,
        tw: 0.35 + Math.random() * 0.9,
        ph: Math.random() * TAU,
        cyan: Math.random() < 0.22
      });
    }
  }

  /* ---------- 3D → 2D ---------- */
  function project(x, y, z) {
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);
    const x1 = x * cy + z * sy;
    const z1 = -x * sy + z * cy;
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const y1 = y * cp - z1 * sp;
    const z2 = y * sp + z1 * cp;
    const p = focal / (focal - z2);
    return {
      x: view.cx + cam.x + x1 * p,
      y: view.cy + cam.y + y1 * p,
      z: z2,
      p: p
    };
  }

  /* 轨道上的点：圆 → 滚转 → 倾斜 → 偏航 */
  function ringPoint(ring, angle, radius) {
    const R = radius == null ? ring.radius : radius;
    const ca = Math.cos(angle) * R;
    const sa = Math.sin(angle) * R;
    const xr = ca * ring.cosR - sa * ring.sinR;
    const yr = ca * ring.sinR + sa * ring.cosR;
    const yt = yr * ring.cosT;
    const zt = yr * ring.sinT;
    const xf = xr * ring.cosY + zt * ring.sinY;
    const zf = -xr * ring.sinY + zt * ring.cosY;
    return project(xf, yt, zf);
  }

  function depthOf(p, ring) {
    const d = (p.p - ring.pMin) / (ring.pMax - ring.pMin || 1);
    return d < 0 ? 0 : d > 1 ? 1 : d;
  }

  function rgbOf(ring) {
    return ring.color === "cyan" ? palette.cyanRGB : palette.goldRGB;
  }

  /* ---------- 轨道线、点阵、刻度 ---------- */
  function drawOrbitPath(ring, pts, front) {
    const n = pts.length - 1;
    const rgb = rgbOf(ring);
    ctx.globalCompositeOperation = "lighter";
    ctx.beginPath();
    let pen = false;
    let firstX = 0;
    let firstY = 0;
    let lastX = 0;
    let lastY = 0;
    let hasFront = false;
    for (let i = 0; i <= n; i++) {
      const p = pts[i];
      const ok = front ? p.z > 0 : p.z <= 0;
      if (ok) {
        if (!pen) {
          ctx.moveTo(p.x, p.y);
          pen = true;
          if (front && !hasFront) {
            firstX = p.x;
            firstY = p.y;
            hasFront = true;
          }
        } else {
          ctx.lineTo(p.x, p.y);
        }
        if (front) {
          lastX = p.x;
          lastY = p.y;
        }
      } else {
        pen = false;
      }
    }

    // 正面轨道先垫一条极淡的暗线，再叠金色辉光：亮视频上也能看清轨迹
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (front) {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(5,8,14,0.26)";
      ctx.lineWidth = 3.6;
      ctx.stroke();
    }

    // 外层柔光（叠加）+ 实心金色线芯（正常混合），亮背景也不会被冲成白色
    ctx.globalCompositeOperation = "lighter";
    ctx.strokeStyle = "rgba(" + rgb + "," + (front ? "0.22" : "0.035") + ")";
    ctx.lineWidth = front ? 9 : 3;
    ctx.stroke();
    ctx.globalCompositeOperation = "source-over";
    ctx.strokeStyle = "rgba(" + rgb + "," + (front ? "0.94" : "0.15") + ")";
    ctx.lineWidth = front ? 2.4 : 0.7;
    ctx.stroke();

    // 轨道从行星边缘穿出的两个交点补一点小光斑，强化“绕到球后面”的读感
    if (front && hasFront) {
      const sprite = ring.color === "cyan" ? glows.cyan : glows.gold;
      glowAt(sprite, firstX, firstY, 7.5, 0.45);
      glowAt(sprite, lastX, lastY, 7.5, 0.45);
      ctx.globalAlpha = 1;
    }

    // 沿轨道流动的虚线光流：让轨道有“能量在跑”的速度感
    ctx.globalCompositeOperation = "lighter";
    if (front) {
      ctx.setLineDash([2.5, 14]);
      ctx.lineDashOffset = -(state.t * ring.speed * 90 + ring.phase * 30);
      ctx.strokeStyle = "rgba(" + rgb + ",0.9)";
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.lineDashOffset = 0;
      ctx.setLineDash([]);
    } else {
      ctx.globalAlpha = 0.2;
      ctx.setLineDash([2, 20]);
      ctx.lineDashOffset = -(state.t * ring.speed * 90);
      ctx.strokeStyle = "rgba(" + rgb + ",0.7)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.lineDashOffset = 0;
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
    ctx.globalCompositeOperation = "lighter";

    // 点阵：近处更亮更大，背面只留一层很淡的虚线，拉开前后层次
    const step = Math.max(1, Math.round(n / 54));
    let dot = 0;
    for (let i = 0; i < n; i += step) {
      const p = pts[i];
      if ((p.z > 0) !== front) continue;
      const d = depthOf(p, ring);
      ctx.globalAlpha = front ? 0.20 + 0.75 * d * d : 0.02 + 0.16 * d * d;
      ctx.fillStyle = "rgb(" + rgb + ")";
      ctx.beginPath();
      ctx.arc(p.x, p.y, front ? 0.6 + 1.35 * d : 0.3 + 0.5 * d, 0, TAU);
      ctx.fill();
      if (front && dot % 7 === 0 && d > 0.22) {
        glowAt(
          ring.color === "cyan" ? glows.cyan : glows.gold,
          p.x,
          p.y,
          2.2 + 3.6 * d,
          0.09 + 0.18 * d
        );
      }
      dot++;
    }
    ctx.globalAlpha = 1;

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    if (!ring.ticks) return;
    // 细刻度：像一段轨道仪表，每隔一段加长一格
    for (let k = 0; k < 28; k++) {
      const a = (k / 28) * TAU + ring.phase + state.t * ring.speed;
      const major = k % 3 === 0;
      const p0 = ringPoint(ring, a, ring.radius * (major ? 1.014 : 1.022));
      const p1 = ringPoint(ring, a, ring.radius * (major ? 1.062 : 1.046));
      const frontSeg = p0.z > 0;
      if (frontSeg !== front) continue;
      const d = depthOf(p0, ring);
      ctx.globalAlpha = front
        ? (major ? 0.28 : 0.14) + (major ? 0.5 : 0.3) * d
        : 0.03 + 0.08 * d;
      ctx.strokeStyle = "rgb(" + rgb + ")";
      ctx.lineWidth = major ? 1.1 : 0.65;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  function drawComet(ring, front) {
    ctx.globalCompositeOperation = "lighter";
    const head = state.t * ring.speed * 2.55 + ring.phase * 1.7;
    const dir = ring.speed >= 0 ? 1 : -1;
    const rgb = rgbOf(ring);
    const N = 20;
    let lastX = 0;
    let lastY = 0;
    let hasLast = false;

    for (let j = N; j >= 0; j--) {
      const a = head - j * 0.029 * dir;
      const p = ringPoint(ring, a);
      if ((p.z > 0) !== front) {
        hasLast = false;
        continue;
      }
      const d = depthOf(p, ring);
      const fade = 1 - j / (N + 1);
      if (j > 0 && hasLast) {
        ctx.globalAlpha = (front ? 0.78 : 0.16) * fade * fade * (0.35 + 0.65 * d);
        ctx.strokeStyle = "rgb(" + rgb + ")";
        ctx.lineWidth = 0.4 + 2.3 * fade * d;
        ctx.beginPath();
        ctx.moveTo(lastX, lastY);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
      if (j === 0) {
        glowAt(
          ring.color === "cyan" ? glows.cyan : glows.gold,
          p.x,
          p.y,
          14 + 15 * d,
          (front ? 0.82 : 0.24) + 0.24 * d
        );
        ctx.globalAlpha = front ? 0.95 : 0.35;
        ctx.fillStyle = "#fffdf2";
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.6 + 2.0 * d, 0, TAU);
        ctx.fill();
      }
      lastX = p.x;
      lastY = p.y;
      hasLast = true;
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  /* 沿轨道流动的小光点：短拖尾，补足“速度感” */
  function drawMotes(ring, front) {
    ctx.globalCompositeOperation = "lighter";
    const rgb = rgbOf(ring);
    const dir = ring.speed >= 0 ? 1 : -1;
    const count = 4;
    for (let k = 0; k < count; k++) {
      const head =
        state.t * ring.speed * 1.55 +
        ring.phase * 2.3 +
        (k / count) * TAU;
      let lastX = 0;
      let lastY = 0;
      let hasLast = false;
      for (let j = 3; j >= 0; j--) {
        const p = ringPoint(ring, head - j * 0.024 * dir);
        if ((p.z > 0) !== front) {
          hasLast = false;
          continue;
        }
        const d = depthOf(p, ring);
        const fade = 1 - j / 4;
        if (j > 0 && hasLast) {
          ctx.globalAlpha = (front ? 0.44 : 0.09) * fade * fade * (0.35 + 0.65 * d);
          ctx.strokeStyle = "rgb(" + rgb + ")";
          ctx.lineWidth = 0.4 + 1.4 * fade * d;
          ctx.beginPath();
          ctx.moveTo(lastX, lastY);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
        } else if (j === 0) {
          ctx.globalAlpha = front ? 0.55 + 0.4 * d : 0.08 + 0.1 * d;
          ctx.fillStyle = "rgb(" + rgb + ")";
          ctx.beginPath();
          ctx.arc(p.x, p.y, 0.6 + 1.1 * d, 0, TAU);
          ctx.fill();
          if (front) {
            glowAt(
              ring.color === "cyan" ? glows.cyan : glows.gold,
              p.x,
              p.y,
              3 + 3.5 * d,
              0.10 + 0.16 * d
            );
          }
        }
        lastX = p.x;
        lastY = p.y;
        hasLast = true;
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  /* ---------- 星尘 ---------- */
  function drawStars(front) {
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i];
      const ang = state.t * 0.035 * s.tw;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const x = s.x * ca + s.z * sa;
      const z = -s.x * sa + s.z * ca;
      const p = project(x, s.y, z);
      if ((p.z > 0) !== front) continue;
      const d = (p.p - 0.8) / 0.5;
      const alpha = (0.12 + 0.48 * Math.max(0, Math.min(1, d))) *
        (0.55 + 0.45 * Math.sin(state.t * 0.9 + s.ph));
      ctx.globalAlpha = Math.max(0.03, alpha);
      ctx.fillStyle = s.cyan
        ? "rgba(" + palette.cyanRGB + ",0.9)"
        : "rgba(" + palette.goldRGB + ",0.9)";
      ctx.beginPath();
      ctx.arc(p.x, p.y, s.r * (0.7 + 0.5 * p.p), 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  /* ---------- 中央行星 ---------- */
  function drawCore() {
    ctx.globalCompositeOperation = "source-over";
    const bob = reduceMotion ? 0 : Math.sin(state.t * 0.9) * 1.5;
    const breathe = reduceMotion ? 1 : 1 + Math.sin(state.t * 0.55) * 0.018;
    const cx = view.cx + cam.x;
    const cy = view.cy + cam.y + bob;
    const r = coreR * breathe;

    // 1) 柔和的深色径向暗角：大半径缓慢淡出，不做出黑圆盘边缘
    let grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * 3.1);
    grad.addColorStop(0, "rgba(4,8,16,0.62)");
    grad.addColorStop(0.3, "rgba(4,8,16,0.50)");
    grad.addColorStop(0.56, "rgba(4,8,16,0.30)");
    grad.addColorStop(0.79, "rgba(4,8,16,0.10)");
    grad.addColorStop(1, "rgba(4,8,16,0)");
    ctx.fillStyle = grad;
    ctx.fillRect(cx - r * 3.1, cy - r * 3.1, r * 6.2, r * 6.2);

    // 2) 金色外辉
    grad = ctx.createRadialGradient(cx, cy, r * 0.85, cx, cy, r * 2.9);
    grad.addColorStop(0, "rgba(" + palette.goldRGB + ",0.58)");
    grad.addColorStop(0.34, "rgba(" + palette.goldRGB + ",0.24)");
    grad.addColorStop(0.68, "rgba(" + palette.cyanRGB + ",0.08)");
    grad.addColorStop(1, "rgba(" + palette.cyanRGB + ",0)");
    ctx.fillStyle = grad;
    ctx.fillRect(cx - r * 2.9, cy - r * 2.9, r * 5.8, r * 5.8);

    // 2.5) 贴着校徽的金色大气层
    const atmo = ctx.createRadialGradient(cx, cy, r * 0.98, cx, cy, r * 1.27);
    atmo.addColorStop(0, "rgba(" + palette.goldRGB + ",0)");
    atmo.addColorStop(0.42, "rgba(" + palette.goldRGB + ",0.14)");
    atmo.addColorStop(0.58, "rgba(" + palette.goldRGB + ",0.52)");
    atmo.addColorStop(0.72, "rgba(" + palette.goldRGB + ",0.10)");
    atmo.addColorStop(1, "rgba(" + palette.goldRGB + ",0)");
    ctx.fillStyle = atmo;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.27, 0, TAU);
    ctx.fill();

    // 3) 深色玻璃行星本体：有明确的金色边缘与球面明暗，
    //    是“星球”而不是一块平铺的黑圆盘
    const body = ctx.createRadialGradient(
      cx - r * 0.38,
      cy - r * 0.44,
      r * 0.05,
      cx,
      cy,
      r * 1.02
    );
    body.addColorStop(0, "rgba(38,50,70,0.98)");
    body.addColorStop(0.36, "rgba(17,24,40,0.985)");
    body.addColorStop(0.72, "rgba(8,13,24,0.99)");
    body.addColorStop(1, "rgba(3,7,14,0.99)");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.02, 0, TAU);
    ctx.fill();

    // 4) 校徽本体：红色印章在深色球体上，用预烘焙辉光代替逐帧 shadowBlur
    if (badgeReady) {
      glowAt(glows.red, cx, cy, r * 1.62, 0.52);
      ctx.drawImage(badge, cx - r, cy - r, r * 2, r * 2);
      ctx.globalCompositeOperation = "screen";
      ctx.globalAlpha = 0.16;
      ctx.drawImage(badge, cx - r, cy - r, r * 2, r * 2);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    } else {
      ctx.strokeStyle = palette.rimA;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.96, 0, TAU);
      ctx.stroke();
    }

    // 5) 球面光影：左上微亮、右下压暗，让它像一颗星球而不是贴纸
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.985, 0, TAU);
    ctx.clip();
    grad = ctx.createRadialGradient(
      cx - r * 0.38,
      cy - r * 0.42,
      r * 0.04,
      cx - r * 0.38,
      cy - r * 0.42,
      r * 1.18
    );
    grad.addColorStop(0, "rgba(255,250,232,0.20)");
    grad.addColorStop(0.42, "rgba(255,236,190,0.04)");
    grad.addColorStop(0.78, "rgba(0,0,0,0.24)");
    grad.addColorStop(1, "rgba(0,0,0,0.58)");
    ctx.globalCompositeOperation = "soft-light";
    ctx.fillStyle = grad;
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

    // 左上镜面高光：用缓存光斑贴图代替逐帧大渐变，省一点填充成本
    ctx.globalCompositeOperation = "screen";
    glowAt(glows.white, cx - r * 0.34, cy - r * 0.4, r * 0.72, 0.24);
    ctx.globalAlpha = 1;
    ctx.restore();

    // 6) 金色轮廓：左上暖、右下冷
    const rim = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    rim.addColorStop(0, palette.rimA);
    rim.addColorStop(0.48, "rgba(255,236,190,0.08)");
    rim.addColorStop(1, palette.rimB);
    ctx.strokeStyle = rim;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.012, 0, TAU);
    ctx.stroke();

    // 6.5) 一条更利落的金色行星环，右下补一点冷色
    ctx.strokeStyle = "rgba(" + palette.goldRGB + ",0.52)";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.045, 0, TAU);
    ctx.stroke();
    ctx.strokeStyle = "rgba(" + palette.cyanRGB + ",0.38)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.052, 0.25, 1.55);
    ctx.stroke();

    // 7) 左上角一条细高光，像玻璃星盘的边缘反光
    ctx.globalCompositeOperation = "screen";
    ctx.strokeStyle = "rgba(255,247,224,0.32)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.0, -2.72, -1.42);
    ctx.stroke();
    ctx.globalCompositeOperation = "source-over";

    // 8) 金色科技刻度环：60 格刻度 + 虚线外环 + 两段 HUD 弧，缓慢自转
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(reduceMotion ? 0 : state.t * 0.085);
    ctx.globalCompositeOperation = "source-over";

    const tickR = r * 1.16;
    for (let k = 0; k < 44; k++) {
      const major = k % 4 === 0;
      const long = k % 11 === 0;
      const a = (k / 44) * TAU;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const len = long ? r * 0.085 : major ? r * 0.05 : r * 0.024;
      ctx.globalAlpha = long ? 0.9 : major ? 0.62 : 0.34;
      ctx.strokeStyle = "rgb(" + palette.goldRGB + ")";
      ctx.lineWidth = long ? 2 : major ? 1.3 : 0.8;
      ctx.beginPath();
      ctx.moveTo(ca * tickR, sa * tickR);
      ctx.lineTo(ca * (tickR + len), sa * (tickR + len));
      ctx.stroke();

      if (long) {
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = 0.32;
        ctx.lineWidth = 4.5;
        ctx.stroke();
        ctx.globalCompositeOperation = "source-over";
      }
    }

    ctx.globalAlpha = 0.38;
    ctx.setLineDash([2, 9]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgb(" + palette.goldRGB + ")";
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.3, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.globalAlpha = 0.82;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.345, -1.18, 0.3);
    ctx.stroke();

    ctx.globalAlpha = 0.52;
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = "rgb(" + palette.cyanRGB + ")";
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.38, 1.72, 2.86);
    ctx.stroke();

    ctx.restore();
  }

  /* ---------- 一帧 ---------- */
  function drawFrame(t) {
    state.t = t;
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";
    ctx.clearRect(0, 0, view.w, view.h);

    // 先算三条轨道的投影点，前后两半各画一次
    const data = [];
    for (let ri = 0; ri < rings.length; ri++) {
      const ring = rings[ri];
      const n = 132;
      const pts = new Array(n + 1);
      const rot = t * ring.speed + ring.phase;
      for (let i = 0; i <= n; i++) {
        pts[i] = ringPoint(ring, rot + (i / n) * TAU);
      }
      data.push({ ring: ring, pts: pts });
    }

    drawStars(false);

    // 背面：轨道、彗尾、流动光点、字符
    for (let i = 0; i < data.length; i++) {
      drawOrbitPath(data[i].ring, data[i].pts, false);
      drawComet(data[i].ring, false);
      drawMotes(data[i].ring, false);
    }

    const backChars = [];
    const frontChars = [];

    for (let i = 0; i < data.length; i++) {
      const ring = data[i].ring;
      const rot = t * ring.speed + ring.phase;
      const n = ring.tokens.length;
      for (let k = 0; k < n; k++) {
        const token = ring.tokens[k];
        const p = ringPoint(ring, rot + (k / n) * TAU);
        const d = depthOf(p, ring);
        const frontSide = p.z > 0;
        const size = ring.font * p.p * (0.94 + 0.10 * d);
        const sp = glyphFor(token, ring.kind);
        const scale = size / sp.size;
        const wordW = sp.w * scale;
        const wordH = sp.h * scale;

        // 正面词牌若离校徽太近，沿径向轻轻推到球体之外，
        // 避免文字压在校徽下缘；再夹在画布内，防止被裁切
        let lx = p.x;
        let ly = p.y;
        if (frontSide) {
          const bx = view.cx + cam.x;
          const by = view.cy + cam.y;
          let dx = lx - bx;
          let dy = ly - by;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const halfW = wordW / 2 + 2;
          const halfH = wordH / 2 + 2;

          // 按词牌外框（不是中心点）算它和球面的最近距离，保证整块文字都在球外
          const edgeX = Math.max(0, Math.abs(dx) - halfW);
          const edgeY = Math.max(0, Math.abs(dy) - halfH);
          const edgeDist = Math.sqrt(edgeX * edgeX + edgeY * edgeY);
          const need = coreR + 8 - edgeDist;
          if (need > 0) {
            lx += (dx / dist) * need;
            ly += (dy / dist) * need;
          }

          lx = Math.max(halfW, Math.min(view.w - halfW, lx));
          ly = Math.max(halfH, Math.min(view.h - halfH, ly));
        }

        (frontSide ? frontChars : backChars).push({
          x: lx,
          y: ly,
          z: p.z,
          ch: token,
          kind: ring.kind,
          size: size,
          alpha: frontSide
            ? 0.52 + 0.48 * Math.pow(d, 0.8)
            : 0.06 + 0.17 * d,
          haloA: frontSide ? 0.22 + 0.28 * d : 0.02 + 0.03 * d,
          haloR: Math.max(size * 2.2, wordW * 0.8),
          halo: ring.color
        });
      }
    }
    backChars.sort(function (a, b) { return a.z - b.z; });
    frontChars.sort(function (a, b) { return a.z - b.z; });

    for (let i = 0; i < backChars.length; i++) {
      const it = backChars[i];
      glowAt(it.halo === "cyan" ? glows.cyan : glows.gold, it.x, it.y, it.haloR, it.haloA);
      drawGlyph(it.ch, it.kind, it.x, it.y, it.size, it.alpha);
    }
    ctx.globalAlpha = 1;

    drawCore();

    drawStars(true);
    for (let i = 0; i < data.length; i++) {
      drawOrbitPath(data[i].ring, data[i].pts, true);
      drawComet(data[i].ring, true);
      drawMotes(data[i].ring, true);
    }
    for (let i = 0; i < frontChars.length; i++) {
      const it = frontChars[i];
      glowAt(it.halo === "cyan" ? glows.cyan : glows.gold, it.x, it.y, it.haloR, it.haloA);
      drawGlyph(it.ch, it.kind, it.x, it.y, it.size, it.alpha);
    }
    ctx.globalAlpha = 1;
  }

  /* ---------- 尺寸 / 幻灯片调度 ---------- */
  function resize() {
    // 用 clientWidth/Height：入场动画的 scale 会改变 getBoundingClientRect，
    // 若按缩放后的尺寸建画布，动画结束后画布会比容器小一圈
    const w = Math.max(120, Math.round(host.clientWidth));
    const h = Math.max(80, Math.round(host.clientHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    view.w = w;
    view.h = h;
    view.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layout();
    if (!state.running) drawFrame(state.t);
  }

  function updateCamera() {
    pointer.x += (pointer.tx - pointer.x) * 0.07;
    pointer.y += (pointer.ty - pointer.y) * 0.07;
    const targetYaw = reduceMotion ? 0 : pointer.x * 0.16;
    const targetPitch = reduceMotion ? 0 : pointer.y * 0.10;
    cam.yaw += (targetYaw - cam.yaw) * 0.07;
    cam.pitch += (targetPitch - cam.pitch) * 0.07;
    cam.x += ((reduceMotion ? 0 : -pointer.x * 6) - cam.x) * 0.07;
    cam.y += ((reduceMotion ? 0 : -pointer.y * 4.5) - cam.y) * 0.07;
  }

  function frame(now) {
    if (!state.running) return;
    state.raf = requestAnimationFrame(frame);
    if (now - state.prev < 15) return;
    const dt = state.prev ? Math.min(0.05, (now - state.prev) / 1000) : 0;
    state.prev = now;
    updateCamera();
    drawFrame(state.t + dt);
  }

  function start() {
    if (state.running || reduceMotion || document.hidden || !state.visible) return;
    state.running = true;
    state.prev = 0;
    state.raf = requestAnimationFrame(frame);
  }

  function stop() {
    state.running = false;
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
  }

  /* ---------- 校徽图片 ---------- */
  const badge = new Image();
  let badgeReady = false;
  badge.decoding = "async";
  badge.onload = function () {
    badgeReady = true;
    if (!state.running) drawFrame(state.t);
  };
  badge.onerror = function () {
    badgeReady = false;
  };
  badge.src = BADGE_SRC;

  /* ---------- 主题 / 字体变化 ---------- */
  palette = readPalette();
  rebuildGlow();

  if (typeof MutationObserver === "function") {
    new MutationObserver(function () {
      palette = readPalette();
      rebuildGlow();
      glyphs.clear();
      if (!state.running) drawFrame(state.t);
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-skin"]
    });
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      if (glyphs.size) {
        glyphs.clear();
        if (!state.running) drawFrame(state.t);
      }
    });
  }

  /* ---------- 鼠标视差 ---------- */
  if (hoverQuery && hoverQuery.matches) {
    const stage = host.closest(".poster-screen") || host;
    stage.addEventListener(
      "pointermove",
      function (e) {
        if (e.pointerType && e.pointerType !== "mouse") return;
        const r = stage.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const nx = ((e.clientX - r.left) / r.width - 0.5) * 2;
        const ny = ((e.clientY - r.top) / r.height - 0.5) * 2;
        pointer.tx = Math.max(-1, Math.min(1, nx));
        pointer.ty = Math.max(-1, Math.min(1, ny));
      },
      { passive: true }
    );
    stage.addEventListener(
      "pointerleave",
      function () {
        pointer.tx = 0;
        pointer.ty = 0;
      },
      { passive: true }
    );
  }

  /* ---------- 可见性 ---------- */
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(
      function (entries) {
        state.visible = !!(entries[0] && entries[0].isIntersecting);
        if (state.visible) start();
        else stop();
      },
      { threshold: 0 }
    ).observe(host);
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) stop();
    else start();
  });

  if (reduceQuery) {
    const onReduce = function () {
      reduceMotion = reduceQuery.matches;
      if (reduceMotion) {
        stop();
        cam.yaw = 0;
        cam.pitch = 0;
        cam.x = 0;
        cam.y = 0;
        drawFrame(state.t);
      } else {
        start();
      }
    };
    if (reduceQuery.addEventListener) reduceQuery.addEventListener("change", onReduce);
    else if (reduceQuery.addListener) reduceQuery.addListener(onReduce);
  }

  /* ---------- 启动 ---------- */
  resize();

  if (reduceMotion) {
    drawFrame(0);
  } else {
    start();
    let resizeTimer = 0;
    window.addEventListener(
      "resize",
      function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
          stop();
          resize();
          start();
        }, 160);
      },
      { passive: true }
    );
  }
})();
