/* ============================================================
   照片分享 · 共享工具
   ------------------------------------------------------------
   - 数据表：share_photos（照片元数据）/ share_panos（360° 全景）/ share_settings（分享设置）
   - 图片存 B2：share/<id>/orig.*、thumb.jpg、preview.jpg
   - 全景存 B2：share/<id>/pano.pack（封面 + 多分辨率瓦片按索引拼成一个包）
   - 管理端复用 /1 的 ADMIN_TOKEN + ADMIN_PASSWORD 权限模型
   - 公开页只读；到期或关闭后公开接口一律拒绝

   这个文件以 _ 开头，Pages Functions 不会把它当成路由。
   ============================================================ */

import { b2Config, s3Get, s3Put, s3Delete, s3List, s3Presign, s3Head, s3Usage } from "../_b2.js";

export const COOKIE = "c103_share";
export const SESSION_MAX = 86400; // 24 小时
export const DEFAULT_QUOTA = 10 * 1024 * 1024 * 1024; // 10 GiB = B2 免费额度
export const MAX_ORIG = 70 * 1024 * 1024; // 单张照片上限 70MB
export const MAX_ARW = 100 * 1024 * 1024; // 相机 RAW 原片更大，单独放宽到 100MB
export const MAX_TIFF_SINGLE = 4900 * 1000 * 1000; // 直传 B2 的上限（5GB 单次 PUT）
export const MAX_TIFF = 20 * 1024 * 1024 * 1024; // 分片上传上限 20GiB
export const MAX_PANO = 300 * 1024 * 1024; // 全景数据包（封面 + 全部瓦片）上限 300MB
export const MAX_PANO_TILES = 4000; // 单张全景最多瓦片数，防止索引撑爆 D1
export const DEFAULT_DAYS = 30; // 默认开放 30 天
export const KEY_PREFIX = "share/";
export const TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const enc = new TextEncoder();
const NO_STORE = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

/* ---------------------------------------------------------- 响应 */

export function json(data, status = 200, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...NO_STORE,
      ...(headers || {}),
    },
  });
}

export function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

export function clamp(n, a, b) {
  n = parseInt(n, 10);
  return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a;
}

export function str(v, max) {
  return String(v == null ? "" : v).slice(0, max);
}

export function safeEq(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function randomHex(n = 16) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/* ---------------------------------------------------------- 认证 */

export function tokenOf(env) {
  return String((env && env.ADMIN_TOKEN) || "").trim();
}

export function passwordOf(env) {
  return String((env && env.ADMIN_PASSWORD) || "").trim() || tokenOf(env);
}

const PW_KEY = "admin_password_sha256";

export async function hashPassword(pw) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode("c103-admin-pw:" + String(pw)));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

/* 与 /1 完全一致的密码规则：env 是权威来源，D1 可放一个「env 指纹:密码哈希」
   的临时覆盖；env 一换，旧覆盖自动失效。 */
async function dbPasswordOverride(env) {
  if (!env || !env.DB) return null;
  try {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(PW_KEY).first();
    if (!r || !r.value) return null;
    const parts = String(r.value).split(":");
    return parts.length === 2 ? { env: parts[0], hash: parts[1] } : { env: "", hash: parts[0] };
  } catch (e) {
    return null;
  }
}

async function clearDbPassword(env) {
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(PW_KEY).run();
  } catch (e) {
    /* 忽略 */
  }
}

export async function verifyPassword(pw, env) {
  const envPw = passwordOf(env);
  const envHash = await hashPassword(envPw);
  const ov = await dbPasswordOverride(env);

  if (ov && ov.env && ov.env !== envHash) {
    await clearDbPassword(env);
    return !!envPw && safeEq(pw, envPw);
  }
  if (envPw && safeEq(pw, envPw)) return true;
  if (ov && ov.hash) return safeEq(ov.hash, await hashPassword(pw));
  return false;
}

export async function sessionOf(token) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode("c103-admin:" + token));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

