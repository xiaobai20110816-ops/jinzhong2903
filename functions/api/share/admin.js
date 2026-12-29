/* ============================================================
   照片分享 · 管理接口（仅服主）
   POST /api/share/admin   { action, ... }
   GET  /api/share/admin?action=me|list|stats
   PUT  /api/share/admin?key=...&type=...   （B2 未配 CORS 时的中转上传）

   认证：Authorization: Bearer <ADMIN_TOKEN>，或 /1 同款密码登录后
   拿到的 HttpOnly Cookie（c103_share，Path=/，24 小时）。
   ============================================================ */

import {
  ensureSchema,
  getSettings,
  shareStats,
  authed,
  verifyPassword,
  sessionOf,
  tokenOf,
  cookieSet,
  cookieClear,
  b2Of,
  bucketUsage,
  extOfType,
  keysOf,
  panoKeyOf,
  signUploads,
  objectExists,
  randomHex,
  publicPhoto,
  publicPano,
  cleanPanoIndex,
  cleanExif,
  putTiffMeta,
  deleteTiffMeta,
  MAX_TIFF,
  MAX_TIFF_SINGLE,
  MAX_PANO,
  str,
  fail,
  json,
  MAX_ORIG,
  MAX_ARW,
  DEFAULT_QUOTA,
} from "./_lib.js";
import { s3Put, s3Get, s3Delete, s3CreateMultipart, s3UploadPart, s3CompleteMultipart, s3AbortMultipart } from "../_b2.js";
import { readTiffMeta, TiffError } from "./_tiff.js";

const KEY_RE = /^[a-f0-9]{16,64}$/i;
const HASH_RE = /^[a-f0-9]{64}$/i;
const UPLOAD_KEY_RE =
  /^share\/[a-f0-9]{16,64}\/(orig\.(jpg|png|webp|arw|tif|tiff)|thumb\.jpg|preview\.jpg)$/i;
const MPU_KEY_RE =
  /^share\/[a-f0-9]{16,64}\/(orig\.(jpg|jpeg|png|webp|arw|tif|tiff)|pano\.pack)$/i;

function quotaInfo(settings, stats, otherBytes) {
  const share = Number(stats.bytes || 0) + Number(stats.panoBytes || 0);
  const other = Math.max(0, Number(otherBytes || 0));
  const used = share + other;
  const quota = Number(settings.quota_bytes || DEFAULT_QUOTA);
  const left = Math.max(0, quota - used);
  const percent = quota > 0 ? Math.min(100, Math.round((used / quota) * 1000) / 10) : 0;
  return { share, other, used, quota, left, percent };
}

function adminPhoto(row) {
  const p = publicPhoto(row);
  return {
    ...p,
    hidden: !!row.hidden,
    thumb: p.thumb + "&a=1",
    preview: p.preview + "&a=1",
    original: p.original + "&a=1",
    download: p.download + "&a=1",
  };
}

function adminPano(row) {
  const p = publicPano(row);
  return {
    ...p,
    hidden: !!row.hidden,
    cover: p.cover + "&a=1",
  };
}

async function bodyOf(request) {
  try {
    return await request.json();
  } catch (e) {
    return {};
  }
}

