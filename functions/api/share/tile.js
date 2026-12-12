/* ============================================================
   照片分享 · 超高清 TIFF 瓦片
   GET /api/share/tile?id=<照片id>&l=<层>&x=<列>&y=<行>[&a=1]

   服务端按需从 B2 读一小段（瓦片偏移/长度 → 瓦片数据），
   解 Deflate/LZW 后转成 PNG 返回。不下载、不缓存整张 TIFF。
   ============================================================ */

import {
  ensureSchema,
  getSettings,
  authed,
  b2Of,
  getTiffMeta,
} from "./_lib.js";
import { readTileRange, decodeTile, TiffError } from "./_tiff.js";
import { s3Get } from "../_b2.js";

function text(msg, status) {
  return new Response(msg, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return text("未绑定 D1（env.DB）", 503);
  await ensureSchema(env.DB, env);

  const url = new URL(request.url);
  const id = String(url.searchParams.get("id") || "").trim();
  const level = parseInt(url.searchParams.get("l"), 10);
  const x = parseInt(url.searchParams.get("x"), 10);
  const y = parseInt(url.searchParams.get("y"), 10);
  const admin = url.searchParams.get("a") === "1";

  if (!/^[a-f0-9]{16,64}$/i.test(id)) return text("照片 id 不对", 400);
  if (![level, x, y].every((n) => Number.isInteger(n) && n >= 0)) {
    return text("l / x / y 参数不对", 400);
  }

  let asAdmin = false;
  if (admin) {
    const a = await authed(request, env);
    if (!a.ok) return text(a.error, a.status);
    asAdmin = true;
  }

  const row = await env.DB.prepare(
    "SELECT id, orig_key, hidden, format FROM share_photos WHERE id = ?"
  )
    .bind(id)
    .first();
  if (!row || row.format !== "tiff") return text("照片不存在", 404);

  if (!asAdmin) {
    const settings = await getSettings(env.DB);
    if (settings.expired) return text("本次分享已结束", 410);
    if (row.hidden) return text("照片不存在", 404);
  }

  const meta = await getTiffMeta(env, id);
  if (!meta) return text("缺少 TIFF 金字塔索引，请在管理页重新上传这张 TIFF", 404);

  const lv = meta.levels[level];
  if (!lv) return text("金字塔层不存在", 404);
  if (x >= lv.cols || y >= lv.rows) return text("瓦片超出范围", 404);

  const cfg = await b2Of(env);
  if (!cfg) return text("B2 未配置", 503);

  const reader = {
    async read(pos, len) {
      const res = await s3Get(cfg, row.orig_key, "bytes=" + pos + "-" + (pos + len - 1));
      if (!res.ok) {
        if (res.status === 416) return new Uint8Array(0);
        throw new TiffError("读取 TIFF 失败：B2 返回 HTTP " + res.status);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };

  try {
    const { offset, length } = await readTileRange(reader, meta, level, y * lv.cols + x);
    const res = await s3Get(cfg, row.orig_key, "bytes=" + offset + "-" + (offset + length - 1));
    if (!res.ok) return text("读取瓦片数据失败（B2 HTTP " + res.status + "）", 502);

    const compressed = new Uint8Array(await res.arrayBuffer());
    const png = await decodeTile(meta, level, compressed);

    return new Response(png, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=31536000, immutable",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  } catch (e) {
    const msg = e instanceof TiffError ? e.message : "解码瓦片失败：" + (e && e.message ? e.message : e);
    return text(msg, 500);
  }
}

export async function onRequest() {
  return text("只支持 GET", 405);
}