export function getCookie(request, name) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}

export function cookieSet(v) {
  return COOKIE + "=" + v + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + SESSION_MAX;
}

export function cookieClear() {
  return COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0";
}

export async function authed(request, env) {
  const token = tokenOf(env);
  if (!token) return { ok: false, error: "服务端未配置 ADMIN_TOKEN", status: 503 };

  const h = request.headers.get("authorization") || "";
  if (/^bearer\s/i.test(h)) {
    return safeEq(h.replace(/^bearer\s+/i, "").trim(), token)
      ? { ok: true, mode: "bearer" }
      : { ok: false, error: "Token 不正确", status: 401 };
  }

  const c = getCookie(request, COOKIE);
  if (c && safeEq(c, await sessionOf(token))) return { ok: true, mode: "cookie" };
  return { ok: false, error: "需要认证", status: 401 };
}

/* ---------------------------------------------------------- 数据表 */

let schemaPromise = null;
// v2：新增 share_panos（360° 全景）表；老库只建这张新表，不动已有数据
const SCHEMA_KEY = "share_schema_v2";

function panoTableStatements(db) {
  return [
    db.prepare(
      `CREATE TABLE IF NOT EXISTS share_panos (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         caption TEXT NOT NULL DEFAULT '',
         width INTEGER NOT NULL DEFAULT 0,
         height INTEGER NOT NULL DEFAULT 0,
         size INTEGER NOT NULL DEFAULT 0,
         tile_size INTEGER NOT NULL DEFAULT 1024,
         index_json TEXT NOT NULL,
         hash TEXT,
         uploader TEXT NOT NULL DEFAULT '',
         hidden INTEGER NOT NULL DEFAULT 0,
         created_at INTEGER NOT NULL
       )`
    ),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS share_panos_hash ON share_panos(hash)"),
    db.prepare("CREATE INDEX IF NOT EXISTS share_panos_created ON share_panos(created_at)"),
  ];
}