/* 把 B2 的 Range 读包装成 TIFF 解析器要的 reader */
function tiffReader(cfg, key) {
  return {
    async read(pos, len) {
      const end = pos + len - 1;
      const res = await s3Get(cfg, key, "bytes=" + pos + "-" + end);
      if (!res.ok) {
        if (res.status === 416) return new Uint8Array(0);
        throw new TiffError("读取 TIFF 失败：B2 返回 HTTP " + res.status);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

async function handle(request, env, body) {
  if (!env.DB) return fail("未绑定 D1（env.DB）", 503);
  await ensureSchema(env.DB, env);

  const action = String(body.action || "").trim();

  /* ---------------- 登录 / 退出 ---------------- */
  if (action === "login") {
    const token = tokenOf(env);
    if (!token) return fail("服务端未配置 ADMIN_TOKEN", 503);
    const pw = String(body.password || "");
    if (!pw) return fail("请输入密码");
    if (!(await verifyPassword(pw, env))) return fail("密码不正确", 401);
    return json({ ok: true }, 200, { "set-cookie": cookieSet(await sessionOf(token)) });
  }

  if (action === "logout") {
    return json({ ok: true }, 200, { "set-cookie": cookieClear() });
  }

  /* ---------------- 以下全部需要认证 ---------------- */
  const a = await authed(request, env);
  if (!a.ok) return fail(a.error, a.status);

  /* ---------------- 分片上传（TIFF / 大照片通用） ---------------- */
  if (action === "mpu-start") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const type = String(body.type || "").toLowerCase();
    const wanted = String(body.format || "").toLowerCase();
    const format = wanted === "arw" ? "arw" : wanted === "tiff" ? "tiff" : "jpg";
    const ext = format === "tiff" ? "tif" : format === "arw" ? "arw" : extOfType(type);
    if (!ext) return fail("只支持 JPG / PNG / WebP / ARW / TIFF");

    const size = Number(body.size || 0);
    const limit = format === "tiff" ? MAX_TIFF : format === "arw" ? MAX_ARW : MAX_ORIG;
    if (!(size > 0) || size > limit) {
      return fail(
        format === "tiff"
          ? "超高清 TIFF 需小于 20GB"
          : format === "arw"
          ? "RAW 原片需小于 " + Math.round(MAX_ARW / 1048576) + "MB"
          : "单张照片需小于 " + Math.round(MAX_ORIG / 1048576) + "MB",
        413
      );
    }

    const settings = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    // 上传热路径不再列整个桶（上万个对象会吃 CPU），只按分享自身用量算
    const q = quotaInfo(settings, stats, 0);
    if (q.used + size > q.quota) {
      return fail(
        "B2 余额不足：这张 " + fmtBytes(size) + "，分享剩余 " + fmtBytes(q.left) +
          "。可删旧照片或在设置里提高额度",
        413
      );
    }

    const id = randomHex(16);
    const keys = keysOf(id, ext);
    try {
      const uploadId = await s3CreateMultipart(cfg, keys.orig);
      const urls = await signUploads(cfg, keys, 3600);
      return json({
        ok: true,
        id,
        format,
        key: keys.orig,
        uploadId,
        partSize: 5 * 1024 * 1024,
        keys: { thumb: keys.thumb, preview: keys.preview },
        urls: { thumb: urls.thumb, preview: urls.preview },
      });
    } catch (e) {
      return fail("创建分片上传失败：" + (e && e.message ? e.message : e), 502);
    }
  }

  if (action === "mpu-abort") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);
    const key = String(body.key || "");
    const uploadId = String(body.uploadId || "");
    if (!MPU_KEY_RE.test(key) || !uploadId) {
      return fail("分片上传参数不对");
    }
    try {
      await s3AbortMultipart(cfg, key, uploadId);
    } catch (e) {
      /* 取消失败不阻塞前端 */
    }
    return json({ ok: true });
  }

  if (action === "mpu-finish") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("照片 id 不对");

    const type = String(body.type || "").toLowerCase();
    const wanted = String(body.format || "").toLowerCase();
    const format = wanted === "arw" ? "arw" : wanted === "tiff" ? "tiff" : "jpg";
    const ext = format === "tiff" ? "tif" : format === "arw" ? "arw" : extOfType(type);
    if (!ext) return fail("只支持 JPG / PNG / WebP / ARW / TIFF");

    const key = String(body.key || "");
    if (key !== keysOf(id, ext).orig) return fail("上传 key 与照片 id 不匹配");
    const uploadId = String(body.uploadId || "");
    if (!uploadId) return fail("缺少 uploadId");

    const parts = (Array.isArray(body.parts) ? body.parts : [])
      .map((p) => ({
        partNumber: parseInt(p && p.partNumber, 10),
        etag: String((p && p.etag) || ""),
      }))
      .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.partNumber <= 10000 && p.etag);
    if (!parts.length) return fail("缺少分片列表");

    try {
      await s3CompleteMultipart(cfg, key, uploadId, parts);
    } catch (e) {
      return fail("合并分片失败：" + (e && e.message ? e.message : e), 502);
    }

    // 给 B2 一点时间让合并结果对 HEAD 可见
    await new Promise((r) => setTimeout(r, 600));

    // 合并完成后走正常 finish：校验结构、入库、写 KV
    return await handle(request, env, {
      action: "finish",
      fromMpu: true,
      id,
      format,
      type,
      size: body.size,
      width: body.width,
      height: body.height,
      hash: body.hash,
      name: body.name,
      album: body.album,
      uploader: body.uploader,
      exif: body.exif,
    });
  }

  if (action === "me" || action === "stats") {
    const settings = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    const cfg = await b2Of(env);
    const bucket = cfg ? await bucketUsage(cfg, stats.bytes + stats.panoBytes, env) : null;
    return json({
      ok: true,
      authed: true,
      mode: a.mode,
      settings,
      stats,
      bucket,
      quota: quotaInfo(settings, stats, bucket && bucket.other),
      b2Ready: !!cfg,
    });
  }

  if (action === "list") {
    const settings = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    const cfg = await b2Of(env);
    const bucket = cfg ? await bucketUsage(cfg, stats.bytes + stats.panoBytes, env) : null;
    const { results } = await env.DB.prepare(
      "SELECT * FROM share_photos ORDER BY created_at DESC"
    ).all();
    let panos = [];
    try {
      const pr = await env.DB.prepare(
        "SELECT * FROM share_panos ORDER BY created_at DESC"
      ).all();
      panos = (pr.results || []).map(adminPano);
    } catch (e) {
      /* 老库尚未补建全景表 */
    }
    return json({
      ok: true,
      settings,
      stats,
      bucket,
      quota: quotaInfo(settings, stats, bucket && bucket.other),
      b2Ready: !!cfg,
      photos: (results || []).map(adminPhoto),
      panos,
    });
  }

  /* ---------------- 签名：浏览器直传 B2 ---------------- */
  if (action === "sign") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置，先在 /1 的 B2 设置里接上", 503);

    const type = String(body.type || "").toLowerCase();
    const wanted = String(body.format || "").toLowerCase();
    const format = wanted === "arw" ? "arw" : wanted === "tiff" ? "tiff" : "jpg";
    const ext = format === "arw" ? "arw" : format === "tiff" ? "tif" : extOfType(type);
    if (!ext) return fail("只支持 JPG / PNG / WebP / ARW / TIFF");

    const size = Number(body.size || 0);
    const limit = format === "tiff" ? MAX_TIFF_SINGLE : format === "arw" ? MAX_ARW : MAX_ORIG;
    if (!(size > 0) || size > limit) {
      return fail(
        format === "tiff"
          ? "超高清 TIFF 请用分片上传（单次直传上限 4.9GB）"
          : format === "arw"
          ? "RAW 原片需小于 " + Math.round(MAX_ARW / 1048576) + "MB"
          : "单张原图需小于 " + Math.round(MAX_ORIG / 1048576) + "MB",
        413
      );
    }

    const settings = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    // 上传热路径不列桶，按分享自身用量校验
    const q = quotaInfo(settings, stats, 0);
    if (q.used + size > q.quota) {
      return fail(
        "B2 余额不足：这一张 " +
          fmtBytes(size) +
          "，分享剩余 " +
          fmtBytes(q.left) +
          "（额度 " +
          fmtBytes(q.quota) +
          "）。可删旧照片或在设置里提高额度",
        413
      );
    }

    const hash = String(body.hash || "").toLowerCase();
    if (hash) {
      if (!HASH_RE.test(hash)) return fail("hash 格式不对");
      const dup = await env.DB.prepare(
        "SELECT * FROM share_photos WHERE hash = ? LIMIT 1"
      )
        .bind(hash)
        .first();
      if (dup) return json({ ok: true, duplicate: true, photo: adminPhoto(dup) });
    }

    const id = randomHex(16);
    const keys = keysOf(id, ext);
    const urls = await signUploads(cfg, keys, format === "tiff" ? 604800 : 3600);
    return json({ ok: true, id, keys, urls });
  }

  /* ---------------- 完成：元数据入库 ---------------- */
  if (action === "finish") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("照片 id 不对");

    const type = String(body.type || "").toLowerCase();
    const wanted = String(body.format || "").toLowerCase();
    const format = wanted === "arw" ? "arw" : wanted === "tiff" ? "tiff" : "jpg";
    const ext = format === "arw" ? "arw" : format === "tiff" ? "tif" : extOfType(type);
    if (!ext) return fail("只支持 JPG / PNG / WebP / ARW / TIFF");

    const size = Number(body.size || 0);
    const limit = format === "tiff" ? MAX_TIFF : format === "arw" ? MAX_ARW : MAX_ORIG;
    if (!(size > 0) || size > limit) return fail("原图大小不对", 413);

    const name = str(body.name || "未命名", 200).replace(/[\\\r\n\t]/g, " ").trim() || "未命名";
    const caption = str(body.caption || "", 500).trim();
    const album = str(body.album || "", 60).trim();
    const uploader = str(body.uploader || "", 40).replace(/[\r\n\t]/g, " ").trim();
    const width0 = Math.max(0, Math.min(200000, parseInt(body.width, 10) || 0));
    const height0 = Math.max(0, Math.min(200000, parseInt(body.height, 10) || 0));
    let width = width0;
    let height = height0;
    let hash = String(body.hash || "").toLowerCase();
    if (hash && !HASH_RE.test(hash)) return fail("hash 格式不对");
    if (!hash) hash = "";

    const exif = cleanExif(body.exif);
    const exifJson = exif ? JSON.stringify(exif) : null;

    const keys = keysOf(id, ext);
    // ARW / TIFF 没有缩略图/预览图，只存原图
    const thumbKey = format === "jpg" ? keys.thumb : "";
    const previewKey = format === "jpg" ? keys.preview : "";

    if (hash) {
      const dup = await env.DB.prepare(
        "SELECT * FROM share_photos WHERE hash = ? LIMIT 1"
      )
        .bind(hash)
        .first();
      if (dup) {
        // 同一个 id 重试 finish（上次其实成功了）时，绝不能删自己的图
        if (dup.id !== id) {
          await Promise.all(
            [keys.orig, keys.thumb, keys.preview].map((k) => s3Delete(cfg, k).catch(() => {}))
          );
        }
        return json({ ok: true, duplicate: true, photo: adminPhoto(dup) });
      }
    }

    // 分片合并成功即视为原图已存在；B2 的 HEAD 在刚合并后可能短暂 403
    const okOrig = body.fromMpu ? true : await objectExists(cfg, keys.orig);
    if (!okOrig) {
      return fail("原图还没传完整，请重试这一张", 409);
    }
    if (format === "jpg") {
      const okThumb = await objectExists(cfg, keys.thumb);
      const okPrev = await objectExists(cfg, keys.preview);
      if (!okThumb || !okPrev) {
        return fail(
          "图片还没传完整（缩略图" +
            (okThumb ? "✓" : "✗") +
            " 预览图" +
            (okPrev ? "✓" : "✗") +
            "），请重试这一张",
          409
        );
      }
    }

    // 超高清 TIFF：读文件头/IFD/瓦片表，结构不符合就报人话错误
    let tiffMeta = null;
    if (format === "tiff") {
      try {
        tiffMeta = await readTiffMeta(tiffReader(cfg, keys.orig));
      } catch (e) {
        await s3Delete(cfg, keys.orig).catch(() => {});
        const msg = e instanceof TiffError ? e.message : "读取 TIFF 结构失败：" + (e.message || e);
        return fail(msg + "（刚上传的 TIFF 已删除，不占空间）", 400);
      }
      width = tiffMeta.width;
      height = tiffMeta.height;
    }

    try {
      await env.DB.prepare(
        "INSERT INTO share_photos " +
          "(id, name, caption, album, orig_key, thumb_key, preview_key, size, width, height, hash, exif, uploader, format, hidden, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
      )
        .bind(
          id,
          name,
          caption,
          album,
          keys.orig,
          thumbKey,
          previewKey,
          size,
          width,
          height,
          hash || null,
          exifJson,
          uploader,
          format,
          Date.now()
        )
        .run();
    } catch (e) {
      // 并发下可能撞唯一索引：把已有的那张返回给前端，并清掉刚传上来的副本
      if (hash) {
        const dup = await env.DB.prepare(
          "SELECT * FROM share_photos WHERE hash = ? LIMIT 1"
        )
          .bind(hash)
          .first();
        if (dup) {
          if (dup.id !== id) {
            await Promise.all(
              [keys.orig, keys.thumb, keys.preview].map((k) => s3Delete(cfg, k).catch(() => {}))
            );
          }
          return json({ ok: true, duplicate: true, photo: adminPhoto(dup) });
        }
      }
      if (format === "tiff") await s3Delete(cfg, keys.orig).catch(() => {});
      throw e;
    }

    if (tiffMeta) {
      try {
        await putTiffMeta(env, id, tiffMeta);
      } catch (e) {
        await env.DB.prepare("DELETE FROM share_photos WHERE id = ?").bind(id).run().catch(() => {});
        await s3Delete(cfg, keys.orig).catch(() => {});
        return fail("TIFF 金字塔索引保存失败：" + (e && e.message ? e.message : e), 500);
      }
    }

    const row = await env.DB.prepare("SELECT * FROM share_photos WHERE id = ?")
      .bind(id)
      .first();
    if (!row) return fail("入库后读取失败，请刷新重试", 500);
    return json({
      ok: true,
      photo: adminPhoto(row),
      tiff: tiffMeta
        ? { levels: tiffMeta.levels.length, width: tiffMeta.width, height: tiffMeta.height }
        : null,
    });
  }

  /* ---------------- 修改单张 ---------------- */
  if (action === "update") {
    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("照片 id 不对");

    const sets = [];
    const params = [];
    if (body.caption !== undefined) {
      sets.push("caption = ?");
      params.push(str(body.caption, 500).trim());
    }
    if (body.album !== undefined) {
      sets.push("album = ?");
      params.push(str(body.album, 60).trim());
    }
    if (body.uploader !== undefined) {
      sets.push("uploader = ?");
      params.push(str(body.uploader, 40).replace(/[\r\n\t]/g, " ").trim());
    }
    if (body.hidden !== undefined) {
      sets.push("hidden = ?");
      params.push(body.hidden ? 1 : 0);
    }
    if (!sets.length) return fail("没有要改的字段");

    params.push(id);
    await env.DB.prepare("UPDATE share_photos SET " + sets.join(", ") + " WHERE id = ?")
      .bind(...params)
      .run();
    return json({ ok: true });
  }

  /* ---------------- 批量隐藏 / 取消隐藏 ---------------- */
  if (action === "hide") {
    const raw = Array.isArray(body.ids) ? body.ids : [body.id];
    const ids = raw
      .map((x) => String(x || "").toLowerCase())
      .filter((x) => KEY_RE.test(x))
      .slice(0, 200);
    if (!ids.length) return fail("没有要操作的照片");

    const hidden = body.hidden ? 1 : 0;
    const marks = ids.map(() => "?").join(",");
    await env.DB.prepare("UPDATE share_photos SET hidden = ? WHERE id IN (" + marks + ")")
      .bind(hidden, ...ids)
      .run();
    return json({ ok: true, updated: ids.length, hidden: !!hidden });
  }

  /* ---------------- 删除（支持批量） ---------------- */
  if (action === "delete") {
    const raw = Array.isArray(body.ids) ? body.ids : [body.id];
    // 每张照片要删 3 个 B2 对象；Workers 免费版单次请求最多 50 个子请求，
    // 所以一次只收 15 张，前端分批发
    const ids = raw
      .map((x) => String(x || "").toLowerCase())
      .filter((x) => KEY_RE.test(x))
      .slice(0, 15);
    if (!ids.length) return fail("没有要删的照片");

    const marks = ids.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      "SELECT id, orig_key, thumb_key, preview_key, format FROM share_photos WHERE id IN (" +
        marks +
        ")"
    )
      .bind(...ids)
      .all();

    const rows = results || [];
    const cfg = await b2Of(env);
    const warnings = [];

    if (cfg) {
      const jobs = [];
      for (const r of rows) {
        for (const k of [r.orig_key, r.thumb_key, r.preview_key]) {
          if (k) {
            jobs.push(
              s3Delete(cfg, k).catch((e) => warnings.push(k + ": " + e.message))
            );
          }
        }
      }
      await Promise.all(jobs);
    }

    if (rows.length) {
      const dm = rows.map(() => "?").join(",");
      await env.DB.prepare("DELETE FROM share_photos WHERE id IN (" + dm + ")")
        .bind(...rows.map((r) => r.id))
        .run();
      for (const r of rows) {
        if (r.format === "tiff") await deleteTiffMeta(env, r.id);
      }
    }

    return json({ ok: true, deleted: rows.length, warnings });
  }

  /* ---------------- 360° 全景：分片上传一个 pack（封面 + 多分辨率瓦片） ---------------- */

  if (action === "pano-start") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const size = Number(body.size || 0);
    if (!(size > 0) || size > MAX_PANO) {
      return fail("全景数据包需小于 " + Math.round(MAX_PANO / 1048576) + "MB", 413);
    }

    const hash = String(body.hash || "").toLowerCase();
    if (hash) {
      if (!HASH_RE.test(hash)) return fail("hash 格式不对");
      const dup = await env.DB.prepare(
        "SELECT * FROM share_panos WHERE hash = ? LIMIT 1"
      )
        .bind(hash)
        .first();
      if (dup) return json({ ok: true, duplicate: true, pano: adminPano(dup) });
    }

    const settings = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    // 上传热路径不列桶，按分享自身用量校验
    const q = quotaInfo(settings, stats, 0);
    if (q.used + size > q.quota) {
      return fail(
        "B2 余额不足：这张全景 " + fmtBytes(size) + "，分享剩余 " + fmtBytes(q.left) +
          "。可删旧内容或在设置里提高额度",
        413
      );
    }

    const id = randomHex(16);
    const key = panoKeyOf(id);
    try {
      const uploadId = await s3CreateMultipart(cfg, key);
      return json({ ok: true, id, key, uploadId, partSize: 5 * 1024 * 1024 });
    } catch (e) {
      return fail("创建全景分片上传失败：" + (e && e.message ? e.message : e), 502);
    }
  }

  if (action === "pano-finish") {
    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("全景 id 不对");
    const key = panoKeyOf(id);
    if (String(body.key || "") !== key) return fail("上传 key 与全景 id 不匹配");
    const uploadId = String(body.uploadId || "");
    if (!uploadId) return fail("缺少 uploadId");

    const parts = (Array.isArray(body.parts) ? body.parts : [])
      .map((p) => ({
        partNumber: parseInt(p && p.partNumber, 10),
        etag: String((p && p.etag) || ""),
      }))
      .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.partNumber <= 10000 && p.etag);
    if (!parts.length) return fail("缺少分片列表");

    const size = Number(body.size || 0);
    if (!(size > 0) || size > MAX_PANO) return fail("全景数据包大小不对", 413);
    const width = parseInt(body.width, 10) || 0;
    const height = parseInt(body.height, 10) || 0;
    const tileSize = parseInt(body.tileSize, 10) || 0;
    const checked = cleanPanoIndex(body.index, size, tileSize, width, height);
    if (!checked.ok) return fail(checked.error, 400);
    const indexJson = JSON.stringify(checked.index);
    if (indexJson.length > 200000) return fail("瓦片索引过大", 400);

    const name = str(body.name || "全景", 200).replace(/[\\\r\n\t]/g, " ").trim() || "全景";
    const caption = str(body.caption || "", 200).trim();
    const uploader = str(body.uploader || "", 40).replace(/[\r\n\t]/g, " ").trim();
    let hash = String(body.hash || "").toLowerCase();
    if (hash && !HASH_RE.test(hash)) return fail("hash 格式不对");
    if (!hash) hash = "";

    if (hash) {
      const dup = await env.DB.prepare(
        "SELECT * FROM share_panos WHERE hash = ? LIMIT 1"
      )
        .bind(hash)
        .first();
      if (dup) {
        // 同 id 重试 finish 时别删自己的包
        if (dup.id !== id) await s3Delete(cfg, key).catch(() => {});
        return json({ ok: true, duplicate: true, pano: adminPano(dup) });
      }
    }

    try {
      await s3CompleteMultipart(cfg, key, uploadId, parts);
    } catch (e) {
      return fail("合并全景分片失败：" + (e && e.message ? e.message : e), 502);
    }
    // 给 B2 一点时间让合并结果对 HEAD 可见
    await new Promise((r) => setTimeout(r, 600));

    try {
      await env.DB.prepare(
        "INSERT INTO share_panos " +
          "(id, name, caption, width, height, size, tile_size, index_json, hash, uploader, hidden, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
      )
        .bind(
          id,
          name,
          caption,
          width,
          height,
          size,
          tileSize,
          indexJson,
          hash || null,
          uploader,
          Date.now()
        )
        .run();
    } catch (e) {
      if (hash) {
        const dup = await env.DB.prepare(
          "SELECT * FROM share_panos WHERE hash = ? LIMIT 1"
        )
          .bind(hash)
          .first();
        if (dup) {
          if (dup.id !== id) await s3Delete(cfg, key).catch(() => {});
          return json({ ok: true, duplicate: true, pano: adminPano(dup) });
        }
      }
      await s3Delete(cfg, key).catch(() => {});
      throw e;
    }

    const row = await env.DB.prepare("SELECT * FROM share_panos WHERE id = ?")
      .bind(id)
      .first();
    if (!row) return fail("全景入库后读取失败，请刷新重试", 500);
    return json({ ok: true, pano: adminPano(row) });
  }

  if (action === "pano-update") {
    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("全景 id 不对");

    const sets = [];
    const params = [];
    if (body.name !== undefined) {
      sets.push("name = ?");
      params.push(str(body.name, 200).replace(/[\\\r\n\t]/g, " ").trim() || "全景");
    }
    if (body.caption !== undefined) {
      sets.push("caption = ?");
      params.push(str(body.caption, 200).trim());
    }
    if (body.uploader !== undefined) {
      sets.push("uploader = ?");
      params.push(str(body.uploader, 40).replace(/[\r\n\t]/g, " ").trim());
    }
    if (body.hidden !== undefined) {
      sets.push("hidden = ?");
      params.push(body.hidden ? 1 : 0);
    }
    if (!sets.length) return fail("没有要改的字段");

    params.push(id);
    await env.DB.prepare("UPDATE share_panos SET " + sets.join(", ") + " WHERE id = ?")
      .bind(...params)
      .run();
    return json({ ok: true });
  }

  if (action === "pano-delete") {
    const id = String(body.id || "").toLowerCase();
    if (!KEY_RE.test(id)) return fail("全景 id 不对");

    const row = await env.DB.prepare("SELECT id FROM share_panos WHERE id = ?")
      .bind(id)
      .first();
    if (!row) return fail("全景不存在", 404);

    const cfg = await b2Of(env);
    const warnings = [];
    if (cfg) {
      try {
        await s3Delete(cfg, panoKeyOf(id));
      } catch (e) {
        warnings.push(e && e.message ? e.message : "删除 B2 数据包失败");
      }
    }
    await env.DB.prepare("DELETE FROM share_panos WHERE id = ?").bind(id).run();
    return json({ ok: true, deleted: 1, warnings });
  }

  /* ---------------- 分享设置 ---------------- */
  if (action === "settings") {
    const cur = await getSettings(env.DB);
    const stats = await shareStats(env.DB);
    const cfg = await b2Of(env);
    const bucket = cfg ? await bucketUsage(cfg, stats.bytes + stats.panoBytes, env) : null;
    const usedTotal = stats.bytes + stats.panoBytes + Number((bucket && bucket.other) || 0);

    const title = body.title === undefined ? cur.title : str(body.title, 60).trim() || cur.title;
    const active = body.active === undefined ? (cur.active ? 1 : 0) : body.active ? 1 : 0;
    let expires_at = cur.expires_at;
    if (body.expires_at !== undefined) {
      if (body.expires_at === null || body.expires_at === "") expires_at = null;
      else {
        const n = Number(body.expires_at);
        if (!Number.isFinite(n)) return fail("到期时间格式不对");
        expires_at = Math.round(n);
      }
    }
    let quota = body.quota_bytes === undefined ? cur.quota_bytes : Number(body.quota_bytes);
    if (!Number.isFinite(quota) || quota < 0) return fail("额度格式不对");
    if (quota > 0 && quota < usedTotal) {
      return fail("额度不能小于整桶已用空间（" + fmtBytes(usedTotal) + "）", 400);
    }

    await env.DB.prepare(
      "UPDATE share_settings SET title = ?, active = ?, expires_at = ?, quota_bytes = ? WHERE id = 1"
    )
      .bind(title, active, expires_at, quota)
      .run();

    const settings = await getSettings(env.DB);
    return json({
      ok: true,
      settings,
      stats,
      bucket,
      quota: quotaInfo(settings, stats, bucket && bucket.other),
    });
  }

  return fail("未知 action：" + (action || "(空)"), 400);
}

