/* ============================================================
   照片分享 · 管理页
   批量上传：浏览器生成缩略图/预览图 + SHA-256 去重
   - 优先直传 B2（presigned PUT）
   - B2 未配 CORS 时自动退回同源中转（较慢）
   ============================================================ */
(() => {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const MAX_SIZE = 70 * 1024 * 1024;
  const MAX_RAW_SIZE = 100 * 1024 * 1024;
  const GB = 1024 * 1024 * 1024;
  const OK_TYPES = ["image/jpeg", "image/png", "image/webp"];

  // exif.js 没加载成功时静默跳过，不影响上传
  const exifOf = (file) =>
    window.C103Exif && window.C103Exif.read
      ? window.C103Exif.read(file)
      : Promise.resolve(null);

  const state = {
    settings: null,
    stats: null,
    quota: null,
    bucket: null,
    photos: [],
    panos: [],
    queue: [],
    selected: new Set(),
    running: false,
    directBlocked: false,
    b2Ready: false,
    seq: 0,
    tiffFile: null,
    tiffBusy: false,
    panoFile: null,
    panoBusy: false,
  };

  const el = {
    boot: $("#boot"),
    login: $("#login"),
    loginForm: $("#login-form"),
    loginPw: $("#login-pw"),
    loginMsg: $("#login-msg"),
    dash: $("#dash"),

    modeHint: $("#mode-hint"),
    refresh: $("#refresh"),
    bar: $("#bar"),
    used: $("#st-used"),
    left: $("#st-left"),
    count: $("#st-count"),
    expire: $("#st-expire"),
    statsHint: $("#stats-hint"),

    setTitle: $("#set-title"),
    setExpire: $("#set-expire"),
    setQuota: $("#set-quota"),
    setActive: $("#set-active"),
    extend: $("#extend"),
    saveSettings: $("#save-settings"),
    copyShare: $("#copy-share"),

    album: $("#up-album"),
    uploader: $("#up-uploader"),
    drop: $("#drop"),
    file: $("#file"),
    start: $("#start"),
    clearDone: $("#clear-done"),
    overall: $("#overall"),
    queue: $("#queue"),
    corsNote: $("#cors-note"),

    tiffDrop: $("#tiff-drop"),
    tiffFile: $("#tiff-file"),
    tiffStart: $("#tiff-start"),
    tiffName: $("#tiff-name"),
    tiffBar: $("#tiff-bar"),
    tiffStatus: $("#tiff-status"),
    tiffNote: $("#tiff-note"),

    panoDrop: $("#pano-drop"),
    panoFile: $("#pano-file"),
    panoCaption: $("#pano-caption"),
    panoStart: $("#pano-start"),
    panoName: $("#pano-name"),
    panoBar: $("#pano-bar"),
    panoStatus: $("#pano-status"),
    panoList: $("#pano-list"),
    panoEmpty: $("#pano-empty"),

    adminGrid: $("#admin-grid"),
    photosEmpty: $("#photos-empty"),
    selectAll: $("#select-all"),
    hideSelected: $("#hide-selected"),
    deleteSelected: $("#delete-selected"),

    toast: $("#toast"),
  };

  /* ---------------------------------------------------------- API */

  class AuthError extends Error {}

  async function api(action, data) {
    const res = await fetch("/api/share/admin", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...(data || {}) }),
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 401) throw new AuthError(j.error || "需要登录");
    if (!res.ok || !j.ok) throw new Error(j.error || "HTTP " + res.status);
    return j;
  }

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
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  function toLocalInput(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, "0");
    return (
      d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      "T" + p(d.getHours()) + ":" + p(d.getMinutes())
    );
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

  function fromLocalInput(v) {
    if (!v) return null;
    const n = new Date(v).getTime();
    return Number.isFinite(n) ? n : null;
  }

  let toastTimer = 0;
  function toast(msg, type) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    el.toast.style.borderColor = type === "err" ? "rgba(242,72,34,.55)" : "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 2800);
  }

  /* ---------------------------------------------------------- 登录 */

  function showLogin(msg) {
    el.boot.hidden = true;
    el.dash.hidden = true;
    el.login.hidden = false;
    el.loginMsg.textContent = msg || "";
  }

  function enterDash(me) {
    el.boot.hidden = true;
    el.login.hidden = true;
    el.dash.hidden = false;
    state.b2Ready = !!me.b2Ready;
    applyStats(me);
    fillSettings(me.settings);
    if (!me.b2Ready) toast("B2 还没连接，先在 /1 里配置", "err");
  }

  el.loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = el.loginForm.querySelector("button");
    btn.disabled = true;
    el.loginMsg.textContent = "";
    try {
      await api("login", { password: el.loginPw.value });
      const me = await api("me");
      enterDash(me);
      await loadAll(true);
      toast("已登录");
    } catch (err) {
      el.loginMsg.textContent = err.message || "登录失败";
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------------------------------------------------------- 统计 / 设置 */

  function applyStats(j) {
    if (!j) return;
    if (j.settings) state.settings = j.settings;
    if (j.stats) state.stats = j.stats;
    if (j.quota) state.quota = j.quota;
    if (j.bucket !== undefined) state.bucket = j.bucket;
    if (typeof j.b2Ready === "boolean") state.b2Ready = j.b2Ready;

    const q = state.quota || { share: 0, other: 0, used: 0, quota: 0, left: 0, percent: 0 };
    const s = state.stats || { count: 0, hidden: 0 };
    const bk = state.bucket;

    el.used.textContent = fmtBytes(q.used);
    el.left.textContent = fmtBytes(q.left);
    el.count.textContent = s.count + (s.hidden ? "（隐 " + s.hidden + "）" : "");
    el.expire.textContent = state.settings && state.settings.expires_at
      ? fmtDate(state.settings.expires_at)
      : "长期";
    el.bar.style.width = Math.min(100, Number(q.percent) || 0) + "%";
    el.modeHint.textContent = state.b2Ready ? "B2 已连接" : "B2 未连接";

    let hint =
      "B2 额度 " + fmtBytes(q.quota) +
      " · 已用 " + (Number(q.percent) || 0) + "%" +
      " · 照片+全景 " + fmtBytes(q.share || 0);
    if (!bk) hint += " · 桶内其他占用未统计";
    else if (!bk.ok) hint += " · 列桶失败，暂只算照片";
    else hint += " · 其他占用 " + fmtBytes(q.other || 0) + "（含缩略图/预览图）";
    hint += " · 隐藏 " + (s.hidden || 0) + " 张";
    if (s.panoCount) {
      hint += " · 全景 " + s.panoCount + " 张（" + fmtBytes(s.panoBytes || 0) + "）";
      if (s.panoHidden) hint += " 隐藏 " + s.panoHidden + " 张";
    }
    if (bk && bk.ok && bk.truncated) hint += "（对象超 1 万个，只统计了前 1 万个）";
    el.statsHint.textContent = hint;
  }

  function fillSettings(s) {
    if (!s) return;
    el.setTitle.value = s.title || "";
    el.setExpire.value = toLocalInput(s.expires_at);
    el.setQuota.value = Math.max(1, Math.round(Number(s.quota_bytes || 0) / GB));
    el.setActive.checked = !!s.active;
  }

  async function saveSettings() {
    const expires = fromLocalInput(el.setExpire.value);
    const quota_bytes = Math.round(Number(el.setQuota.value || 0) * GB);
    if (!quota_bytes) {
      toast("容量上限要大于 0", "err");
      return;
    }
    try {
      const j = await api("settings", {
        title: el.setTitle.value.trim(),
        active: el.setActive.checked,
        expires_at: expires,
        quota_bytes,
      });
      applyStats(j);
      fillSettings(j.settings);
      toast("设置已保存");
    } catch (e) {
      toast(e.message || "保存失败", "err");
    }
  }

  el.saveSettings.addEventListener("click", saveSettings);

  el.extend.addEventListener("click", async () => {
    const base = Math.max(Date.now(), Number((state.settings && state.settings.expires_at) || 0));
    el.setExpire.value = toLocalInput(base + 30 * 86400000);
    await saveSettings();
  });

  el.refresh.addEventListener("click", () => loadAll(false));

  el.copyShare.addEventListener("click", async () => {
    const url = location.origin + "/share";
    try {
      await navigator.clipboard.writeText(url);
      toast("分享链接已复制：" + url);
    } catch (e) {
      toast(url);
    }
  });

  /* ---------------------------------------------------------- 列表 */

  async function loadAll(resetForm) {
    try {
      const j = await api("list");
      applyStats(j);
      if (resetForm) fillSettings(j.settings);
      state.photos = j.photos || [];
      state.panos = j.panos || [];
      state.selected.clear();
      renderPhotos();
      renderPanosAdmin();
    } catch (e) {
      if (e instanceof AuthError) showLogin();
      else toast(e.message || "读取失败", "err");
    }
  }

  /* ---------------------------------------------------------- 上传 */

  el.file.addEventListener("change", () => {
    addFiles(el.file.files);
    el.file.value = "";
  });

  ["dragenter", "dragover"].forEach((ev) =>
    el.drop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.drop.classList.add("over");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    el.drop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.drop.classList.remove("over");
    })
  );
  el.drop.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });

  el.start.addEventListener("click", () => {
    startUploads().catch(() => {});
  });
  el.clearDone.addEventListener("click", () => {
    const keep = [];
    for (const it of state.queue) {
      if (it.status === "done") {
        if (it.thumb) URL.revokeObjectURL(it.thumb);
        if (it.row) it.row.row.remove();
      } else keep.push(it);
    }
    state.queue = keep;
    updateOverall();
  });

  function addFiles(files) {
    if (!files || !files.length) return;
    for (const f of files) {
      const isRaw = /\.arw$/i.test(f.name) || /arw/i.test(f.type);
      const item = {
        key: ++state.seq,
        file: f,
        isRaw,
        status: "pending",
        progress: 0,
        msg: "等待上传",
        thumb: isRaw ? null : URL.createObjectURL(f),
        row: null,
      };
      if (!isRaw && !OK_TYPES.includes(f.type)) {
        item.status = "error";
        item.msg = "不支持的格式";
      } else if (f.size > (isRaw ? MAX_RAW_SIZE : MAX_SIZE)) {
        item.status = "error";
        item.msg = isRaw ? "超过 100MB" : "超过 70MB";
      } else if (!f.size) {
        item.status = "error";
        item.msg = "空文件";
      }
      state.queue.push(item);
      el.queue.append(queueRow(item));
      setStatus(item, item.msg, item.status === "error" ? "err" : "");
      if (item.status === "error" && item.row) item.row.retry.hidden = false;
    }
    updateOverall();
  }

  function queueRow(item) {
    const row = document.createElement("div");
    row.className = "qitem";

    let thumbEl;
    if (item.isRaw) {
      thumbEl = document.createElement("span");
      thumbEl.className = "qthumb rawthumb";
      thumbEl.textContent = "ARW";
    } else {
      const img = document.createElement("img");
      img.className = "qthumb";
      img.src = item.thumb;
      img.alt = "";
      thumbEl = img;
    }

    const info = document.createElement("div");
    info.className = "qinfo";
    const name = document.createElement("div");
    name.className = "qname";
    name.textContent = item.file.name;
    const bar = document.createElement("div");
    bar.className = "qbar";
    const fill = document.createElement("i");
    bar.append(fill);
    info.append(name, bar);

    const status = document.createElement("div");
    status.className = "qstatus";
    status.textContent = item.msg;

    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn sm ghost";
    retry.textContent = "重试";
    retry.hidden = item.status !== "error";
    retry.addEventListener("click", () => {
      if (state.running) return;
      item.status = "pending";
      item.msg = "等待上传";
      item.progress = 0;
      retry.hidden = true;
      setStatus(item, "等待上传", "");
      setProgress(item, 0);
      startUploads().catch(() => {});
    });

    row.append(thumbEl, info, status, retry);
    item.row = { row, fill, status, retry };
    return row;
  }

  function setStatus(item, text, cls) {
    item.msg = text;
    if (item.row) {
      item.row.status.textContent = text;
      item.row.status.className = "qstatus" + (cls ? " " + cls : "");
    }
  }

  function setProgress(item, frac) {
    item.progress = Math.max(0, Math.min(1, frac));
    if (item.row) item.row.fill.style.width = (item.progress * 100).toFixed(1) + "%";
  }

  function updateOverall() {
    const total = state.queue.length;
    const done = state.queue.filter((x) => x.status === "done").length;
    el.overall.textContent = done + " / " + total;
    el.start.disabled = state.running || !state.queue.some((x) => x.status === "pending");
  }

  async function startUploads() {
    if (state.running) return;
    if (!state.queue.some((x) => x.status === "pending")) return;
    state.running = true;
    el.start.disabled = true;

    const worker = async () => {
      for (;;) {
        const item = state.queue.find((x) => x.status === "pending");
        if (!item) break;
        // 先占位再处理，否则两个 worker 会同时抢到同一张
        item.status = "working";
        await processItem(item);
      }
    };

    try {
      await Promise.all([worker(), worker()]);
    } finally {
      state.running = false;
      updateOverall();
      await loadAll(false);
    }
  }

  async function processItem(item) {
    const f = item.file;
    const isRaw = !!item.isRaw;
    try {
      setStatus(item, "计算校验…");
      setProgress(item, 0.02);
      const hash = await sha256(f);

      let images = { width: 0, height: 0, thumb: null, preview: null };
      if (!isRaw) {
        setStatus(item, "生成缩略图…");
        setProgress(item, 0.06);
        images = await makeImages(f);
      }

      setStatus(item, "读取相机信息…");
      const exif = await exifOf(f);

      const type = f.type || (isRaw ? "image/x-sony-arw" : "");
      const format = isRaw ? "arw" : "jpg";

      // 大图（>8MB）走同源分片：不依赖 B2 CORS，也不用一次性塞进中转
      if (f.size > 8 * 1024 * 1024) {
        setStatus(item, "申请分片上传…");
        setProgress(item, 0.08);
        const started = await api("mpu-start", {
          name: f.name,
          size: f.size,
          type,
          format,
          hash,
        });
        item.mpu = started;

        const parts = await uploadItemParts(
          item,
          f,
          started.key,
          started.uploadId,
          0.1,
          0.9,
          started.partSize
        );

        if (!isRaw) {
          setStatus(item, "上传缩略图…");
          await uploadPart(item, started.urls.thumb, images.thumb, "image/jpeg", 0.9, 0.94, started.keys.thumb);

          setStatus(item, "上传预览图…");
          await uploadPart(item, started.urls.preview, images.preview, "image/jpeg", 0.94, 0.98, started.keys.preview);
        }

        setStatus(item, "合并分片…");
        setProgress(item, 0.99);
        const done = await api("mpu-finish", {
          id: started.id,
          key: started.key,
          uploadId: started.uploadId,
          parts,
          type,
          format,
          size: f.size,
          width: images.width,
          height: images.height,
          hash,
          name: f.name,
          album: (el.album.value || "").trim(),
          uploader: (el.uploader.value || "").trim(),
          exif,
        });
        item.mpu = null;
        item.status = "done";
        setProgress(item, 1);
        setStatus(item, done.duplicate ? "已存在，跳过" : "完成", "ok");
        return;
      }

      setStatus(item, "申请上传…");
      setProgress(item, 0.1);
      const signed = await api("sign", {
        name: f.name,
        size: f.size,
        type,
        format,
        hash,
        width: images.width,
        height: images.height,
      });

      if (signed.duplicate) {
        item.status = "done";
        setProgress(item, 1);
        setStatus(item, "已存在，跳过", "ok");
        updateOverall();
        return;
      }

      if (isRaw) {
        setStatus(item, "上传 ARW 原图…");
        await uploadPart(
          item,
          signed.urls.orig,
          f,
          "application/octet-stream",
          0.1,
          0.98,
          signed.keys.orig
        );
      } else {
        setStatus(item, "上传原图…");
        await uploadPart(item, signed.urls.orig, f, f.type, 0.1, 0.86, signed.keys.orig);

        setStatus(item, "上传缩略图…");
        await uploadPart(item, signed.urls.thumb, images.thumb, "image/jpeg", 0.86, 0.93, signed.keys.thumb);

        setStatus(item, "上传预览图…");
        await uploadPart(item, signed.urls.preview, images.preview, "image/jpeg", 0.93, 0.98, signed.keys.preview);
      }

      setStatus(item, "写入记录…");
      setProgress(item, 0.99);
      await api("finish", {
        id: signed.id,
        type,
        format,
        size: f.size,
        width: images.width,
        height: images.height,
        hash,
        name: f.name,
        album: (el.album.value || "").trim(),
        uploader: (el.uploader.value || "").trim(),
        exif,
      });

      item.status = "done";
      setProgress(item, 1);
      setStatus(item, "完成", "ok");
    } catch (e) {
      if (item.mpu) {
        api("mpu-abort", { key: item.mpu.key, uploadId: item.mpu.uploadId }).catch(() => {});
        item.mpu = null;
      }
      if (e instanceof AuthError) {
        showLogin();
        item.status = "error";
        setStatus(item, "登录已失效", "err");
        throw e;
      }
      item.status = "error";
      setStatus(item, "失败：" + (e.message || e), "err");
      if (item.row) item.row.retry.hidden = false;
    } finally {
      updateOverall();
    }
  }

  /* 大图分片：默认 5MB 一片，失败自动重试 3 次 */
  async function uploadItemParts(item, file, key, uploadId, from, to, partSize) {
    const chunk = partSize || 5 * 1024 * 1024;
    const total = Math.ceil(file.size / chunk);
    const parts = [];

    for (let i = 0; i < total; i++) {
      const partNumber = i + 1;
      const blob = file.slice(i * chunk, Math.min(file.size, (i + 1) * chunk));
      let lastErr = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await putPart(key, uploadId, partNumber, blob, (loaded) => {
            const done = i * chunk + loaded;
            setProgress(item, from + (to - from) * Math.min(1, done / file.size));
          });
          parts.push({ partNumber, etag: r.etag });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
      }

      if (lastErr) throw lastErr;
      setProgress(item, from + (to - from) * (partNumber / total));
      setStatus(item, "分片上传 " + partNumber + " / " + total, "");
    }

    return parts;
  }

  async function uploadPart(item, directUrl, blob, type, from, to, key) {
    const onProgress = (p) => setProgress(item, from + (to - from) * p);

    if (!state.directBlocked) {
      try {
        await xhrPut(directUrl, blob, type, onProgress, false);
        return;
      } catch (e) {
        state.directBlocked = true;
        showCorsNote();
      }
    }

    const relay =
      "/api/share/admin?key=" + encodeURIComponent(key) + "&type=" + encodeURIComponent(type);
    await xhrPut(relay, blob, type, onProgress, true);
  }

  function showCorsNote() {
    el.corsNote.hidden = false;
  }

  function xhrPut(url, blob, type, onProgress, withCred) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url, true);
      xhr.withCredentials = !!withCred;
      if (type) xhr.setRequestHeader("content-type", type);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error("HTTP " + xhr.status + " " + String(xhr.responseText || "").slice(0, 120)));
      };
      xhr.onerror = () => reject(new Error("网络或 CORS 失败"));
      xhr.send(blob);
    });
  }

  async function sha256(file) {
    const buf = await file.arrayBuffer();
    const d = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
  }

  async function makeImages(file) {
    // 先拿 32px 的探针确定横竖，避免超长图按宽度缩放到超大高度
    const probe = await createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: 32 });
    const landscape = probe.width >= probe.height;
    probe.close();

    const opts = landscape
      ? { imageOrientation: "from-image", resizeWidth: 1600, resizeQuality: "high" }
      : { imageOrientation: "from-image", resizeHeight: 1600, resizeQuality: "high" };
    const bmp = await createImageBitmap(file, opts);

    const thumb = await drawJpeg(bmp, 480, 0.82);
    const preview = await drawJpeg(bmp, 1600, 0.86);
    const out = { width: bmp.width, height: bmp.height, thumb, preview };
    bmp.close();
    return out;
  }

  const MAX_GEN_BYTES = 2 * 1024 * 1024;

  function drawJpeg(bmp, maxEdge, quality) {
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0b0f17";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, w, h);

    return (async () => {
      let q = quality;
      for (;;) {
        const blob = await new Promise((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error("生成图片失败"))),
            "image/jpeg",
            q
          );
        });
        if (blob.size <= MAX_GEN_BYTES || q <= 0.4) return blob;
        q = Math.max(0.4, q - 0.15);
      }
    })();
  }

  /* ---------------------------------------------------------- 超高清 TIFF */

  function setTiffStatus(text, isErr) {
    el.tiffStatus.textContent = text || "";
    el.tiffStatus.hidden = !text;
    el.tiffStatus.style.color = isErr ? "#ff8f7a" : "var(--muted)";
  }

  function setTiffProgress(frac) {
    el.tiffBar.style.width = Math.max(0, Math.min(1, frac)) * 100 + "%";
  }

  function pickTiff(file) {
    if (!file) return;
    if (!/\.tiff?$/i.test(file.name)) {
      setTiffStatus("只支持 .tif / .tiff 文件", true);
      return;
    }
    state.tiffFile = file;
    el.tiffName.textContent = file.name + " · " + fmtBytes(file.size);
    setTiffProgress(0);
    setTiffStatus("");
  }

  el.tiffFile.addEventListener("change", () => pickTiff(el.tiffFile.files[0]));
  ["dragenter", "dragover"].forEach((ev) =>
    el.tiffDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.tiffDrop.classList.add("over");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    el.tiffDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.tiffDrop.classList.remove("over");
    })
  );
  el.tiffDrop.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      pickTiff(e.dataTransfer.files[0]);
    }
  });
  el.tiffStart.addEventListener("click", () => {
    uploadTiff().catch(() => {});
  });

  async function uploadTiff() {
    const f = state.tiffFile;
    if (!f) return setTiffStatus("先选一个 .tif / .tiff 文件", true);
    if (state.tiffBusy) return;
    if (f.size > 20 * 1024 * 1024 * 1024) {
      return setTiffStatus("文件超过 20GB", true);
    }

    state.tiffBusy = true;
    el.tiffStart.disabled = true;
    el.tiffNote.hidden = true;
    setTiffProgress(0.01);
    setTiffStatus("申请分片上传…");

    let started = null;
    try {
      started = await api("mpu-start", {
        name: f.name,
        size: f.size,
        type: "image/tiff",
        format: "tiff",
      });

      const partSize = started.partSize || 5 * 1024 * 1024;
      const total = Math.ceil(f.size / partSize);
      const parts = [];
      setTiffStatus("分片上传中… 0 / " + total + "（" + fmtBytes(f.size) + "）");

      for (let i = 0; i < total; i++) {
        const partNumber = i + 1;
        const blob = f.slice(i * partSize, Math.min(f.size, (i + 1) * partSize));
        let lastErr = null;

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await putPart(
              started.key,
              started.uploadId,
              partNumber,
              blob,
              (loaded) => {
                const done = i * partSize + loaded;
                setTiffProgress(0.02 + 0.9 * Math.min(1, done / f.size));
              }
            );
            parts.push({ partNumber, etag: r.etag });
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
            await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          }
        }

        if (lastErr) throw lastErr;
        setTiffStatus("分片上传中… " + partNumber + " / " + total);
        setTiffProgress(0.02 + 0.9 * (partNumber / total));
      }

      setTiffStatus("合并分片并解析金字塔…");
      const j = await api("mpu-finish", {
        id: started.id,
        key: started.key,
        uploadId: started.uploadId,
        parts,
        size: f.size,
        name: f.name,
        album: (el.album.value || "").trim(),
        uploader: (el.uploader.value || "").trim(),
      });
      started = null;

      setTiffProgress(1);
      setTiffStatus(
        "完成：识别到 " + j.tiff.levels + " 层金字塔，" +
          j.tiff.width + "×" + j.tiff.height +
          "（" + fmtPixels(j.tiff.width * j.tiff.height) + "）",
        false
      );
      state.tiffFile = null;
      el.tiffFile.value = "";
      el.tiffName.textContent = "未选择文件";
      await loadAll(false);
    } catch (e) {
      setTiffProgress(0);
      setTiffStatus(e.message || "上传失败", true);
      el.tiffNote.hidden = false;
      if (started) {
        api("mpu-abort", { key: started.key, uploadId: started.uploadId }).catch(() => {});
      }
    } finally {
      state.tiffBusy = false;
      el.tiffStart.disabled = false;
    }
  }

  /* 单个分片：同源 PUT，带 Cookie，服务器再转发给 B2 */
  function putPart(key, uploadId, partNumber, blob, onLoaded) {
    return new Promise((resolve, reject) => {
      const url =
        "/api/share/admin?op=mpu-part&key=" +
        encodeURIComponent(key) +
        "&uploadId=" +
        encodeURIComponent(uploadId) +
        "&partNumber=" +
        partNumber;
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("content-type", "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onLoaded) onLoaded(e.loaded);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch (e) {
            reject(new Error("分片响应解析失败"));
          }
        } else {
          reject(
            new Error("HTTP " + xhr.status + " " + String(xhr.responseText || "").slice(0, 160))
          );
        }
      };
      xhr.onerror = () => reject(new Error("网络错误"));
      xhr.send(blob);
    });
  }

  /* ---------------------------------------------------------- 全景 360° */

  function setPanoStatus(text, isErr) {
    el.panoStatus.textContent = text || "";
    el.panoStatus.hidden = !text;
    el.panoStatus.style.color = isErr ? "#ff8f7a" : "var(--muted)";
  }

  function setPanoProgress(frac) {
    el.panoBar.style.width = Math.max(0, Math.min(1, frac)) * 100 + "%";
  }

  function pickPano(file) {
    if (!file) return;
    const Builder = window.C103PanoBuilder;
    const pre = Builder ? Builder.precheck(file) : { ok: true };
    if (!pre.ok) {
      state.panoFile = null;
      el.panoName.textContent = "未选择文件";
      setPanoStatus(pre.error, true);
      return;
    }
    state.panoFile = file;
    el.panoName.textContent = file.name + " · " + fmtBytes(file.size);
    setPanoProgress(0);
    setPanoStatus("");
  }

  el.panoFile.addEventListener("change", () => pickPano(el.panoFile.files[0]));
  ["dragenter", "dragover"].forEach((ev) =>
    el.panoDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.panoDrop.classList.add("over");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    el.panoDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      el.panoDrop.classList.remove("over");
    })
  );
  el.panoDrop.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      pickPano(e.dataTransfer.files[0]);
    }
  });
  el.panoStart.addEventListener("click", () => {
    uploadPano().catch(() => {});
  });

  async function uploadPano() {
    const f = state.panoFile;
    if (!f) return setPanoStatus("先选一张全景图", true);
    if (state.panoBusy) return;
    const Builder = window.C103PanoBuilder;
    if (!Builder) return setPanoStatus("切片脚本没加载成功，请刷新页面重试", true);

    state.panoBusy = true;
    el.panoStart.disabled = true;
    setPanoProgress(0.01);
    setPanoStatus("计算校验…");

    let started = null;
    try {
      const hash = await sha256(f);

      setPanoStatus("解码全景图…");
      const built = await Builder.build(f, (p) => {
        if (p.phase === "cover") {
          setPanoStatus("生成封面…");
          setPanoProgress(0.04);
        } else {
          setPanoStatus("切片 " + p.done + " / " + p.total + "（共 " + p.levels + " 层分辨率）");
          setPanoProgress(0.05 + 0.3 * (p.done / Math.max(1, p.total)));
        }
      });

      setPanoStatus(
        "申请上传…（" + built.width + "×" + built.height + "，" + built.tiles + " 块瓦片，" + fmtBytes(built.size) + "）"
      );
      setPanoProgress(0.36);
      started = await api("pano-start", { name: f.name, size: built.size, hash });
      if (started.duplicate) {
        started = null;
        setPanoProgress(1);
        setPanoStatus("这张全景已经上传过了，已跳过", false);
        await loadAll(false);
        return;
      }

      const partSize = started.partSize || 5 * 1024 * 1024;
      const total = Math.ceil(built.pack.size / partSize);
      const parts = [];
      for (let i = 0; i < total; i++) {
        const partNumber = i + 1;
        const blob = built.pack.slice(i * partSize, Math.min(built.pack.size, (i + 1) * partSize));
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await putPart(started.key, started.uploadId, partNumber, blob, (loaded) => {
              const done = i * partSize + loaded;
              setPanoProgress(0.38 + 0.56 * Math.min(1, done / built.pack.size));
            });
            parts.push({ partNumber, etag: r.etag });
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
            await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          }
        }
        if (lastErr) throw lastErr;
        setPanoStatus("上传分片 " + partNumber + " / " + total);
        setPanoProgress(0.38 + 0.56 * (partNumber / total));
      }

      setPanoStatus("合并分片并入库…");
      setPanoProgress(0.96);
      const j = await api("pano-finish", {
        id: started.id,
        key: started.key,
        uploadId: started.uploadId,
        parts,
        size: built.size,
        width: built.width,
        height: built.height,
        tileSize: built.tileSize,
        index: built.index,
        name: f.name,
        caption: (el.panoCaption.value || "").trim(),
        uploader: (el.uploader.value || "").trim(),
        hash,
      });
      started = null;
      setPanoProgress(1);
      setPanoStatus(
        "完成：" + j.pano.width + "×" + j.pano.height + "（" + fmtPixels(j.pano.width * j.pano.height) + "）· " +
          j.pano.levels.length + " 层瓦片 · " + fmtBytes(j.pano.size),
        false
      );
      state.panoFile = null;
      el.panoFile.value = "";
      el.panoName.textContent = "未选择文件";
      el.panoCaption.value = "";
      await loadAll(false);
    } catch (e) {
      setPanoProgress(0);
      setPanoStatus(e.message || "上传失败", true);
      if (started) {
        api("mpu-abort", { key: started.key, uploadId: started.uploadId }).catch(() => {});
      }
    } finally {
      state.panoBusy = false;
      el.panoStart.disabled = false;
    }
  }

  function renderPanosAdmin() {
    const frag = document.createDocumentFragment();
    for (const p of state.panos) frag.append(panoCard(p));
    el.panoList.replaceChildren(frag);
    el.panoEmpty.hidden = state.panos.length > 0;
  }

  function panoCard(p) {
    const card = document.createElement("div");
    card.className = "aphoto pano-card" + (p.hidden ? " hidden-photo" : "");

    const wrap = document.createElement("div");
    wrap.className = "thumb-wrap";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.src = p.cover;
    img.alt = p.caption || p.name || "";
    wrap.append(img);

    const fmt = document.createElement("span");
    fmt.className = "fmt";
    fmt.textContent = "360°";
    wrap.append(fmt);

    if (p.hidden) {
      const flag = document.createElement("span");
      flag.className = "flag";
      flag.textContent = "已隐藏";
      wrap.append(flag);
    }

    const body = document.createElement("div");
    body.className = "body";

    const cap = document.createElement("input");
    cap.value = p.caption || "";
    cap.placeholder = "全景标题";
    cap.maxLength = 200;
    cap.addEventListener("change", () => updatePano(p.id, { caption: cap.value }));

    const uploader = document.createElement("input");
    uploader.value = p.uploader || "";
    uploader.placeholder = "上传者";
    uploader.maxLength = 40;
    uploader.addEventListener("change", () => updatePano(p.id, { uploader: uploader.value }));

    const meta = document.createElement("p");
    meta.className = "aphoto-exif";
    meta.textContent =
      "全景 · " + p.width + "×" + p.height +
      " · " + (p.levels ? p.levels.length : 0) + " 层瓦片 · " + fmtBytes(p.size);

    const row = document.createElement("div");
    row.className = "row";

    const hide = document.createElement("button");
    hide.type = "button";
    hide.className = "btn ghost";
    hide.textContent = p.hidden ? "取消隐藏" : "隐藏";
    hide.addEventListener("click", async () => {
      await updatePano(p.id, { hidden: !p.hidden });
      await loadAll(false);
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn danger";
    del.textContent = "删除";
    del.addEventListener("click", async () => {
      if (!confirm("删除这张全景？数据包会一起从 B2 删除，不可恢复。")) return;
      await deletePano(p.id);
    });

    row.append(hide, del);
    body.append(cap, uploader, meta, row);
    card.append(wrap, body);
    return card;
  }

  async function updatePano(id, patch) {
    try {
      await api("pano-update", { id, ...patch });
      const p = state.panos.find((x) => x.id === id);
      if (p && patch.caption !== undefined) p.caption = patch.caption;
      if (p && patch.uploader !== undefined) p.uploader = patch.uploader;
      if (p && patch.hidden !== undefined) p.hidden = !!patch.hidden;
      toast("已更新");
    } catch (e) {
      toast(e.message || "更新失败", "err");
    }
  }

  async function deletePano(id) {
    try {
      await api("pano-delete", { id });
      toast("已删除全景");
    } catch (e) {
      toast(e.message || "删除失败", "err");
    }
    await loadAll(false);
  }

  /* ---------------------------------------------------------- 照片管理 */

  function renderPhotos() {
    const frag = document.createDocumentFragment();
    for (const p of state.photos) frag.append(photoCard(p));
    el.adminGrid.replaceChildren(frag);
    el.photosEmpty.hidden = state.photos.length > 0;
  }

  function photoCard(p) {
    const card = document.createElement("div");
    card.className = "aphoto" + (p.hidden ? " hidden-photo" : "");

    const wrap = document.createElement("div");
    wrap.className = "thumb-wrap";

    const isTiff = p.format === "tiff";
    if (isTiff || p.format === "arw") {
      const art = document.createElement("div");
      art.className = "raw-art" + (isTiff ? " pano-art" : "");
      const tag = document.createElement("span");
      tag.className = "raw-tag";
      tag.textContent = isTiff ? "超高清" : "ARW";
      const sz = document.createElement("span");
      sz.className = "raw-size";
      sz.textContent = isTiff
        ? fmtPixels(Number(p.width) * Number(p.height))
        : fmtBytes(p.size);
      art.append(tag, sz);
      wrap.append(art);
    } else {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.src = p.thumb;
      img.alt = p.caption || p.name || "";
      wrap.append(img);
    }

    const pick = document.createElement("input");
    pick.type = "checkbox";
    pick.className = "pick";
    pick.checked = state.selected.has(p.id);
    pick.addEventListener("change", () => {
      if (pick.checked) state.selected.add(p.id);
      else state.selected.delete(p.id);
    });

    wrap.append(pick);

    const fmt = document.createElement("span");
    fmt.className = "fmt" + (isTiff || p.format === "arw" ? " raw" : "");
    fmt.textContent = isTiff ? "TIFF" : p.format === "arw" ? "ARW" : "JPG";
    wrap.append(fmt);

    if (p.hidden) {
      const flag = document.createElement("span");
      flag.className = "flag";
      flag.textContent = "已隐藏";
      wrap.append(flag);
    }

    const body = document.createElement("div");
    body.className = "body";

    const cap = document.createElement("input");
    cap.value = p.caption || "";
    cap.placeholder = "照片说明";
    cap.maxLength = 500;
    cap.addEventListener("change", () => updatePhoto(p.id, { caption: cap.value }));

    const album = document.createElement("input");
    album.value = p.album || "";
    album.placeholder = "相册";
    album.maxLength = 60;
    album.addEventListener("change", () => updatePhoto(p.id, { album: album.value }));

    const uploader = document.createElement("input");
    uploader.value = p.uploader || "";
    uploader.placeholder = "上传者";
    uploader.maxLength = 40;
    uploader.addEventListener("change", () => updatePhoto(p.id, { uploader: uploader.value }));

    const row = document.createElement("div");
    row.className = "row";

    const hide = document.createElement("button");
    hide.type = "button";
    hide.className = "btn ghost";
    hide.textContent = p.hidden ? "取消隐藏" : "隐藏";
    hide.addEventListener("click", async () => {
      await updatePhoto(p.id, { hidden: !p.hidden });
      await loadAll(false);
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn danger";
    del.textContent = "删除";
    del.addEventListener("click", async () => {
      if (!confirm("删除这张照片？原图会一起从 B2 删除，不可恢复。")) return;
      await deletePhotos([p.id]);
    });

    row.append(hide, del);

    const exifLine = document.createElement("p");
    exifLine.className = "aphoto-exif";
    exifLine.textContent = isTiff
      ? "超高清 TIFF · " + fmtPixels(Number(p.width) * Number(p.height)) +
        (p.width && p.height ? " · " + p.width + "×" + p.height : "")
      : exifSummary(p.exif) || "无相机信息";

    body.append(cap, album, uploader, exifLine, row);
    card.append(wrap, body);
    return card;
  }

  async function updatePhoto(id, patch) {
    try {
      await api("update", { id, ...patch });
      const p = state.photos.find((x) => x.id === id);
      if (p && patch.hidden !== undefined) p.hidden = !!patch.hidden;
      if (p && patch.caption !== undefined) p.caption = patch.caption;
      if (p && patch.album !== undefined) p.album = patch.album;
      if (p && patch.uploader !== undefined) p.uploader = patch.uploader;
      toast("已更新");
    } catch (e) {
      toast(e.message || "更新失败", "err");
    }
  }

  async function deletePhotos(ids) {
    if (!ids.length) return;
    // 服务端一次最多删 15 张（每张 3 个 B2 对象，免费版子请求上限 50），这里分批
    let total = 0;
    try {
      for (let i = 0; i < ids.length; i += 10) {
        const j = await api("delete", { ids: ids.slice(i, i + 10) });
        total += Number(j.deleted || 0);
        if (ids.length > 10) toast("已删除 " + total + " / " + ids.length);
      }
      toast("已删除 " + total + " 张");
    } catch (e) {
      toast(e.message || "删除失败", "err");
    }
    await loadAll(false);
  }

  el.selectAll.addEventListener("click", () => {
    const all = state.selected.size !== state.photos.length;
    state.selected.clear();
    if (all) for (const p of state.photos) state.selected.add(p.id);
    el.adminGrid.querySelectorAll(".pick").forEach((c) => {
      c.checked = all;
    });
  });

  el.hideSelected.addEventListener("click", async () => {
    const ids = Array.from(state.selected);
    if (!ids.length) return toast("先勾选照片", "err");
    try {
      await api("hide", { ids, hidden: 1 });
      toast("已隐藏 " + ids.length + " 张");
      await loadAll(false);
    } catch (e) {
      toast(e.message || "操作失败", "err");
    }
  });

  el.deleteSelected.addEventListener("click", async () => {
    const ids = Array.from(state.selected);
    if (!ids.length) return toast("先勾选照片", "err");
    if (!confirm("删除所选 " + ids.length + " 张？原图会一起从 B2 删除，不可恢复。")) return;
    await deletePhotos(ids);
  });

  /* ---------------------------------------------------------- 启动 */

  (async function init() {
    try {
      const me = await api("me");
      enterDash(me);
      await loadAll(true);
    } catch (e) {
      if (e instanceof AuthError) showLogin();
      else showLogin("读取失败：" + (e.message || e));
    }
  })();
})();