export function ensureSchema(db, env) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      // 建表/索引只跑一次：KV 里有标记就跳过，避免每个冷启动都写 D1 DDL
      if (env && env.STORY_KV) {
        try {
          if ((await env.STORY_KV.get(SCHEMA_KEY)) === "1") return;
        } catch (e) {
          /* KV 不可用时继续检查 */
        }
      }

      // 表已经存在时只补建新增的全景表，绝不在请求路径里反复跑整段 DDL
      try {
        const row = await db.prepare("SELECT id FROM share_settings WHERE id = 1").first();
        if (row) {
          await db.batch(panoTableStatements(db));
          if (env && env.STORY_KV) env.STORY_KV.put(SCHEMA_KEY, "1").catch(() => {});
          return;
        }
      } catch (e) {
        /* 表不存在，继续建表 */
      }

      await db.batch([
        db.prepare(
          `CREATE TABLE IF NOT EXISTS share_photos (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             caption TEXT NOT NULL DEFAULT '',
             album TEXT NOT NULL DEFAULT '',
             orig_key TEXT NOT NULL,
             thumb_key TEXT NOT NULL,
             preview_key TEXT NOT NULL,
             size INTEGER NOT NULL DEFAULT 0,
             width INTEGER NOT NULL DEFAULT 0,
             height INTEGER NOT NULL DEFAULT 0,
             hash TEXT,
             exif TEXT,
             uploader TEXT NOT NULL DEFAULT '',
             format TEXT NOT NULL DEFAULT 'jpg',
             hidden INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL
           )`
        ),
        db.prepare(
          "CREATE UNIQUE INDEX IF NOT EXISTS share_photos_hash ON share_photos(hash)"
        ),
        db.prepare(
          "CREATE INDEX IF NOT EXISTS share_photos_album ON share_photos(album)"
        ),
        db.prepare(
          "CREATE INDEX IF NOT EXISTS share_photos_created ON share_photos(created_at)"
        ),
        db.prepare(
          `CREATE TABLE IF NOT EXISTS share_settings (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             title TEXT NOT NULL DEFAULT '103 · 照片分享',
             active INTEGER NOT NULL DEFAULT 1,
             expires_at INTEGER,
             quota_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_QUOTA},
             created_at INTEGER NOT NULL
           )`
        ),
        ...panoTableStatements(db),
      ]);
      // 老表补列：EXIF 相机信息、上传者、JPG/ARW 分类
      const ADD_COLS = [
        "exif TEXT",
        "uploader TEXT NOT NULL DEFAULT ''",
        "format TEXT NOT NULL DEFAULT 'jpg'",
      ];
      try {
        const info = await db.prepare("PRAGMA table_info(share_photos)").all();
        const have = new Set((info.results || []).map((c) => c.name));
        for (const ddl of ADD_COLS) {
          if (!have.has(ddl.split(" ")[0])) {
            await db.prepare("ALTER TABLE share_photos ADD COLUMN " + ddl).run();
          }
        }
      } catch (e) {
        // PRAGMA 不可用或并发下别的实例刚加过：逐条再试，重复列的错误忽略
        for (const ddl of ADD_COLS) {
          try {
            await db.prepare("ALTER TABLE share_photos ADD COLUMN " + ddl).run();
          } catch (e2) {
            /* 列已存在 */
          }
        }
      }
      const now = Date.now();
      await db
        .prepare(
          "INSERT OR IGNORE INTO share_settings (id, title, active, expires_at, quota_bytes, created_at) VALUES (1, ?, 1, ?, ?, ?)"
        )
        .bind("103 · 照片分享", now + DEFAULT_DAYS * 86400000, DEFAULT_QUOTA, now)
        .run();
      // 首次上线时默认额度误写成 20GiB，而 B2 免费额度只有 10GB，这里把旧默认值纠正掉
      await db
        .prepare("UPDATE share_settings SET quota_bytes = ? WHERE id = 1 AND quota_bytes = ?")
        .bind(DEFAULT_QUOTA, 20 * 1024 * 1024 * 1024)
        .run();

      if (env && env.STORY_KV) {
        env.STORY_KV.put(SCHEMA_KEY, "1").catch(() => {});
      }
    })().catch((e) => {
      schemaPromise = null;
      throw e;
    });
  }
  return schemaPromise;
}

export async function getSettings(db) {
  const row = await db.prepare("SELECT * FROM share_settings WHERE id = 1").first();
  if (!row) throw new Error("分享设置初始化失败");
  const now = Date.now();
  const expired = !row.active || (row.expires_at && now > Number(row.expires_at));
  return {
    title: row.title,
    active: !!row.active,
    expires_at: row.expires_at == null ? null : Number(row.expires_at),
    quota_bytes: Number(row.quota_bytes),
    created_at: Number(row.created_at),
    expired: !!expired,
    now,
  };
}

/* 照片 + 全景一起统计：bytes 只算照片，panoBytes 单独给，配额里两者相加 */
export async function shareStats(db) {
  const r = await db
    .prepare(
      "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, " +
        "COALESCE(SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END), 0) AS hidden FROM share_photos"
    )
    .first();
  let panoCount = 0;
  let panoBytes = 0;
  let panoHidden = 0;
  try {
    const pr = await db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, " +
          "COALESCE(SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END), 0) AS hidden FROM share_panos"
      )
      .first();
    panoCount = Number((pr && pr.count) || 0);
    panoBytes = Number((pr && pr.bytes) || 0);
    panoHidden = Number((pr && pr.hidden) || 0);
  } catch (e) {
    /* 老库尚未补建全景表时按 0 算 */
  }
  return {
    count: Number((r && r.count) || 0),
    bytes: Number((r && r.bytes) || 0),
    hidden: Number((r && r.hidden) || 0),
    panoCount,
    panoBytes,
    panoHidden,
  };
}

/* ---------------------------------------------------------- 图片 key */

export function extOfType(type) {
  return TYPES[String(type || "").toLowerCase()] || "";
}