function fmtBytes(n) {
  n = Number(n || 0);
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}

/* ---------------------------------------------------------- 路由 */

export async function onRequestPost({ request, env }) {
  try {
    return await handle(request, env, await bodyOf(request));
  } catch (e) {
    return fail("操作失败：" + (e && e.message ? e.message : String(e)), 500);
  }
}

export async function onRequestGet({ request, env }) {
  try {
    const action = new URL(request.url).searchParams.get("action") || "me";
    return await handle(request, env, { action });
  } catch (e) {
    return fail("操作失败：" + (e && e.message ? e.message : String(e)), 500);
  }
}

/* B2 桶没配 CORS 时的中转上传：浏览器 → Function → B2。
   只允许管理端，key 必须落在 share/ 下，单次最大 70MB。 */
export async function onRequestPut({ request, env }) {
  try {
    if (!env.DB) return fail("未绑定 D1（env.DB）", 503);
    await ensureSchema(env.DB, env);

    const a = await authed(request, env);
    if (!a.ok) return fail(a.error, a.status);

    const url = new URL(request.url);

    /* 分片上传：浏览器 → 本站 Function → B2，不需要桶的 CORS */
    if (url.searchParams.get("op") === "mpu-part") {
      const key = String(url.searchParams.get("key") || "");
      const uploadId = String(url.searchParams.get("uploadId") || "");
      const partNumber = parseInt(url.searchParams.get("partNumber"), 10);
      if (!MPU_KEY_RE.test(key)) return fail("分片 key 不合法", 400);
      if (!uploadId || uploadId.length > 512) return fail("uploadId 不合法", 400);
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return fail("partNumber 不合法", 400);
      }

      const partLen = Number(request.headers.get("content-length") || 0);
      if (!(partLen > 0) || partLen > 16 * 1024 * 1024) {
        return fail("单个分片大小不对（需要 5MB 左右）", 413);
      }

      const partCfg = await b2Of(env);
      if (!partCfg) return fail("B2 未配置", 503);

      try {
        const buf = await request.arrayBuffer();
        if (!buf.byteLength) return fail("空分片");
        const etag = await s3UploadPart(partCfg, key, uploadId, partNumber, buf);
        return json({ ok: true, partNumber, etag });
      } catch (e) {
        return fail("分片上传失败：" + (e && e.message ? e.message : e), 502);
      }
    }

    const key = String(url.searchParams.get("key") || "");
    const type = String(url.searchParams.get("type") || "");
    if (!UPLOAD_KEY_RE.test(key)) return fail("上传 key 不合法", 400);

    const len = Number(request.headers.get("content-length") || 0);
    if (!(len > 0) || len > MAX_ORIG) {
      return fail("单次上传大小不对（需小于 70MB）", 413);
    }

    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return fail("空文件");

    const cfg = await b2Of(env);
    if (!cfg) return fail("B2 未配置", 503);

    const ct = key.endsWith(".jpg") || key.endsWith(".jpeg")
      ? "image/jpeg"
      : key.endsWith(".png")
        ? "image/png"
        : key.endsWith(".webp")
          ? "image/webp"
          : type || "application/octet-stream";

    await s3Put(cfg, key, buf, ct);
    return json({ ok: true, key, size: buf.byteLength });
  } catch (e) {
    return fail("中转上传失败：" + (e && e.message ? e.message : String(e)), 500);
  }
}
