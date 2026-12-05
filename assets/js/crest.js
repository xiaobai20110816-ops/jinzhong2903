/* ============================================================
   103 · 3D 字符行星环绕校徽
   ------------------------------------------------------------
   两圈字符围绕中央校徽做 3D 公转：
   - 外圈中文校名 / 校训，内圈英文校名 / 班级；
   - 轨道容器在 CSS 里 rotateX 倾斜，字符逐帧 translate3d 定位，
     再反向 rotateX 让字形始终立正；
   - 越靠近观众的字符越大越亮，绕到背后自动缩小变淡；
   - 只在首屏可见、标签页在前台时跑 rAF，切走立即停帧；
   - prefers-reduced-motion 下只摆一帧静态轨道。
   不读写布局，不做 backdrop-filter，50 来个字符的开销可控。
   ============================================================ */

(function () {
  "use strict";

  const box = document.querySelector("[data-crest]");
  if (!box) return;

  const scene = box.querySelector(".pc-scene");
  const cnEl = box.querySelector(".pc-ring.cn");
  const enEl = box.querySelector(".pc-ring.en");
  if (!scene || !cnEl || !enEl) return;

  const CN_TEXT = "厚德载物 · 自强不息 · 求真务实 · 追求卓越";
  const EN_TEXT = "LITERACY VANGUARDS · CLASS 103 · 2024—2027";

  const reduceMotion =
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches;

  let rings = [];
  let size = 0;
  let raf = 0;
  let running = false;
  let visible = true;
  let startedAt = 0;

  function buildRing(el, text, cfg) {
    el.innerHTML = "";
    const chars = Array.from(text);
    const n = chars.length || 1;
    const items = chars.map(function (ch, i) {
      const span = document.createElement("span");
      span.className = "pc-char";
      span.textContent = ch === " " ? "\u00A0" : ch;
      el.appendChild(span);
      return { el: span, base: (i / n) * 360 };
    });
    return {
      items: items,
      radius: cfg.radius,
      tilt: cfg.tilt,
      speed: cfg.speed,
      depthSign: cfg.depthSign,
      minScale: cfg.minScale,
      maxScale: cfg.maxScale
    };
  }

  function measure() {
    const rect = box.getBoundingClientRect();
    size = rect.width || 260;

    // 外圈半径约占整体 41.5%，内圈 33.5%：字符落在校徽外沿，
    // 靠透视拉开前后层次，又不会顶出海报容器。
    rings = [
      buildRing(cnEl, CN_TEXT, {
        radius: size * 0.5,
        tilt: 26,
        speed: 9,
        depthSign: 1,
        minScale: 0.62,
        maxScale: 1.0
      }),
      buildRing(enEl, EN_TEXT, {
        radius: size * 0.41,
        tilt: -30,
        speed: -13,
        depthSign: -1,
        minScale: 0.66,
        maxScale: 1.0
      })
    ];

    place(0);
  }

  function place(t) {
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      for (let i = 0; i < ring.items.length; i++) {
        const it = ring.items[i];
        const a = ((it.base + t * ring.speed) * Math.PI) / 180;
        const x = Math.cos(a) * ring.radius;
        const y = Math.sin(a) * ring.radius;
        // 字符在倾斜轨道上的前后位置：+1 最近，-1 最远
        const depth = Math.sin(a) * ring.depthSign;
        const k = (depth + 1) / 2;
        const scale =
          ring.minScale + (ring.maxScale - ring.minScale) * k;
        const opacity = 0.30 + 0.70 * k;

        it.el.style.transform =
          "translate3d(" + x.toFixed(2) + "px," + y.toFixed(2) + "px,0)" +
          " translate(-50%,-50%)" +
          " rotateX(" + (-ring.tilt) + "deg)" +
          " scale(" + scale.toFixed(3) + ")";
        it.el.style.opacity = opacity.toFixed(3);
      }
    }
  }

  function frame(now) {
    if (!running) return;
    if (!startedAt) startedAt = now;
    place((now - startedAt) / 1000);
    raf = requestAnimationFrame(frame);
  }

  function start() {
    if (running || reduceMotion || document.hidden || !visible) return;
    running = true;
    startedAt = 0;
    raf = requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
    raf = 0;
  }

  measure();

  if (reduceMotion) {
    place(0);
  } else {
    start();
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(
        function (entries) {
          visible = !!(entries[0] && entries[0].isIntersecting);
          if (visible) start();
          else stop();
        },
        { threshold: 0 }
      ).observe(box);
    }
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) stop();
      else start();
    });
  }

  // 视口变化后重新算半径；字符数量不变，重建一次即可
  let resizeTimer = 0;
  addEventListener(
    "resize",
    function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        stop();
        measure();
        start();
      }, 180);
    },
    { passive: true }
  );
})();