export function keysOf(id, ext) {
  return {
    orig: KEY_PREFIX + id + "/orig." + ext,
    thumb: KEY_PREFIX + id + "/thumb.jpg",
    preview: KEY_PREFIX + id + "/preview.jpg",
  };
}

export function parseExif(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? o : null;
  } catch (e) {
    return null;
  }
}

/* 只收展示需要的字段，限长；GPS 之类的位置信息根本不接收 */
export function cleanExif(v) {
  if (!v || typeof v !== "object") return null;
  const limits = { camera: 80, lens: 80, focal: 20, aperture: 20, shutter: 20, iso: 12, shot_at: 40 };
  const out = {};
  for (const k of Object.keys(limits)) {
    const s = String(v[k] == null ? "" : v[k])
      .replace(/[\r\n\t]/g, " ")
      .trim()
      .slice(0, limits[k]);
    if (s) out[k] = s;
  }
  return Object.keys(out).length ? out : null;
}

export function publicPhoto(row) {
  return {
    id: row.id,
    name: row.name,
    caption: row.caption,
    album: row.album,
    size: Number(row.size),
    width: Number(row.width),
    height: Number(row.height),
    created_at: Number(row.created_at),
    exif: parseExif(row.exif),
    uploader: String(row.uploader || ""),
    format: row.format === "arw" ? "arw" : row.format === "tiff" ? "tiff" : "jpg",
    thumb: "/api/share/file?id=" + encodeURIComponent(row.id) + "&v=thumb",
    preview: "/api/share/file?id=" + encodeURIComponent(row.id) + "&v=preview",
    original: "/api/share/file?id=" + encodeURIComponent(row.id) + "&v=orig",
    // 下载走 Function 流式转发，自己写 Content-Disposition，不依赖 B2 的响应头覆盖
    download: "/api/share/file?id=" + encodeURIComponent(row.id) + "&v=orig&dl=1",
  };
}

/* ---------------------------------------------------------- 360° 全景 */

export function panoKeyOf(id) {
  return KEY_PREFIX + id + "/pano.pack";
}

export function parsePanoIndex(row) {
  try {
    const idx = JSON.parse(row && row.index_json ? row.index_json : "{}");
    return idx && typeof idx === "object" ? idx : null;
  } catch (e) {
    return null;
  }
}

export function publicPano(row) {
  const idx = parsePanoIndex(row);
  const levels = ((idx && Array.isArray(idx.levels) && idx.levels) || []).map((l) => ({
    w: Number(l.w) || 0,
    h: Number(l.h) || 0,
    cols: Number(l.cols) || 0,
    rows: Number(l.rows) || 0,
  }));
  return {
    id: row.id,
    name: row.name,
    caption: row.caption || "",
    width: Number(row.width) || 0,
    height: Number(row.height) || 0,
    size: Number(row.size) || 0,
    tileSize: Number(row.tile_size) || 1024,
    levels,
    uploader: String(row.uploader || ""),
    created_at: Number(row.created_at) || 0,
    cover: "/api/share/pano?id=" + encodeURIComponent(row.id) + "&v=cover",
  };
}

/* 校验并规范化浏览器切好的瓦片索引：
   { cover:[offset,length], levels:[{ w,h,cols,rows, tiles:[[offset,length],...] }] }
   所有偏移都必须落在 pack 的字节范围内，最高层尺寸必须等于原图尺寸 */
