/* ============================================================
   360° 全景查看器（自研 WebGL，按需加载本地 three.js）
   - 多分辨率瓦片：最小层先全量铺底，再按视野/缩放加载当前层的可见瓦片
   - 交互：拖拽 + 惯性、滚轮 / 双指缩放、键盘、手机陀螺仪、全屏
   - 对外只暴露 window.C103Pano360.open(list, index) / close()
   ============================================================ */
(() => {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;

  const MIN_FOV = 22;
  const MAX_FOV = 100;
  const MAX_PITCH = 85; // 度
  const MAX_DPR = 2;
  const MAX_TILE_REQ = 6;
  const THREE_URL = "assets/js/vendor/three.min.js";

  let threePromise = null;
  function loadThree() {
    if (window.THREE) return Promise.resolve(window.THREE);
    if (threePromise) return threePromise;
    threePromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = THREE_URL;
      s.onload = () => (window.THREE ? resolve(window.THREE) : reject(new Error("three.js 加载失败")));
      s.onerror = () => {
        threePromise = null;
        reject(new Error("查看器脚本加载失败，请刷新重试"));
      };
      document.head.append(s);
    });
    return threePromise;
  }

  function clamp(n, a, b) {
    return Math.max(a, Math.min(b, n));
  }

  function fmtPixels(n) {
    n = Number(n || 0);
    if (!n) return "";
    if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, "") + " 亿像素";
    if (n >= 1e4) return (n / 1e4).toFixed(0) + " 万像素";
    return n + " 像素";
  }

  const el = {};
  let _zee = null;
  let _q0 = null;
  let _q1 = null;
  let _qA = null;
  let _qB = null;
  let _euler = null;
  let _dir = null;

  const S = {
    inited: false,
    open: false,
    list: [],
    index: 0,
    pano: null,
    THREE: null,
    renderer: null,
    scene: null,
    camera: null,
    ro: null,
    stageW: 1,
    stageH: 1,
    ctx: null,
    raf: 0,
    last: 0,
    yaw: 0, // 度，经度（0 = 画面正中，向东为正）
    pitch: 0, // 度，纬度（向上为正）
    fov: 70, // 度，垂直视角
    defaultFov: 70,
    velYaw: 0,
    velPitch: 0,
    pointers: new Map(),
    dragging: false,
    lastMoveT: 0,
    pinchDist: 0,
    dirtyDetail: true,
    detailAt: 0,
    gyroOn: false,
    gyroGot: false,
    gyroQuat: null,
    gyroBaseQ: null,
    gyroOffsetYaw: 0,
    gyroOffsetPitch: 0,
    hintTimer: 0,
  };

  /* ---------------------------------------------------------- DOM / 状态 */

  function initEls() {
    el.root = $("#p360");
    el.stage = $("#p360-stage");
    el.name = $("#p360-name");
    el.meta = $("#p360-meta");
    el.gyro = $("#p360-gyro");
    el.full = $("#p360-full");
    el.close = $("#p360-close");
    el.prev = $("#p360-prev");
    el.next = $("#p360-next");
    el.zoomIn = $("#p360-zoom-in");
    el.zoomOut = $("#p360-zoom-out");
    el.reset = $("#p360-reset");
    el.hint = $("#p360-hint");
    el.status = $("#p360-status");
  }

  function setStatus(text, isErr) {
    if (!el.status) return;
    el.status.textContent = text || "";
    el.status.hidden = !text;
    el.status.classList.toggle("err", !!isErr);
  }

  function resetHint() {
    if (!el.hint) return;
    el.hint.classList.remove("hide");
    clearTimeout(S.hintTimer);
    S.hintTimer = setTimeout(hideHint, 4600);
  }

  function hideHint() {
    clearTimeout(S.hintTimer);
    if (el.hint) el.hint.classList.add("hide");
  }

  /* ---------------------------------------------------------- 渲染器 */

  function ensureRenderer() {
    if (S.renderer) return;
    const THREE = S.THREE;
    _zee = new THREE.Vector3(0, 0, 1);
    _q0 = new THREE.Quaternion();
    _q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
    _qA = new THREE.Quaternion();
    _qB = new THREE.Quaternion();
    _euler = new THREE.Euler();
    _dir = new THREE.Vector3();

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x05080e, 1);
    renderer.domElement.className = "p360-canvas";
    el.stage.appendChild(renderer.domElement);
    S.renderer = renderer;

    S.scene = new THREE.Scene();
    S.camera = new THREE.PerspectiveCamera(70, 1, 1, 300);
    S.camera.rotation.order = "YXZ";
    S.camera.position.set(0, 0, 0);

    bindCanvas(renderer.domElement);

    if (typeof ResizeObserver !== "undefined") {
      S.ro = new ResizeObserver(() => resize());
      S.ro.observe(el.stage);
    } else {
      window.addEventListener("resize", resize);
    }
  }

  function resize() {
    if (!S.renderer) return;
    const w = Math.max(1, el.stage.clientWidth || 1);
    const h = Math.max(1, el.stage.clientHeight || 1);
    S.stageW = w;
    S.stageH = h;
    S.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
    S.renderer.setSize(w, h, false);
    S.camera.aspect = w / h;
    S.camera.updateProjectionMatrix();
    S.dirtyDetail = true;
  }

  /* ---------------------------------------------------------- 瓦片几何 */

  function makeTileGeometry(lv, x, y, tileSize) {
    const THREE = S.THREE;
    const px0 = x * tileSize;
    const px1 = Math.min(lv.w, px0 + tileSize);
    const py0 = y * tileSize;
    const py1 = Math.min(lv.h, py0 + tileSize);
    let lon0 = (px0 / lv.w) * 360 - 180;
    let lon1 = (px1 / lv.w) * 360 - 180;
    let latT = 90 - (py0 / lv.h) * 180;
    let latB = 90 - (py1 / lv.h) * 180;
    // 向外扩一丁点，和相邻瓦片重叠，遮住接缝
    const eLon = 0.05;
    const eLat = 0.05;
    lon0 -= eLon;
    lon1 += eLon;
    latT = Math.min(90, latT + eLat);
    latB = Math.max(-90, latB - eLat);
    const spanLon = lon1 - lon0;
    const spanLat = latT - latB;
    const segX = Math.max(2, Math.ceil(spanLon / 6));
    const segY = Math.max(2, Math.ceil(spanLat / 6));
    const cols = segX + 1;
    const rows = segY + 1;
    const pos = new Float32Array(cols * rows * 3);
    const uv = new Float32Array(cols * rows * 2);
    const R = 100;
    let pi = 0;
    let ui = 0;
    for (let iy = 0; iy < rows; iy++) {
      const vv = iy / segY;
      const lat = (latT - spanLat * vv) * DEG;
      const cl = Math.cos(lat);
      const sl = Math.sin(lat);
      for (let ix = 0; ix < cols; ix++) {
        const uu = ix / segX;
        const lon = (lon0 + spanLon * uu) * DEG;
        pos[pi++] = Math.sin(lon) * cl * R;
        pos[pi++] = sl * R;
        pos[pi++] = -Math.cos(lon) * cl * R;
        uv[ui++] = uu;
        uv[ui++] = 1 - vv;
      }
    }
    const idx = [];
    for (let iy = 0; iy < segY; iy++) {
      for (let ix = 0; ix < segX; ix++) {
        const a = iy * cols + ix;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    return g;
  }

  function disposeGroup(group) {
    if (!group) return;
    group.userData.active = false;
    group.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (o.material.map) o.material.map.dispose();
        o.material.dispose();
      }
    });
    if (group.parent) group.parent.remove(group);
  }

  /* ---------------------------------------------------------- 层级 / 视野计算 */

  function pickLevel() {
    const pano = S.pano;
    if (!pano || !pano.levels || !pano.levels.length) return 0;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const need = (S.stageH * dpr) / (S.fov * DEG); // 屏幕每弧度需要多少纹理像素
    const levels = pano.levels;
    for (let l = 0; l < levels.length; l++) {
      if (levels[l].w / (Math.PI * 2) >= need * 0.92) return l;
    }
    return levels.length - 1;
  }

  function visibleTiles(level) {
    const pano = S.pano;
    const lv = pano.levels[level];
    const aspect = S.stageW / Math.max(1, S.stageH);
    const vfov = S.fov;
    const hfov = 2 * Math.atan(Math.tan((vfov * DEG) / 2) * aspect) * RAD;
    const latC = S.pitch;
    const latMax = Math.min(90, latC + vfov / 2 + 6);
    const latMin = Math.max(-90, latC - vfov / 2 - 6);
    const cosC = Math.max(0.22, Math.cos(Math.min(89, Math.abs(latC)) * DEG));
    const halfLon = (hfov / 2 + 5) / cosC;
    let lonMin;
    let lonMax;
    if (latMax >= 89.9 || latMin <= -89.9 || halfLon >= 180) {
      lonMin = -180;
      lonMax = 180;
    } else {
      lonMin = S.yaw - halfLon;
      lonMax = S.yaw + halfLon;
    }
    const rowOf = (lat) =>
      Math.min(lv.rows - 1, Math.max(0, Math.floor(((90 - lat) / 180) * lv.rows)));
    const y0 = rowOf(latMax);
    const y1 = rowOf(latMin);
    const out = [];
    if (lonMax - lonMin >= 359.9) {
      for (let y = y0; y <= y1; y++) {
        for (let x = 0; x < lv.cols; x++) out.push({ x, y });
      }
      return out;
    }
    const colOf = (lon) => Math.floor(((lon + 180) / 360) * lv.cols);
    const c0 = colOf(lonMin);
    const c1 = colOf(lonMax);
    const xs = [];
    const seen = new Set();
    for (let c = c0; c <= c1; c++) {
      const x = ((c % lv.cols) + lv.cols) % lv.cols;
      if (!seen.has(x)) {
        seen.add(x);
        xs.push(x);
      }
    }
    for (let y = y0; y <= y1; y++) {
      for (const x of xs) out.push({ x, y });
    }
    return out;
  }

  /* ---------------------------------------------------------- 瓦片加载 */

  function tileUrl(pano, level, x, y) {
    return (
      "/api/share/pano?id=" + encodeURIComponent(pano.id) +
      "&l=" + level + "&x=" + x + "&y=" + y
    );
  }

  function createCtx(pano) {
    return {
      pano,
      root: null,
      base: null,
      detail: null,
      detailLevel: -1,
      queue: [],
      loading: 0,
      closed: false,
      baseReady: false,
      baseTotal: 0,
      baseDone: 0,
      baseFailed: 0,
      error: "",
    };
  }

  function enqueue(ctx, level, x, y, group, seen, isBase) {
    const key = level + "/" + x + "/" + y;
    if (seen.has(key)) return;
    seen.add(key);
    ctx.queue.push({ level, x, y, group, key, isBase });
    pump(ctx);
  }

  function pump(ctx) {
    if (ctx.closed) return;
    while (ctx.loading < MAX_TILE_REQ && ctx.queue.length) {
      const job = ctx.queue.shift();
      if (!job.group.userData.active) continue;
      startTileLoad(ctx, job);
    }
  }

  function startTileLoad(ctx, job) {
    const THREE = S.THREE;
    const img = new Image();
    img.decoding = "async";
    ctx.loading++;
    const finish = () => {
      ctx.loading--;
      if (!ctx.closed) pump(ctx);
    };
    img.onload = () => {
      if (ctx.closed || !job.group.userData.active) {
        finish();
        return;
      }
      const lv = ctx.pano.levels[job.level];
      if (!lv) {
        finish();
        return;
      }
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      const geo = makeTileGeometry(lv, job.x, job.y, ctx.pano.tileSize);
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        side: THREE.DoubleSide,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: job.isBase ? 1 : 0,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = job.isBase ? 0 : 1;
      mesh.frustumCulled = false;
      mesh.userData.fadeIn = !job.isBase;
      job.group.add(mesh);
      if (job.isBase) {
        ctx.baseDone++;
        if (ctx.baseDone + ctx.baseFailed >= ctx.baseTotal) onBaseDone(ctx);
      }
      finish();
    };
    img.onerror = () => {
      if (!ctx.closed) {
        if (job.isBase) {
          ctx.baseFailed++;
          if (ctx.baseDone + ctx.baseFailed >= ctx.baseTotal) onBaseDone(ctx);
        } else if (ctx.detail && ctx.detail.seen) {
          // 细节瓦片失败：移出已请求集合，下次相机移动时重试
          ctx.detail.seen.delete(job.key);
        }
      }
      finish();
    };
    img.src = tileUrl(ctx.pano, job.level, job.x, job.y);
  }

  function onBaseDone(ctx) {
    if (ctx.closed || ctx !== S.ctx) return;
    if (ctx.baseDone === 0) {
      ctx.error = "全景瓦片加载失败，请刷新重试";
      setStatus(ctx.error, true);
      return;
    }
    ctx.baseReady = true;
    if (!ctx.error) setStatus("");
    updateDetail(ctx, true);
  }

  function loadBase(ctx) {
    const THREE = S.THREE;
    const pano = ctx.pano;
    const lv = pano.levels && pano.levels[0];
    if (!lv) {
      ctx.error = "全景缺少分辨率层级";
      setStatus(ctx.error, true);
      return;
    }
    ctx.root = new THREE.Group();
    S.scene.add(ctx.root);
    const g = new THREE.Group();
    g.userData.active = true;
    ctx.root.add(g);
    ctx.base = { group: g, seen: new Set() };
    ctx.baseTotal = lv.cols * lv.rows;
    for (let y = 0; y < lv.rows; y++) {
      for (let x = 0; x < lv.cols; x++) enqueue(ctx, 0, x, y, g, ctx.base.seen, true);
    }
  }

  function rebuildDetail(ctx, level) {
    const THREE = S.THREE;
    if (ctx.detail) {
      disposeGroup(ctx.detail.group);
      ctx.detail = null;
    }
    // 丢掉队列里还没开始的旧细节任务
    ctx.queue = ctx.queue.filter((j) => j.isBase);
    ctx.detailLevel = level;
    if (level <= 0 || !ctx.pano.levels[level]) return;
    const g = new THREE.Group();
    g.userData.active = true;
    ctx.root.add(g);
    ctx.detail = { group: g, seen: new Set() };
    const tiles = visibleTiles(level);
    for (const t of tiles) enqueue(ctx, level, t.x, t.y, g, ctx.detail.seen, false);
  }

  function updateDetail(ctx, force) {
    if (!ctx || ctx.closed || !ctx.baseReady) return;
    const level = pickLevel();
    if (level !== ctx.detailLevel) rebuildDetail(ctx, level);
    if (level <= 0) return;
    const now = performance.now();
    if (!force && now - S.detailAt < 120) return;
    S.detailAt = now;
    if (!ctx.detail) return;
    const tiles = visibleTiles(level);
    for (const t of tiles) enqueue(ctx, level, t.x, t.y, ctx.detail.group, ctx.detail.seen, false);
  }

  function destroyCtx() {
    const ctx = S.ctx;
    if (!ctx) return;
    ctx.closed = true;
    ctx.queue = [];
    if (ctx.root) disposeGroup(ctx.root);
    S.ctx = null;
    S.dirtyDetail = true;
  }

  /* ---------------------------------------------------------- 相机 */

  function applyCamera() {
    const cam = S.camera;
    if (!cam) return;
    if (S.gyroOn && S.gyroGot && S.gyroQuat && S.gyroBaseQ) {
      _euler.set(S.gyroOffsetPitch * DEG, S.gyroOffsetYaw * DEG, 0, "YXZ");
      _qB.setFromEuler(_euler);
      cam.quaternion.copy(S.gyroBaseQ).multiply(S.gyroQuat).multiply(_qB);
    } else {
      cam.rotation.set(S.pitch * DEG, -S.yaw * DEG, 0);
    }
    if (Math.abs(cam.fov - S.fov) > 1e-4) {
      cam.fov = S.fov;
      cam.updateProjectionMatrix();
    }
  }

  /* 陀螺仪接管时，把相机实际朝向同步回 yaw / pitch，瓦片选择才跟得上 */
  function syncYawPitchFromCamera() {
    if (!S.camera) return;
    _dir.set(0, 0, -1).applyQuaternion(S.camera.quaternion);
    S.yaw = Math.atan2(_dir.x, -_dir.z) * RAD;
    S.pitch = clamp(Math.asin(clamp(_dir.y, -1, 1)) * RAD, -MAX_PITCH, MAX_PITCH);
  }

  function defaultFovForAspect() {
    const aspect = S.stageW / Math.max(1, S.stageH);
    // 目标水平视角约 96°，再钳制到 55°~95° 的垂直视角
    const target = 96 * DEG;
    const vfov = 2 * Math.atan(Math.tan(target / 2) / Math.max(0.3, aspect)) * RAD;
    return clamp(vfov, 55, 95);
  }

  /* ---------------------------------------------------------- 交互 */

  function rotateBy(dx, dy) {
    const scale = S.fov / Math.max(1, S.stageH); // 像素 → 度
    const dYaw = -dx * scale;
    const dPitch = dy * scale;
    const now = performance.now();
    const dt = Math.max(0.004, (now - S.lastMoveT) / 1000);
    S.lastMoveT = now;
    // 速度做一点平滑，避免最后一帧抖动把画面甩飞
    S.velYaw = clamp(S.velYaw * 0.5 + (dYaw / dt) * 0.5, -360, 360);
    S.velPitch = clamp(S.velPitch * 0.5 + (dPitch / dt) * 0.5, -360, 360);
    if (S.gyroOn && S.gyroGot) {
      S.gyroOffsetYaw = clamp(S.gyroOffsetYaw + dYaw, -180, 180);
      S.gyroOffsetPitch = clamp(S.gyroOffsetPitch + dPitch, -MAX_PITCH, MAX_PITCH);
    } else {
      S.yaw += dYaw;
      S.pitch = clamp(S.pitch + dPitch, -MAX_PITCH, MAX_PITCH);
    }
    S.dirtyDetail = true;
  }

  function pointerDist() {
    const pts = Array.from(S.pointers.values());
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  function onPointerDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const canvas = S.renderer.domElement;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (err) {
      /* 忽略 */
    }
    S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (S.pointers.size === 1) {
      S.dragging = true;
      S.velYaw = 0;
      S.velPitch = 0;
      S.lastMoveT = performance.now();
      canvas.classList.add("grabbing");
      hideHint();
    } else if (S.pointers.size === 2) {
      S.pinchDist = pointerDist();
    }
    e.preventDefault();
  }

  function onPointerMove(e) {
    const p = S.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (S.pointers.size >= 2) {
      const d = pointerDist();
      if (S.pinchDist > 0 && d > 0) zoomBy(S.pinchDist / d);
      S.pinchDist = d;
      return;
    }
    if (!S.dragging) return;
    rotateBy(dx, dy);
  }

  function onPointerUp(e) {
    const had = S.pointers.delete(e.pointerId);
    if (!had) return;
    const canvas = S.renderer && S.renderer.domElement;
    if (S.pointers.size === 0) {
      S.dragging = false;
      S.pinchDist = 0;
      if (canvas) canvas.classList.remove("grabbing");
      if (performance.now() - S.lastMoveT > 90) {
        S.velYaw = 0;
        S.velPitch = 0;
      } else {
        S.velYaw = clamp(S.velYaw, -300, 300);
        S.velPitch = clamp(S.velPitch, -300, 300);
      }
    } else if (S.pointers.size === 1) {
      S.pinchDist = 0;
      S.lastMoveT = performance.now();
    }
  }

  function onWheel(e) {
    e.preventDefault();
    const k = e.deltaMode === 1 ? 33 : 1;
    zoomBy(Math.exp(e.deltaY * k * 0.0014));
  }

  function zoomBy(f) {
    const next = clamp(S.fov * f, MIN_FOV, MAX_FOV);
    if (Math.abs(next - S.fov) < 1e-4) return;
    S.fov = next;
    S.velYaw = 0;
    S.velPitch = 0;
    S.dirtyDetail = true;
  }

  function resetView() {
    S.velYaw = 0;
    S.velPitch = 0;
    S.gyroOffsetYaw = 0;
    S.gyroOffsetPitch = 0;
    S.yaw = 0;
    S.pitch = 0;
    S.fov = S.defaultFov;
    if (S.gyroOn && S.gyroGot && S.gyroQuat && S.THREE) {
      // 陀螺仪开着时复位：把当前设备方向当成正前方
      _qA.setFromEuler(new S.THREE.Euler(0, 0, 0, "YXZ"));
      S.gyroBaseQ = _qA.clone().multiply(S.gyroQuat.clone().invert());
    }
    S.dirtyDetail = true;
  }

  function bindCanvas(canvas) {
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  function onKey(e) {
    if (!S.open) return;
    const step = Math.max(2, S.fov * 0.08);
    const key = e.key;
    if (key === "Escape") {
      e.preventDefault();
      close();
    } else if (key === "ArrowLeft") {
      S.yaw -= step;
      S.dirtyDetail = true;
      e.preventDefault();
    } else if (key === "ArrowRight") {
      S.yaw += step;
      S.dirtyDetail = true;
      e.preventDefault();
    } else if (key === "ArrowUp") {
      S.pitch = clamp(S.pitch + step, -MAX_PITCH, MAX_PITCH);
      S.dirtyDetail = true;
      e.preventDefault();
    } else if (key === "ArrowDown") {
      S.pitch = clamp(S.pitch - step, -MAX_PITCH, MAX_PITCH);
      S.dirtyDetail = true;
      e.preventDefault();
    } else if (key === "+" || key === "=") {
      zoomBy(0.88);
      e.preventDefault();
    } else if (key === "-" || key === "_") {
      zoomBy(1.14);
      e.preventDefault();
    }
  }

  /* ---------------------------------------------------------- 陀螺仪 */

  function gyroSupported() {
    return (
      typeof window.DeviceOrientationEvent !== "undefined" &&
      (navigator.maxTouchPoints > 0 ||
        (window.matchMedia && window.matchMedia("(pointer: coarse)").matches))
    );
  }

  function updateGyroBtn() {
    if (!el.gyro) return;
    el.gyro.classList.toggle("active", !!S.gyroOn);
    el.gyro.setAttribute("aria-pressed", S.gyroOn ? "true" : "false");
    const label = el.gyro.querySelector("span");
    if (label) label.textContent = S.gyroOn ? "陀螺仪开" : "陀螺仪";
  }

  function onDeviceOrientation(e) {
    if (!S.gyroOn || !S.THREE || !S.gyroQuat) return;
    if (e.alpha == null && e.beta == null && e.gamma == null) return;
    const alpha = (e.alpha || 0) * DEG;
    const beta = (e.beta || 0) * DEG;
    const gamma = (e.gamma || 0) * DEG;
    const orient =
      ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * DEG;
    _euler.set(beta, alpha, -gamma, "YXZ");
    S.gyroQuat.setFromEuler(_euler);
    S.gyroQuat.multiply(_q1);
    S.gyroQuat.multiply(_q0.setFromAxisAngle(_zee, -orient));
    if (!S.gyroGot) {
      S.gyroGot = true;
      // 用当前画面朝向做基准，开启瞬间不跳
      _qA.setFromEuler(new S.THREE.Euler(S.pitch * DEG, -S.yaw * DEG, 0, "YXZ"));
      S.gyroBaseQ = _qA.clone().multiply(S.gyroQuat.clone().invert());
    }
    S.dirtyDetail = true;
  }

  async function toggleGyro() {
    if (!S.THREE) return;
    if (S.gyroOn) {
      stopGyro();
      return;
    }
    try {
      if (
        typeof window.DeviceOrientationEvent !== "undefined" &&
        typeof window.DeviceOrientationEvent.requestPermission === "function"
      ) {
        const r = await window.DeviceOrientationEvent.requestPermission();
        if (r !== "granted") {
          setStatus("未获得陀螺仪权限：请在浏览器里允许「动作与方向」访问", true);
          setTimeout(() => {
            if (!S.ctx || S.ctx.baseReady) setStatus("");
          }, 2400);
          return;
        }
      }
    } catch (e) {
      setStatus("陀螺仪授权失败：" + (e && e.message ? e.message : e), true);
      return;
    }
    S.gyroOn = true;
    S.gyroGot = false;
    S.gyroBaseQ = null;
    S.gyroOffsetYaw = 0;
    S.gyroOffsetPitch = 0;
    S.velYaw = 0;
    S.velPitch = 0;
    window.addEventListener("deviceorientation", onDeviceOrientation, true);
    updateGyroBtn();
    hideHint();
  }

  function stopGyro() {
    if (!S.gyroOn) return;
    // 退出陀螺仪时把当前朝向同步回 yaw / pitch，画面不跳
    if (S.gyroGot && S.camera) syncYawPitchFromCamera();
    S.gyroOn = false;
    S.gyroGot = false;
    S.gyroBaseQ = null;
    window.removeEventListener("deviceorientation", onDeviceOrientation, true);
    updateGyroBtn();
    S.dirtyDetail = true;
  }

  /* ---------------------------------------------------------- 全屏 */

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (el.root.requestFullscreen) {
      el.root.requestFullscreen().catch(() => {});
    }
  }

  function onFullscreenChange() {
    const on = document.fullscreenElement === el.root;
    if (el.full) el.full.textContent = on ? "退出全屏" : "全屏";
    setTimeout(resize, 60);
  }

  /* ---------------------------------------------------------- 打开 / 切换 / 关闭 */

  function showPano(index) {
    const list = S.list;
    if (!list.length) return;
    const i = ((index % list.length) + list.length) % list.length;
    S.index = i;
    const pano = list[i];
    S.pano = pano;

    destroyCtx();
    S.yaw = 0;
    S.pitch = 0;
    S.velYaw = 0;
    S.velPitch = 0;
    S.gyroOffsetYaw = 0;
    S.gyroOffsetPitch = 0;
    S.gyroBaseQ = null;
    S.gyroGot = false;
    resize();
    S.defaultFov = defaultFovForAspect();
    S.fov = S.defaultFov;

    if (el.name) el.name.textContent = pano.caption || pano.name || "全景";
    const bits = [];
    if (pano.width && pano.height) {
      bits.push(pano.width + "×" + pano.height);
      bits.push(fmtPixels(pano.width * pano.height));
    }
    if (pano.levels && pano.levels.length) bits.push(pano.levels.length + " 层瓦片");
    if (pano.uploader) bits.push("上传者 " + pano.uploader);
    if (el.meta) el.meta.textContent = bits.join(" · ");
    if (el.prev) el.prev.hidden = list.length < 2;
    if (el.next) el.next.hidden = list.length < 2;
    el.root.setAttribute(
      "aria-label",
      (pano.caption || pano.name || "全景") + " · 360° 全景查看器"
    );

    const ctx = createCtx(pano);
    S.ctx = ctx;
    setStatus("正在加载全景…");
    loadBase(ctx);
    resetHint();
  }

  async function open(list, index) {
    if (!list || !list.length) return;
    init();
    S.list = list.slice();
    S.open = true;
    clearTimeout(S.hintTimer);
    el.root.hidden = false;
    document.body.style.overflow = "hidden";
    requestAnimationFrame(() => {
      if (S.open) el.root.classList.add("open");
    });
    if (el.gyro) el.gyro.hidden = !gyroSupported();
    updateGyroBtn();
    setStatus("正在加载查看器…");
    try {
      S.THREE = await loadThree();
      if (!S.open) return; // 等脚本期间用户已经关掉了
      ensureRenderer();
      if (!S.gyroQuat) S.gyroQuat = new S.THREE.Quaternion();
      resize();
      showPano(index || 0);
      S.last = performance.now();
      cancelAnimationFrame(S.raf);
      S.raf = requestAnimationFrame(frame);
    } catch (e) {
      setStatus("加载失败：" + (e && e.message ? e.message : e), true);
    }
  }

  function close() {
    if (!S.open) return;
    S.open = false;
    cancelAnimationFrame(S.raf);
    S.raf = 0;
    stopGyro();
    destroyCtx();
    el.root.classList.remove("open");
    document.body.style.overflow = "";
    setStatus("");
    hideHint();
    setTimeout(() => {
      if (!S.open) el.root.hidden = true;
    }, 220);
  }

  /* ---------------------------------------------------------- 渲染循环 */

  function frame(now) {
    if (!S.open) return;
    S.raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, Math.max(0.001, (now - S.last) / 1000));
    S.last = now;

    // 拖拽松手后的惯性
    if (!S.dragging && !(S.gyroOn && S.gyroGot)) {
      if (Math.abs(S.velYaw) > 0.01 || Math.abs(S.velPitch) > 0.01) {
        S.yaw += S.velYaw * dt;
        S.pitch = clamp(S.pitch + S.velPitch * dt, -MAX_PITCH, MAX_PITCH);
        const damp = Math.exp(-3.2 * dt);
        S.velYaw *= damp;
        S.velPitch *= damp;
        S.dirtyDetail = true;
      } else {
        S.velYaw = 0;
        S.velPitch = 0;
      }
    }

    applyCamera();
    if (S.gyroOn && S.gyroGot) syncYawPitchFromCamera();

    const ctx = S.ctx;
    if (ctx && !ctx.closed && ctx.baseReady) updateDetail(ctx, false);

    // 细节瓦片淡入
    if (ctx && ctx.detail) {
      const step = dt * 5.5;
      const children = ctx.detail.group.children;
      for (let i = 0; i < children.length; i++) {
        const m = children[i];
        if (m.userData.fadeIn && m.material.opacity < 1) {
          m.material.opacity = Math.min(1, m.material.opacity + step);
          if (m.material.opacity >= 1) m.userData.fadeIn = false;
        }
      }
    }

    if (S.renderer && S.scene && S.camera) S.renderer.render(S.scene, S.camera);
  }

  /* ---------------------------------------------------------- 初始化 */

  function init() {
    if (S.inited) return;
    initEls();
    if (!el.root) return;
    S.inited = true;
    el.close.addEventListener("click", close);
    el.prev.addEventListener("click", () => showPano(S.index - 1));
    el.next.addEventListener("click", () => showPano(S.index + 1));
    el.zoomIn.addEventListener("click", () => zoomBy(0.82));
    el.zoomOut.addEventListener("click", () => zoomBy(1.22));
    el.reset.addEventListener("click", resetView);
    el.full.addEventListener("click", toggleFullscreen);
    el.gyro.addEventListener("click", () => {
      toggleGyro().catch(() => {});
    });
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("keydown", onKey);
    if (!el.root.requestFullscreen) el.full.hidden = true;
  }

  window.C103Pano360 = {
    open(list, index) {
      open(list, index).catch(() => {});
    },
    close,
  };
})();
