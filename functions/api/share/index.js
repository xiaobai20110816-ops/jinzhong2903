/* ============================================================
   照片分享 · 公开接口
   GET /api/share            → 分享设置 + 照片列表 + 相册
   GET /api/share/file?...   （见 file.js）

   公开页只读；到点或关闭后返回 closed，前端显示结束页。
   ============================================================ */

import {
  ensureSchema,
  getSettings,
  getTiffMeta,
  publicPhoto,
  publicPano,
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
    await ensureSchema(env.DB, env);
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
          panos: [],
          stats: { count: 0, bytes: 0, panoCount: 0 },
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
    const photos = rows.map(publicPhoto);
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

    // 超高清 TIFF 附带层级尺寸，前端据此构建瓦片查看器
    await Promise.all(
      photos
        .filter((p) => p.format === "tiff")
        .map(async (p) => {
          const m = await getTiffMeta(env, p.id);
          p.tiff = m
            ? {
                width: m.width,
                height: m.height,
                tileWidth: m.tileWidth,
                levels: m.levels.map((l) => ({ w: l.w, h: l.h })),
              }
            : null;
        })
    );

    // 360° 全景列表（含层级尺寸，前端据此按视野加载多分辨率瓦片）
    let panos = [];
    try {
      const pr = await env.DB.prepare(
        "SELECT id, name, caption, width, height, size, tile_size, index_json, uploader, created_at " +
          "FROM share_panos WHERE hidden = 0 ORDER BY created_at DESC"
      ).all();
      panos = (pr.results || []).map(publicPano);
    } catch (e) {
      /* 老库尚未补建全景表 */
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
        photos,
        albums,
        panos,
        stats: { count: rows.length, bytes, panoCount: panos.length },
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