export function cleanPanoIndex(raw, size, tileSize, width, height) {
  const bad = (msg) => ({ ok: false, error: msg });
  if (!raw || typeof raw !== "object") return bad("缺少瓦片索引");
  if (!Number.isInteger(tileSize) || tileSize < 64 || tileSize > 2048) return bad("瓦片尺寸不合法");
  if (
    !Number.isInteger(width) || !Number.isInteger(height) ||
    width < 1 || height < 1 || width > 200000 || height > 200000
  ) {
    return bad("全景尺寸不合法");
  }
  const checkEntry = (e) =>
    Array.isArray(e) && e.length === 2 &&
    Number.isInteger(e[0]) && Number.isInteger(e[1]) &&
    e[0] >= 0 && e[1] > 0 && e[0] + e[1] <= size;
  if (!checkEntry(raw.cover)) return bad("封面索引不合法");
  const src = Array.isArray(raw.levels) ? raw.levels : [];
  if (!src.length || src.length > 12) return bad("分辨率层级数量不合法");
  let tilesTotal = 0;
  const levels = [];
  for (const lv of src) {
    if (!lv || typeof lv !== "object") return bad("层级数据不合法");
    const w = Number(lv.w);
    const h = Number(lv.h);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 200000 || h > 200000) {
      return bad("层级尺寸不合法");
    }
    const cols = Math.ceil(w / tileSize);
    const rows = Math.ceil(h / tileSize);
    if (Number(lv.cols) !== cols || Number(lv.rows) !== rows) return bad("瓦片网格不合法");
    const tiles = Array.isArray(lv.tiles) ? lv.tiles : [];
    if (tiles.length !== cols * rows) return bad("瓦片数量不合法");
    for (const t of tiles) {
      if (!checkEntry(t)) return bad("瓦片索引不合法");
    }
    tilesTotal += tiles.length;
    if (tilesTotal > MAX_PANO_TILES) return bad("瓦片数量过多");
    levels.push({ w, h, cols, rows, tiles: tiles.map((t) => [t[0], t[1]]) });
  }
  const top = levels[levels.length - 1];
  if (top.w !== width || top.h !== height) return bad("最高层尺寸与原图不一致");
  return {
    ok: true,
    index: { cover: [raw.cover[0], raw.cover[1]], levels },
    levels,
    tiles: tilesTotal,
  };
}

