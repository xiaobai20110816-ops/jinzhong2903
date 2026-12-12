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
    list: [],
    filter: "",
    q: "",
    sort: "new",
    idx: -1,
  };

  const el = {
    title: $("#share-title"),
    sub: $("#share-sub"),
    topCount: $("#top-count"),
    closed: $("#closed"),
    closedSub: $("#closed-sub"),
    gallery: $("#gallery"),
    loading: $("#loading"),
    albums: $("#albums"),
    search: $("#search"),
    sort: $("#sort"),
    grid: $("#grid"),
    empty: $("#empty"),
    lb: $("#lightbox"),
    lbImg: $("#lb-img"),
    lbName: $("#lb-name"),
    lbMeta: $("#lb-meta"),
    lbDl: $("#lb-dl"),
    lbPrev: $("#lb-prev"),
    lbNext: $("#lb-next"),
    lbClose: $("#lb-close"),
    copy: $("#copy-link"),
  };

  /* ---------------------------------------------------------- 工具 */

  function fmtBytes(n) {
    n = Number(n || 0);
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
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
      renderHeader(j);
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
    const bytes = Number((j.stats && j.stats.bytes) || 0);
    const end = fmtDate(state.settings.expires_at);
    const left = daysLeft(state.settings.expires_at);
    const bits = [n + " 张照片", fmtBytes(bytes)];
    if (end) bits.push("开放至 " + end + (left != null ? "（剩 " + left + " 天）" : ""));
    else bits.push("长期开放");
    el.sub.textContent = bits.join(" · ");
    el.topCount.textContent = n + " 张";
  }

  function renderClosed(j) {
    el.closed.hidden = false;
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

  /* ---------------------------------------------------------- 筛选 / 渲染 */

  function apply() {
    const q = state.q.trim().toLowerCase();
    let list = state.photos.slice();

    if (state.filter) list = list.filter((p) => String(p.album || "") === state.filter);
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
      const card = document.createElement("button");
      card.type = "button";
      card.className = "ph-card";
      card.style.setProperty(
        "--ar",
        p.width > 0 && p.height > 0 ? p.width + " / " + p.height : "4 / 3"
      );

      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.src = p.thumb;
      img.alt = p.caption || p.name || "照片";
      img.addEventListener("error", () => {
        img.style.opacity = "0.25";
      });

      const cap = document.createElement("span");
      cap.className = "ph-cap";
      cap.textContent = p.caption || p.name || "";

      card.append(img, cap);
      card.addEventListener("click", () => openAt(i));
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

    el.lbImg.src = p.preview;
    el.lbImg.alt = p.caption || p.name || "照片";
    el.lbName.textContent = p.caption || p.name || "未命名";
    const bits = [];
    if (p.album) bits.push(p.album);
    bits.push(fmtBytes(p.size));
    if (p.width && p.height) bits.push(p.width + "×" + p.height);
    el.lbMeta.textContent = bits.join(" · ");
    el.lbDl.href = p.original;
    el.lbDl.setAttribute("download", p.name || "photo");

    const prev = state.list[i - 1];
    const next = state.list[i + 1];
    if (prev) new Image().src = prev.preview;
    if (next) new Image().src = next.preview;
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
