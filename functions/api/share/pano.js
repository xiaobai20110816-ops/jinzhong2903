/* ============================================================
   照片分享 · 360° 全景瓦片 / 封面
   GET /api/share/pano?id=<全景id>&v=cover[&a=1]
   GET /api/share/pano?id=<全景id>&l=<层>&x=<列>&y=<行>[&a=1]

   全景的封面和所有瓦片按索引打包在 B2 的 share/<id>/pano.pack 里，
   这里按索引只取需要的字节区间，不整包下载。
   ============================================================ */

import { ensureSchema, getSettings, authed, b2Of, parsePanoIndex, panoKeyOf } from "./_lib.js";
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
  const variant = String(url.searchParams.get("v") || "").trim();
  const admin = url.searchParams.get("a") === "1";

  if (!/^[a-f0-9]{16,64}$/i.test(id)) return text("全景 id 不对", 400);

  let asAdmin = false;
  if (admin) {
    const a = await authed(request, env);
    if (!a.ok) return text(a.error, a.status);
    asAdmin = true;
  }

  const row = await env.DB.prepare(
    "SELECT id, hidden, index_json FROM share_panos WHERE id = ?"
  )
    .bind(id)
    .first();
  if (!row) return text("全景不存在", 404);

  if (!asAdmin) {
    const settings = await getSettings(env.DB);
    if (settings.expired) return text("本次分享已结束", 410);
    if (row.hidden) return text("全景不存在", 404);
  }

  const idx = parsePanoIndex(row);
  if (!idx) return text("全景索引损坏，请在管理页重新上传", 404);

  let entry = null;
  if (variant === "cover") {
    entry = idx.cover;
  } else {
    const level = parseInt(url.searchParams.get("l"), 10);
    const x = parseInt(url.searchParams.get("x"), 10);
    const y = parseInt(url.searchParams.get("y"), 10);
    if (![level, x, y].every((n) => Number.isInteger(n) && n >= 0)) {
      return text("l / x / y 参数不对", 400);
    }
    const lv = idx.levels && idx.levels[level];
    if (!lv) return text("分辨率层不存在", 404);
    if (x >= lv.cols || y >= lv.rows) return text("瓦片超出范围", 404);
    entry = lv.tiles[y * lv.cols + x];
  }
  if (!Array.isArray(entry) || entry.length !== 2) return text("索引里没有这一块", 404);

  const cfg = await b2Of(env);
  if (!cfg) return text("B2 未配置", 503);

  const off = Number(entry[0]);
  const len = Number(entry[1]);
  if (!(off >= 0) || !(len > 0)) return text("索引不合法", 404);

  let res;
  try {
    res = await s3Get(cfg, panoKeyOf(row.id), "bytes=" + off + "-" + (off + len - 1));
  } catch (e) {
    return text("读取全景数据失败：" + (e && e.message ? e.message : e), 502);
  }
  if (!res.ok) {
    return text("全景数据不存在（B2 HTTP " + res.status + "）", res.status === 404 ? 404 : 502);
  }

  const h = new Headers({
    "content-type": "image/jpeg",
    "cache-control": asAdmin
      ? "private, max-age=0, no-store"
      : "public, max-age=31536000, immutable",
    "x-robots-tag": "noindex, nofollow",
  });
  const cl = res.headers.get("content-length");
  if (cl) h.set("content-length", cl);
  return new Response(res.body, { status: 200, headers: h });
}

export async function onRequest() {
  return text("只支持 GET", 405);
}