/* 下载时的文件名：ASCII 兜底 + RFC 5987 中文名，浏览器会优先用 filename* */
export function attachmentHeader(name) {
  const clean = String(name || "photo").replace(/["\\\r\n]/g, "").trim() || "photo";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  return (
    'attachment; filename="' +
    ascii +
    "\"; filename*=UTF-8''" +
    encodeURIComponent(clean)
  );
}

/* B2 配置读一次就缓存：公开页每张缩略图都会走这里，
   否则每次都要回 D1 读 4 条 settings。配置改了重启 isolate 后生效。 */
let b2Cache = null;

export async function b2Of(env) {
  if (b2Cache && b2Cache.ready) return b2Cache;
  const cfg = await b2Config(env, env.DB);
  if (cfg && cfg.ready) {
    b2Cache = cfg;
    return cfg;
  }
  return null;
}

/* B2 桶的真实占用。整桶列一遍要 1~10 次子请求，所以缓存 5 分钟：   - total：桶里所有对象的字节数（故事图片/视频、安装包、本分享都算）
   - other：除本分享原图以外的部分，用 total 减去抓取时的分享占用
   分享原图是实时值，other 是快照值，两者相加就是当前整桶估算 */
let usageCache = null;
const USAGE_TTL = 5 * 60 * 1000;
const USAGE_KV = "share_bucket_usage";

export async function bucketUsage(cfg, shareBytes, env) {
  const now = Date.now();
  if (usageCache && now - usageCache.at < USAGE_TTL) return usageCache;

  // 跨 isolate 也复用同一份快照，避免每次管理页请求都重新列 1 万个对象
  if (env && env.STORY_KV) {
    try {
      const s = await env.STORY_KV.get(USAGE_KV);
      if (s) {
        const cached = JSON.parse(s);
        if (cached && now - cached.at < USAGE_TTL) {
          usageCache = cached;
          return cached;
        }
      }
    } catch (e) {
      /* KV 不可用时继续实时统计 */
    }
  }

  try {
    const u = await s3Usage(cfg);
    const total = Number(u.bytes || 0);
    usageCache = {
      ok: true,
      at: now,
      total,
      objects: Number(u.objects || 0),
      truncated: !!u.truncated,
      other: Math.max(0, total - Number(shareBytes || 0)),
    };
  } catch (e) {
    // 列桶失败不能挡住上传：退回只按分享自身占用算
    usageCache = {
      ok: false,
      at: now,
      total: null,
      objects: 0,
      truncated: false,
      other: 0,
      error: e && e.message ? e.message : "列桶失败",
    };
  }

  if (env && env.STORY_KV && usageCache.ok) {
    env.STORY_KV.put(USAGE_KV, JSON.stringify(usageCache), { expirationTtl: 600 }).catch(() => {});
  }
  return usageCache;
}

/* 给管理页返回签名 URL：原图/缩略图/预览图都直传 B2。
   只签 host，浏览器可以自由带 Content-Type。 */
export async function signUploads(cfg, keys, expires) {
  const exp = expires || 3600;
  return {
    orig: await s3Presign(cfg, "PUT", keys.orig, exp),
    thumb: await s3Presign(cfg, "PUT", keys.thumb, exp),
    preview: await s3Presign(cfg, "PUT", keys.preview, exp),
  };
}

export async function objectExists(cfg, key) {
  // B2 刚合并完/刚写入时，HEAD 可能短暂 403；重试几次再判定不存在
  for (let i = 0; i < 3; i++) {
    try {
      if (await s3Head(cfg, key)) return true;
    } catch (e) {
      /* 继续重试 */
    }
    if (i < 2) await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/* 管理端中转上传用（B2 桶没配 CORS 时的兜底） */
export async function relayPut(cfg, key, bytes, contentType) {
  return s3Put(cfg, key, bytes, contentType);
}

export async function serveObject(env, key, range, contentType, cacheSeconds, disposition) {
  const cfg = await b2Of(env);
  if (!cfg) return fail("B2 未配置", 503);
  const res = await s3Get(cfg, key, range);
  if (!res.ok) {
    return new Response("图片不存在", { status: res.status === 404 ? 404 : 502 });
  }
  const h = new Headers({
    "content-type": res.headers.get("content-type") || contentType || "application/octet-stream",
    "cache-control":
      cacheSeconds === 0
        ? "no-store"
        : "public, max-age=" + (cacheSeconds || 86400) + ", immutable",
    "x-robots-tag": "noindex, nofollow",
  });
  if (disposition) h.set("content-disposition", disposition);
  ["content-length", "content-range", "accept-ranges", "etag", "last-modified"].forEach((k) => {
    const v = res.headers.get(k);
    if (v) h.set(k, v);
  });
  return new Response(res.body, { status: res.status, headers: h });
}

export async function listB2(cfg, prefix, maxKeys, token) {
  return s3List(cfg, prefix, maxKeys, token);
}

export async function deleteB2(cfg, key) {
  return s3Delete(cfg, key);
}

/* ---------------------------------------------------------- TIFF 金字塔索引
   索引里只有每层的尺寸、瓦片网格和两个数组的位置，没有瓦片数组本身，
   所以一个几 GB 的 TIFF 索引也只有几 KB，放 KV 正好。 */

const TIFF_PREFIX = "share_tiff:";

export async function putTiffMeta(env, id, meta) {
  if (!env || !env.STORY_KV) throw new Error("服务端未绑定 KV（STORY_KV），无法保存 TIFF 索引");
  await env.STORY_KV.put(TIFF_PREFIX + id, JSON.stringify(meta));
}

export async function getTiffMeta(env, id) {
  if (!env || !env.STORY_KV) return null;
  try {
    const s = await env.STORY_KV.get(TIFF_PREFIX + id);
    return s ? JSON.parse(s) : null;
  } catch (e) {
    return null;
  }
}

export async function deleteTiffMeta(env, id) {
  if (!env || !env.STORY_KV) return;
  try {
    await env.STORY_KV.delete(TIFF_PREFIX + id);
  } catch (e) {
    /* 忽略 */
  }
}
