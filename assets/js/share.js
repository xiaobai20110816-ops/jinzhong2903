/* ============================================================
   照片分享 · 公开页
   只读：拉取列表 → 相册筛选/搜索/排序 → 瀑布流 → 灯箱
   ============================================================ */
(() => {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const state = {
    settings: null,
    photos: [],
    albums: [],
    panos: [],
    list: [],
    filter: "",
    format: "",
    q: "",
    sort: "new",
    quality: "preview",
    idx: -1,
    pano: null,
    panoPhoto: null,
  };

  const el = {
    title: $("#share-title"),
    sub: $("#share-sub"),
    topCount: $("#top-count"),
    closed: $("#closed"),
    closedSub: $("#closed-sub"),
    panos: $("#panos"),
    panosRow: $("#panos-row"),
    panosCount: $("#panos-count"),
    gallery: $("#gallery"),
    loading: $("#loading"),
    formats: $("#formats"),
    albums: $("#albums"),
    search: $("#search"),
    sort: $("#sort"),
    grid: $("#grid"),
    empty: $("#empty"),
    lb: $("#lightbox"),
    lbImg: $("#lb-img"),
    lbRaw: $("#lb-raw"),
    lbName: $("#lb-name"),
    lbMeta: $("#lb-meta"),
    lbExif: $("#lb-exif"),
    lbDl: $("#lb-dl"),
    lbPrev: $("#lb-prev"),
    lbNext: $("#lb-next"),
    lbClose: $("#lb-close"),
    lbQ: $("#lb-q"),
    copy: $("#copy-link"),

    pano: $("#pano"),
    panoStage: $("#pano-stage"),
    panoName: $("#pano-name"),
    panoMeta: $("#pano-meta"),
    panoDl: $("#pano-dl"),
    panoStatus: $("#pano-status"),
    panoClose: $("#pano-close"),
    panoZoomIn: $("#pano-zoom-in"),
    panoZoomOut: $("#pano-zoom-out"),
    panoReset: $("#pano-reset"),
    panoFull: $("#pano-full"),
  };

  /* ---------------------------------------------------------- 工具 */

  function fmtBytes(n) {
    n = Number(n || 0);
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }

  function fmtPixels(n) {
    n = Number(n || 0);
    if (!n) return "";
    if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, "") + " 亿像素";
    if (n >= 1e4) return (n / 1e4).toFixed(0) + " 万像素";
    return n + " 像素";
  }

  function fmtDate(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  }

  function daysLeft(ms) {
    if (!ms) return null;
    return Math.max(0, Math.ceil((Number(ms) - Date.now()) / 86400000));
  }

  function errorText(e) {
    return e && e.message ? e.message : String(e);
  }

  function exifSummary(ex) {
    if (!ex) return "";
    return [
      ex.camera,
      ex.lens,
      ex.focal,
      ex.aperture,
      ex.shutter,
      ex.iso ? "ISO " + ex.iso : "",
      ex.shot_at,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /* ---------------------------------------------------------- 加载 */

  async function load() {
    try {
      const res = await fetch("/api/share", { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j || !j.ok) {
        throw new Error((j && j.error) || "HTTP " + res.status);
      }
      state.settings = j.settings || {};
      el.title.textContent = state.settings.title || "照片分享";

      if (j.closed) {
        renderClosed(j);
        return;
      }

      state.photos = j.photos || [];
      state.albums = j.albums || [];
      state.panos = j.panos || [];
      renderHeader(j);
      renderPanos();
      renderFormats();
      renderAlbums();
      apply();
      el.loading.hidden = true;
      el.gallery.hidden = false;
    } catch (e) {
      el.loading.hidden = true;
      el.sub.textContent = "读取失败：" + errorText(e);
    }
  }

  function renderHeader(j) {
    const n = Number((j.stats && j.stats.count) || 0);
    let bytes = Number((j.stats && j.stats.bytes) || 0);
    for (const p of state.panos) bytes += Number(p.size || 0);
    const end = fmtDate(state.settings.expires_at);
    const left = daysLeft(state.settings.expires_at);
    const bits = [n + " 张照片"];
    if (state.panos.length) bits.push(state.panos.length + " 张全景");
    bits.push(fmtBytes(bytes));
    if (end) bits.push("开放至 " + end + (left != null ? "（剩 " + left + " 天）" : ""));
    else bits.push("长期开放");
    el.sub.textContent = bits.join(" · ");
    el.topCount.textContent = state.panos.length
      ? n + " 张 · " + state.panos.length + " 全景"
      : n + " 张";
  }

  /* 顶部全景板块：封面卡片 → 全屏 360° 查看 */
  function renderPanos() {
    const panos = state.panos || [];
    if (!panos.length) {
      el.panos.hidden = true;
      el.panosRow.replaceChildren();
      return;
    }
    el.panos.hidden = false;
    el.panosCount.textContent = panos.length + " 张 · 拖动环视";
    const frag = document.createDocumentFragment();
    panos.forEach((p, i) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "pcard";
      card.setAttribute("aria-label", (p.caption || p.name || "全景") + "，打开 360° 全景查看器");

      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.src = p.cover;
      img.alt = p.caption || p.name || "全景封面";
      img.addEventListener("error", () => card.classList.add("no-cover"));

      const badge = document.createElement("span");
      badge.className = "pcard-badge";
      badge.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="8.5" ry="3.4"/></svg>360°';

      const play = document.createElement("span");
      play.className = "pcard-play";
      play.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.2v13.6L19 12z"/></svg>';

      const text = document.createElement("span");
      text.className = "pcard-text";
      const nm = document.createElement("b");
      nm.textContent = p.caption || p.name || "全景";
      const meta = document.createElement("span");
      const bits = [];
      if (p.width && p.height) {
        bits.push(p.width + "×" + p.height);
        bits.push(fmtPixels(p.width * p.height));
      }
      if (p.uploader) bits.push("上传者 " + p.uploader);
      meta.textContent = bits.join(" · ");
      text.append(nm, meta);

      card.append(img, badge, play, text);
      card.addEventListener("click", () => openPano360(i));
      frag.append(card);
    });
    el.panosRow.replaceChildren(frag);
  }

  function openPano360(i) {
    if (window.C103Pano360) window.C103Pano360.open(state.panos, i);
  }

  function renderClosed(j) {
    el.closed.hidden = false;
    el.panos.hidden = true;
    el.gallery.hidden = true;
    el.loading.hidden = true;
    el.topCount.textContent = "已结束";
    const end = fmtDate((j.settings && j.settings.expires_at) || state.settings.expires_at);
    el.sub.textContent = end ? "开放至 " + end : "本次分享已关闭";
    el.closedSub.textContent = end
      ? "开放时间已于 " + end + " 结束，照片不再对外展示。"
      : "服主已关闭本次分享，照片不再对外展示。";
  }

  function renderAlbums() {
    const frag = document.createDocumentFragment();
    const all = document.createElement("button");
    all.type = "button";
    all.className = "chip active";
    all.textContent = "全部";
    all.addEventListener("click", () => setFilter("", all));
    frag.append(all);

    for (const album of state.albums) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = album;
      b.addEventListener("click", () => setFilter(album, b));
      frag.append(b);
    }
    el.albums.replaceChildren(frag);
  }

  function setFilter(album, btn) {
    state.filter = album;
    el.albums.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === btn));
    apply();
    closeLb();
  }

  /* JPG / ARW 分类 */
  function renderFormats() {
    const total = state.photos.length;
    const arw = state.photos.filter((p) => p.format === "arw").length;
    const tiff = state.photos.filter((p) => p.format === "tiff").length;
    const jpg = total - arw - tiff;
    const items = [
      { key: "", label: "全部 " + total },
      { key: "jpg", label: "JPG " + jpg },
      { key: "arw", label: "ARW " + arw },
    ];
    if (tiff) items.push({ key: "tiff", label: "超高清 " + tiff });
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip" + (state.format === it.key ? " active" : "");
      b.textContent = it.label;
      b.dataset.format = it.key;
      b.addEventListener("click", () => {
        state.format = it.key;
        el.formats.querySelectorAll(".chip").forEach((c) => {
          c.classList.toggle("active", c === b);
        });
        apply();
        closeLb();
      });
      frag.append(b);
    }
    el.formats.replaceChildren(frag);
  }

  /* ---------------------------------------------------------- 筛选 / 渲染 */

  function apply() {
    const q = state.q.trim().toLowerCase();
    let list = state.photos.slice();

    if (state.filter) list = list.filter((p) => String(p.album || "") === state.filter);
    if (state.format) {
      list = list.filter((p) => {
        const key = p.format === "tiff" ? "tiff" : p.format === "arw" ? "arw" : "jpg";
        return key === state.format;
      });
    }
    if (q) {
      list = list.filter((p) => {
        const hay = [p.name, p.caption, p.album].map((x) => String(x || "").toLowerCase()).join(" ");
        return hay.includes(q);
      });
    }

    if (state.sort === "old") list.sort((a, b) => a.created_at - b.created_at);
    else if (state.sort === "name") list.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"));
    else list.sort((a, b) => b.created_at - a.created_at);

    state.list = list;
    renderGrid();
  }

  function renderGrid() {
    const frag = document.createDocumentFragment();
    state.list.forEach((p, i) => {
      const card = document.createElement("div");
      card.className = "ph-card";
      card.setAttribute("role", "button");
      card.tabIndex = 0;
      card.setAttribute(
        "aria-label",
        (p.caption || p.name || "照片") + (p.format === "tiff" ? "，打开超高清查看器" : "，查看大图")
      );
      card.style.setProperty(
        "--ar",
        p.width > 0 && p.height > 0 ? p.width + " / " + p.height : "4 / 3"
      );

      const isRaw = p.format === "arw";
      const isTiff = p.format === "tiff";

      const cap = document.createElement("span");
      cap.className = "ph-cap";
      cap.textContent = p.caption || p.name || "";

      // 卡片上的快捷下载：直接拿原图，不打开大图
      const dl = document.createElement("a");
      dl.className = "ph-dl";
      dl.href = p.download;
      dl.download = p.name || "photo";
      dl.title = isTiff ? "下载原图（TIFF）" : isRaw ? "下载 ARW 原图" : "下载原图";
      dl.setAttribute("aria-label", dl.title + " " + (p.caption || p.name || ""));
      dl.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11m0 0l-4-4m4 4l4-4"/><path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2"/></svg>';
      dl.addEventListener("click", (e) => e.stopPropagation());

      if (isTiff || isRaw) {
        // ARW / TIFF 浏览器都解不了，用占位卡
        const art = document.createElement("div");
        art.className = "raw-art" + (isTiff ? " pano-art" : "");
        const tag = document.createElement("span");
        tag.className = "raw-tag";
        tag.textContent = isTiff ? "超高清" : "ARW";
        const sz = document.createElement("span");
        sz.className = "raw-size";
        sz.textContent = isTiff
          ? fmtPixels(Number(p.width) * Number(p.height)) +
            (p.width && p.height ? " · " + p.width + "×" + p.height : "")
          : fmtBytes(p.size);
        art.append(tag, sz);
        card.append(art, cap, dl);
      } else {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.decoding = "async";
        img.src = p.thumb;
        img.alt = p.caption || p.name || "照片";
        img.addEventListener("error", () => {
          img.style.opacity = "0.25";
        });
        card.append(img, cap, dl);
      }

      const open = () => (isTiff ? openPano(p) : openAt(i));
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
      frag.append(card);
    });

    el.grid.replaceChildren(frag);
    el.empty.hidden = state.list.length > 0;
  }

  /* ---------------------------------------------------------- 灯箱 */

  let closeTimer = 0;

  function openAt(i) {
    const p = state.list[i];
    if (!p) return;
    state.idx = i;
    clearTimeout(closeTimer);

    el.lb.hidden = false;
    requestAnimationFrame(() => el.lb.classList.add("open"));
    document.body.style.overflow = "hidden";

    el.lbImg.alt = p.caption || p.name || "照片";
    el.lbName.textContent = p.caption || p.name || "未命名";
    const isRaw = p.format === "arw";
    const bits = [];
    if (p.album) bits.push(p.album);
    bits.push(isRaw ? "ARW" : "JPG");
    bits.push(fmtBytes(p.size));
    if (p.width && p.height) bits.push(p.width + "×" + p.height);
    if (p.uploader) bits.push("上传者 " + p.uploader);
    el.lbMeta.textContent = bits.join(" · ");
    const exifText = exifSummary(p.exif);
    el.lbExif.textContent = exifText;
    el.lbExif.hidden = !exifText;
    el.lbDl.href = p.download;
    el.lbDl.setAttribute("download", p.name || "photo");
    el.lbDl.textContent = (isRaw ? "下载 ARW 原图 · " : "下载原图 · ") + fmtBytes(p.size);

    // ARW 没有可预览的图，灯箱里只放占位 + 下载
    el.lbImg.hidden = isRaw;
    el.lbRaw.hidden = !isRaw;
    if (el.lbQ) el.lbQ.hidden = isRaw;
    if (isRaw) {
      el.lbImg.classList.remove("is-loading");
      el.lbImg.removeAttribute("src");
    } else {
      applyQuality();
    }

    const prev = state.list[i - 1];
    const next = state.list[i + 1];
    if (prev && prev.format !== "arw") new Image().src = prev.preview;
    if (next && next.format !== "arw") new Image().src = next.preview;
  }

  /* 预览图（1600px，快）/ 原图（几十 MB，看细节）二选一 */
  function applyQuality() {
    const p = state.list[state.idx];
    if (!p || p.format === "arw") return;
    const orig = state.quality === "orig";
    el.lbImg.classList.toggle("is-loading", orig);
    el.lbImg.src = orig ? p.original : p.preview;
    if (el.lbQ) {
      el.lbQ.querySelectorAll("button[data-q]").forEach((b) => {
        b.classList.toggle("active", b.dataset.q === state.quality);
      });
    }
  }

  function step(d) {
    if (state.idx < 0 || !state.list.length) return;
    const n = state.list.length;
    openAt((state.idx + d + n) % n);
  }

  function closeLb() {
    if (el.lb.hidden) return;
    el.lb.classList.remove("open");
    document.body.style.overflow = "";
    closeTimer = setTimeout(() => {
      el.lb.hidden = true;
      el.lbImg.removeAttribute("src");
      state.idx = -1;
    }, 220);
  }

  /* ---------------------------------------------------------- 超高清查看器 */

  let osdPromise = null;

  function loadOSD() {
    if (window.OpenSeadragon) return Promise.resolve();
    if (osdPromise) return osdPromise;
    osdPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "assets/js/vendor/openseadragon.min.js";
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("查看器脚本加载失败，请刷新重试"));
      document.head.append(s);
    });
    return osdPromise;
  }

  function setPanoStatus(text) {
    el.panoStatus.textContent = text || "";
    el.panoStatus.hidden = !text;
  }

  function buildTileSource(p) {
    const meta = p.tiff;
    const levels = meta.levels;
    const n = levels.length;
    const fullW = meta.width;
    const fullH = meta.height;
    const tile = meta.tileWidth;
    const base = "/api/share/tile?id=" + encodeURIComponent(p.id);

    const src = new OpenSeadragon.TileSource({
      width: fullW,
      height: fullH,
      tileSize: tile,
      tileOverlap: 0,
      minLevel: 0,
      maxLevel: n - 1,
    });
    // 列表按“原图 → 最小层”存；OpenSeadragon 的 level 0 是最小层，这里反过来映射
    src.getNumLevels = () => n;
    src.getLevelScale = (l) => levels[n - 1 - l].w / fullW;
    src.getLevelDimensions = (l) =>
      new OpenSeadragon.Point(levels[n - 1 - l].w, levels[n - 1 - l].h);
    src.getNumTiles = (l) => {
      const lv = levels[n - 1 - l];
      return new OpenSeadragon.Point(Math.ceil(lv.w / tile), Math.ceil(lv.h / tile));
    };
    src.getTileUrl = (l, x, y) => base + "&l=" + (n - 1 - l) + "&x=" + x + "&y=" + y;
    return src;
  }

  async function openPano(p) {
    state.panoPhoto = p;
    el.pano.hidden = false;
    document.body.style.overflow = "hidden";
    el.panoName.textContent = p.caption || p.name || "超高清照片";

    const metaBits = [];
    const px = Number(p.width) * Number(p.height);
    if (px) metaBits.push(fmtPixels(px));
    if (p.width && p.height) metaBits.push(p.width + "×" + p.height);
    if (p.uploader) metaBits.push("上传者 " + p.uploader);
    el.panoMeta.textContent = metaBits.join(" · ");

    el.panoDl.href = p.download;
    el.panoDl.setAttribute("download", p.name || "photo.tif");
    el.panoDl.textContent = "下载原图" + (p.size ? " · " + fmtBytes(p.size) : "");
    setPanoStatus("正在加载查看器…");

    try {
      await loadOSD();
      if (!p.tiff) {
        throw new Error("这张 TIFF 缺少金字塔索引，请在管理页重新上传后重试");
      }
      if (state.pano) {
        state.pano.destroy();
        state.pano = null;
      }
      el.panoStage.replaceChildren();
      setPanoStatus("正在加载金字塔…");
      state.pano = OpenSeadragon({
        id: "pano-stage",
        prefixUrl: "",
        showNavigationControl: false,
        showNavigator: false,
        visibilityRatio: 0.8,
        constrainDuringPan: true,
        minZoomImageRatio: 0.4,
        maxZoomPixelRatio: 1.2,
        animationTime: 0.6,
        immediateRender: true,
        crossOriginPolicy: false,
        tileSources: buildTileSource(p),
      });
      state.pano.addHandler("open", () => setPanoStatus(""));
      state.pano.addHandler("tile-load-failed", (ev) => {
        setPanoStatus("有瓦片加载失败：" + (ev && ev.message ? ev.message : "请刷新重试"));
      });
    } catch (e) {
      setPanoStatus("加载失败：" + (e && e.message ? e.message : e));
    }
  }

  function closePano() {
    if (state.pano) {
      state.pano.destroy();
      state.pano = null;
    }
    state.panoPhoto = null;
    el.pano.hidden = true;
    el.panoStage.replaceChildren();
    setPanoStatus("");
    document.body.style.overflow = "";
  }

  /* ---------------------------------------------------------- 交互 */

  let searchTimer = 0;
  el.search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = el.search.value;
      apply();
      closeLb();
    }, 120);
  });

  el.sort.addEventListener("change", () => {
    state.sort = el.sort.value;
    apply();
    closeLb();
  });

  el.lbPrev.addEventListener("click", () => step(-1));
  el.lbNext.addEventListener("click", () => step(1));
  el.lbClose.addEventListener("click", closeLb);

  if (el.lbQ) {
    el.lbQ.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-q]");
      if (!b) return;
      state.quality = b.dataset.q;
      applyQuality();
    });
  }
  el.lbImg.addEventListener("load", () => el.lbImg.classList.remove("is-loading"));
  el.lbImg.addEventListener("error", () => {
    el.lbImg.classList.remove("is-loading");
    // 原图太大或取不到时自动退回预览，不让灯箱空白
    if (state.quality === "orig") {
      state.quality = "preview";
      applyQuality();
    }
  });
  el.lb.addEventListener("click", (e) => {
    if (e.target === el.lb) closeLb();
  });

  document.addEventListener("keydown", (e) => {
    if (el.lb.hidden) return;
    if (e.key === "Escape") closeLb();
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
  });

  // 手机上左右滑
  let touchX = 0;
  el.lb.addEventListener(
    "touchstart",
    (e) => {
      touchX = e.touches && e.touches[0] ? e.touches[0].clientX : 0;
    },
    { passive: true }
  );
  el.lb.addEventListener(
    "touchend",
    (e) => {
      if (!touchX) return;
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - touchX;
      if (Math.abs(dx) > 50) step(dx > 0 ? -1 : 1);
      touchX = 0;
    },
    { passive: true }
  );

  el.panoClose.addEventListener("click", closePano);
  el.panoZoomIn.addEventListener("click", () => {
    if (state.pano) state.pano.viewport.zoomBy(1.4);
  });
  el.panoZoomOut.addEventListener("click", () => {
    if (state.pano) state.pano.viewport.zoomBy(0.7);
  });
  el.panoReset.addEventListener("click", () => {
    if (state.pano) state.pano.viewport.goHome();
  });
  el.panoFull.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.pano.requestFullscreen) el.pano.requestFullscreen();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !el.pano.hidden) closePano();
  });

  el.copy.addEventListener("click", async () => {
    const old = el.copy.textContent;
    try {
      await navigator.clipboard.writeText(location.origin + "/share");
      el.copy.textContent = "已复制";
    } catch (e) {
      el.copy.textContent = "复制失败";
    }
    setTimeout(() => {
      el.copy.textContent = old;
    }, 1200);
  });

  load();
})();
