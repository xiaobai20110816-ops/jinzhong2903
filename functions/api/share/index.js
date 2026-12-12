/* ============================================================
   照片分享 · 公开接口
   GET /api/share            → 分享设置 + 照片列表 + 相册
   GET /api/share/file?...   （见 file.js）

   公开页只读；到点或关闭后返回 closed，前端显示结束页。
   ============================================================ */

import {
  ensureSchema,
  getSettings,
  publicPhoto,
  fail,
  json,
} from "./_lib.js";

const NO_STORE = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

export async function onRequestGet({ env }) {
  if (!env.DB) return fail("未绑定 D1（env.DB）", 503);

  try {
    await ensureSchema(env.DB);
    const settings = await getSettings(env.DB);

    if (settings.expired) {
      return json(
        {
          ok: true,
          closed: true,
          settings: {
            title: settings.title,
            active: settings.active,
            expires_at: settings.expires_at,
          },
          photos: [],
          albums: [],
          stats: { count: 0, bytes: 0 },
        },
        200,
        NO_STORE
      );
    }

    const { results } = await env.DB.prepare(
      "SELECT id, name, caption, album, size, width, height, exif, uploader, format, created_at " +
        "FROM share_photos WHERE hidden = 0 ORDER BY created_at DESC"
    ).all();

    const rows = results || [];
    const albums = [];
    const seen = new Set();
    let bytes = 0;
    for (const r of rows) {
      bytes += Number(r.size || 0);
      const a = String(r.album || "").trim();
      if (a && !seen.has(a)) {
        seen.add(a);
        albums.push(a);
      }
    }

    return json(
      {
        ok: true,
        closed: false,
        settings: {
          title: settings.title,
          active: settings.active,
          expires_at: settings.expires_at,
        },
        photos: rows.map(publicPhoto),
        albums,
        stats: { count: rows.length, bytes },
      },
      200,
      NO_STORE
    );
  } catch (e) {
    return fail("读取照片列表失败：" + (e && e.message ? e.message : String(e)), 500);
  }
}

export async function onRequest() {
  return fail("只支持 GET", 405);
}
