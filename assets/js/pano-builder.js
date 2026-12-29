/* ============================================================
   全景 360° · 浏览器端切片
   把一张 2:1 等距柱状全景图切成：
   - 1 张封面（≤1600×800 JPEG）
   - 多分辨率瓦片金字塔（1024×1024 JPEG，最高层 = 原图分辨率）
   所有图片按顺序拼成一个 Blob（pack），同时给出每块在 pack 里的
   [偏移, 长度] 索引；服务端按索引取字节区间即可，不用解析图片格式。
   ============================================================ */
(() => {
  "use strict";

  const TILE = 1024;
  const BASE_MAX_W = 2048; // 最底层宽度上限：超过就继续减半
  const COVER_W = 1600;
  const MAX_SIDE_W = 20000;
  const MAX_SIDE_H = 10000;
  const MAX_AREA = 180e6; // 再大桌面浏览器解码也很吃力
  const MAX_FILE = 200 * 1024 * 1024;
  const ASPECT_TOL = 0.02; // 宽高比必须接近 2:1

  function buildLevels(w, h) {
    const arr = [];
    let cw = w;
    let ch = h;
    for (;;) {
      arr.push({ w: cw, h: ch });
      if (cw <= BASE_MAX_W) break;
      cw = Math.max(1, Math.round(cw / 2));
      ch = Math.max(1, Math.round(ch / 2));
    }
    arr.reverse(); // levels[0] 最小，最后一个是原图分辨率
    return arr.map((l) => ({
      w: l.w,
      h: l.h,
      cols: Math.ceil(l.w / TILE),
      rows: Math.ceil(l.h / TILE),
    }));
  }

  function canvasToJpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("生成 JPEG 失败"))),
        "image/jpeg",
        quality
      );
    });
  }

  /* 不真正解码，先挡掉明显不合格的文件 */
  function precheck(file) {
    if (!file) return { ok: false, error: "先选择一张全景图" };
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type || "")) {
      return { ok: false, error: "只支持 JPG / PNG / WebP（PTGui 导出请选这三种格式）" };
    }
    if (!file.size) return { ok: false, error: "空文件" };
    if (file.size > MAX_FILE) {
      return {
        ok: false,
        error: "文件超过 " + Math.round(MAX_FILE / 1048576) + "MB，请降低 PTGui 导出分辨率",
      };
    }
    return { ok: true };
  }

  /* 解码 + 尺寸/比例校验，返回 ImageBitmap（调用方负责 close） */
  async function decode(file) {
    const pre = precheck(file);
    if (!pre.ok) throw new Error(pre.error);
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (e) {
      throw new Error("浏览器解码失败（图片可能过大），建议 PTGui 导出 ≤ 16384×8192 的 JPG");
    }
    const w = bmp.width;
    const h = bmp.height;
    const fail = (msg) => {
      try {
        bmp.close();
      } catch (e) {
        /* 忽略 */
      }
      throw new Error(msg);
    };
    if (w > MAX_SIDE_W || h > MAX_SIDE_H || w * h > MAX_AREA) {
      fail("分辨率过大（" + w + "×" + h + "），请导出 ≤ 16384×8192");
    }
    if (!(h > 0) || Math.abs(w / h - 2) > ASPECT_TOL) {
      fail("需要 2:1 的等距柱状（Equirectangular）全景图，当前 " + w + "×" + h);
    }
    return bmp;
  }

  async function renderCover(bmp) {
    const W = bmp.width;
    const H = bmp.height;
    const cw = Math.min(COVER_W, W);
    const ch = Math.max(1, Math.round((cw * H) / W));
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, W, H, 0, 0, cw, ch);
    return canvasToJpeg(canvas, 0.84);
  }

  /* 生成封面 + 全部瓦片，返回 { pack, index, levels, width, height, tileSize, size, tiles } */
  async function build(file, onProgress) {
    const bmp = await decode(file);
    try {
      const W = bmp.width;
      const H = bmp.height;
      const levels = buildLevels(W, H);
      const blobs = [];
      let offset = 0;
      const push = (blob) => {
        const entry = [offset, blob.size];
        offset += blob.size;
        blobs.push(blob);
        return entry;
      };

      if (onProgress) onProgress({ phase: "cover", done: 0, total: 1 });
      const cover = push(await renderCover(bmp));

      let total = 0;
      for (const lv of levels) total += lv.cols * lv.rows;
      let done = 0;
      const indexLevels = [];

      for (let li = 0; li < levels.length; li++) {
        const lv = levels[li];
        const isTop = li === levels.length - 1;
        const sx = W / lv.w;
        const sy = H / lv.h;
        const tiles = [];
        for (let y = 0; y < lv.rows; y++) {
          for (let x = 0; x < lv.cols; x++) {
            const tw = Math.min(TILE, lv.w - x * TILE);
            const th = Math.min(TILE, lv.h - y * TILE);
            const canvas = document.createElement("canvas");
            canvas.width = tw;
            canvas.height = th;
            const ctx = canvas.getContext("2d");
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            const sX = x * TILE * sx;
            const sY = y * TILE * sy;
            const sW = Math.min(W - sX, tw * sx);
            const sH = Math.min(H - sY, th * sy);
            ctx.drawImage(bmp, sX, sY, sW, sH, 0, 0, tw, th);
            tiles.push(push(await canvasToJpeg(canvas, isTop ? 0.88 : 0.84)));
            done++;
            if (onProgress) {
              onProgress({ phase: "tiles", done, total, level: li, levels: levels.length });
            }
            // 每切两块让出一次主线程，进度条才不会卡住
            if (done % 2 === 0) await new Promise((r) => setTimeout(r, 0));
          }
        }
        indexLevels.push({ w: lv.w, h: lv.h, cols: lv.cols, rows: lv.rows, tiles });
      }

      const pack = new Blob(blobs, { type: "application/octet-stream" });
      return {
        pack,
        index: { cover, levels: indexLevels },
        levels: indexLevels.map((l) => ({ w: l.w, h: l.h, cols: l.cols, rows: l.rows })),
        width: W,
        height: H,
        tileSize: TILE,
        size: pack.size,
        tiles: total,
      };
    } finally {
      try {
        bmp.close();
      } catch (e) {
        /* 忽略 */
      }
    }
  }

  window.C103PanoBuilder = { build, decode, precheck, buildLevels, TILE };
})();
