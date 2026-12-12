/* ============================================================
   照片分享 · 图片读取
   GET /api/share/file?id=<照片id>&v=thumb|preview|orig[&a=1][&dl=1]

   - thumb / preview：由 Function 代理 B2，带长缓存（文件小，可被边缘缓存）
   - orig：302 到 B2 签名地址，浏览器直接看原图
   - orig&dl=1：Function 流式转发并带 Content-Disposition，强制下载原图
   - a=1：管理端读隐藏照片，需要登录
   ============================================================ */

import {
  ensureSchema,
  getSettings,
  authed,
  b2Of,
  serveObject,
  attachmentHeader,
  fail,
} from "./_lib.js";
import { s3Presign } from "../_b2.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return fail("未绑定 D1（env.DB）", 503);
  await ensureSchema(env.DB, env);

  const url = new URL(request.url);
  const id = String(url.searchParams.get("id") || "").trim();
  const variant = String(url.searchParams.get("v") || "thumb").trim();
  const admin = url.searchParams.get("a") === "1";

  if (!/^[a-f0-9]{16,64}$/i.test(id)) return fail("照片 id 不对", 400);
  if (!["thumb", "preview", "orig"].includes(variant)) return fail("v 只支持 thumb / preview / orig");

  let asAdmin = false;
  if (admin) {
    const a = await authed(request, env);
    if (!a.ok) return fail(a.error, a.status);
    asAdmin = true;
  }

  const row = await env.DB.prepare(
    "SELECT id, name, orig_key, thumb_key, preview_key, hidden, format FROM share_photos WHERE id = ?"
  )
    .bind(id)
    .first();
  if (!row) return new Response("照片不存在", { status: 404 });

  if (!asAdmin) {
    const settings = await getSettings(env.DB);
    if (settings.expired) return new Response("本次分享已结束", { status: 410 });
    if (row.hidden) return new Response("照片不存在", { status: 404 });
  }

  const cfg = await b2Of(env);
  if (!cfg) return fail("B2 未配置", 503);

  if (variant === "orig") {
    // 超高清 TIFF 可能有几 GB，直接 302 到 B2，避免 Function 长时间转发
    if (url.searchParams.get("dl") === "1" && row.format === "tiff") {
      const location = await s3Presign(cfg, "GET", row.orig_key, 3600, row.name || "photo.tif");
      return new Response(null, {
        status: 302,
        headers: {
          location,
          "cache-control": "no-store",
          "x-robots-tag": "noindex, nofollow",
        },
      });
    }
    // 下载：Function 流式转发，自己写 Content-Disposition，中文文件名也能保住
    if (url.searchParams.get("dl") === "1") {
      return serveObject(
        env,
        row.orig_key,
        request.headers.get("range"),
        "application/octet-stream",
        0,
        attachmentHeader(row.name)
      );
    }
    // 查看原图：直接 302 到 B2 签名地址，不经过 Function
    const location = await s3Presign(cfg, "GET", row.orig_key, 3600);
    return new Response(null, {
      status: 302,
      headers: {
        location,
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  const key = variant === "thumb" ? row.thumb_key : row.preview_key;
  if (!key) return new Response("照片不存在", { status: 404 });
  return serveObject(env, key, request.headers.get("range"), "image/jpeg", 86400);
}

export async function onRequest() {
  return fail("只支持 GET", 405);
}
