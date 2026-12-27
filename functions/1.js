/* ============================================================
   103 · 独立后台接口 /1
   ------------------------------------------------------------
   与站点主页完全无关的独立管理入口：

   - Agent：请求头 Authorization: Bearer <ADMIN_TOKEN>，走 JSON
   - 浏览器：打开 /1 输入 ADMIN_PASSWORD，拿到 HttpOnly Cookie 后用控制台

   能力：
   - D1：列表 / 表结构 / 分页读取 / 只读 SELECT / 新增 / 更新 / 删除
   - B2：列举 / 上传 / 下载 / 删除

   凭据只从 Cloudflare 环境变量读取，绝不写进代码仓库：
   - ADMIN_TOKEN     必填，agent 用的 Bearer Token，也作为登录密码的兜底
   - ADMIN_PASSWORD  可选，浏览器控制台登录密码；不填则用 ADMIN_TOKEN
   ============================================================ */

import { b2Config, s3Put, s3Get, s3Delete, s3List, s3Presign } from "./api/_b2.js";
import { currentUser, currentGroup, isStaff, ensureSchema } from "./api/_utils.js";

const COOKIE = "c103_admin";
const COOKIE_PATH = "/1";
const SESSION_MAX = 86400; // 24 小时
const MAX_UPLOAD = 25 * 1024 * 1024; // 单次上传上限

/* 桌面软件安装包：/1 首页按钮直接下载 */
const PACKAGE_KEY = "deploy/OptiDesk-Setup-1.0.2.exe";
const PACKAGE_NAME = "OptiDesk-Setup-1.0.2.exe";
const PACKAGE_VERSION = "1.0.2";
const PACKAGE_SIZE = 130988954; // 安装包字节数
const PACKAGE_URL = "https://jinzhong2903.me/1?op=download";

/* 第二款桌面软件：水豚桌宠，和 OptiDesk 放在首页同一处、走同一套准入 */
const PET_KEY = "deploy/CapybaraPetSetup.exe";
const PET_NAME = "CapybaraPetSetup.exe";
const PET_SIZE = 62976;
const PET_URL = "https://jinzhong2903.me/1?op=pet";

const NO_STORE = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

const enc = new TextEncoder();

/* ---------------------------------------------------------- 基础响应 */

function out(data, status = 200, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...NO_STORE,
      ...(headers || {}),
    },
  });
}

function err(message, status = 400) {
  return out({ ok: false, error: message }, status);
}

function html(body, headers, status = 200) {
  return new Response(body, {
    status: status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...NO_STORE,
      ...(headers || {}),
    },
  });
}

function clamp(n, a, b) {
  n = parseInt(n, 10);
  return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function safeEq(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------------------------------------------------------- 认证 */

function tokenOf(env) {
  return String((env && env.ADMIN_TOKEN) || "").trim();
}

function passwordOf(env) {
  return String((env && env.ADMIN_PASSWORD) || "").trim() || tokenOf(env);
}

/* ---------------------------------------------------------- 密码校验
   env.ADMIN_PASSWORD 是权威来源。若线上变量值与预期不一致，可用
   password.set 在 D1 里放一个覆盖，值为「env 指纹:密码哈希」。
   一旦 env 变量发生变化，指纹对不上，覆盖会自动作废 —— 改 env
   并重新部署即可重新掌握密码，不会残留两个长期有效的密码。 */

const PW_KEY = "admin_password_sha256";

async function hashPassword(pw) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode("c103-admin-pw:" + String(pw)));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function dbPasswordOverride(env) {
  if (!env || !env.DB) return null;
  try {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(PW_KEY).first();
    if (!r || !r.value) return null;
    const parts = String(r.value).split(":");
    return parts.length === 2
      ? { env: parts[0], hash: parts[1] }
      : { env: "", hash: parts[0] }; // 兼容旧的纯哈希格式
  } catch (e) {
    return null;
  }
}

async function clearDbPassword(env) {
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(PW_KEY).run();
  } catch (e) {
    /* 表不存在或 D1 不可用时忽略 */
  }
}

async function verifyPassword(pw, env) {
  const envPw = passwordOf(env);
  const envHash = await hashPassword(envPw);
  const ov = await dbPasswordOverride(env);

  // env 已经换过：旧的 D1 覆盖立即作废
  if (ov && ov.env && ov.env !== envHash) {
    await clearDbPassword(env);
    return !!envPw && safeEq(pw, envPw);
  }
  if (envPw && safeEq(pw, envPw)) return true;
  if (ov && ov.hash) return safeEq(ov.hash, await hashPassword(pw));
  return false;
}

async function sessionOf(token) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode("c103-admin:" + token));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

function getCookie(request, name) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}

async function authed(request, env) {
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

function cookieSet(v) {
  return COOKIE + "=" + v + "; Path=" + COOKIE_PATH + "; HttpOnly; Secure; SameSite=Strict; Max-Age=" + SESSION_MAX;
}

function cookieClear() {
  return COOKIE + "=; Path=" + COOKIE_PATH + "; HttpOnly; Secure; SameSite=Strict; Max-Age=0";
}

/* ---------------------------------------------------------- D1 辅助 */

async function tableNames(db) {
  const r = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  return (r.results || []).map((x) => x.name);
}

async function columnInfo(db, table) {
  const safe = String(table).replace(/"/g, '""');
  const r = await db.prepare('PRAGMA table_info("' + safe + '")').all();
  return r.results || [];
}

async function requireTable(db, table) {
  const name = String(table || "").trim();
  const all = await tableNames(db);
  if (!name || !all.includes(name)) throw new Error("没有这张表: " + (name || "(空)"));
  return name;
}

async function requireColumns(db, table, cols) {
  const names = (await columnInfo(db, table)).map((c) => c.name);
  const bad = (cols || []).filter((c) => !names.includes(c));
  if (bad.length) throw new Error("字段不存在: " + bad.join(", "));
  return names;
}

function buildWhere(where, cols) {
  if (where == null) return { sql: "", params: [] };
  if (!Array.isArray(where)) throw new Error("where 必须是数组");
  const parts = [];
  const params = [];
  for (const w of where) {
    if (!w || typeof w !== "object") throw new Error("where 项格式不对");
    const col = String(w.col || "");
    if (!cols.includes(col)) throw new Error("where 字段不存在: " + col);
    const op = String(w.op || "=").toLowerCase();
    if (op === "in") {
      if (!Array.isArray(w.value) || !w.value.length) throw new Error("in 需要非空数组");
      parts.push('"' + col + '" IN (' + w.value.map(() => "?").join(",") + ")");
      params.push(...w.value);
    } else if (op === "is null" || op === "is not null") {
      parts.push('"' + col + '" ' + op.toUpperCase());
    } else if (["=", "!=", ">", "<", ">=", "<=", "like"].includes(op)) {
      parts.push('"' + col + '" ' + (op === "like" ? "LIKE" : op) + " ?");
      params.push(w.value);
    } else {
      throw new Error("不支持的 where 运算符: " + op);
    }
  }
  if (!parts.length) return { sql: "", params: [] };
  return { sql: " WHERE " + parts.join(" AND "), params };
}

/* ---------------------------------------------------------- B2 辅助 */

async function b2Ready(env) {
  const cfg = await b2Config(env, env.DB || null);
  if (!cfg.ready) throw new Error("B2 未配置完整（keyID / applicationKey / endpoint / bucket）");
  return cfg;
}

/* ---------------------------------------------------------- 操作分发 */

/* 安装包下载的准入：实名同学（站点登录）、用户组身份（组密码登录）
   或持有 /1 密码（管理 Cookie / Bearer）。
   「实名」按站点口径：verified=1，管理员和服主即便没走实名审核也放行。 */
async function canDownloadPackage(request, env) {
  const a = await authed(request, env);
  if (a.ok) return true;
  if (!env || !env.DB) return false;
  try {
    await ensureSchema(env.DB);
    const me = await currentUser(request, env);
    if (me && (me.verified || isStaff(me))) return true;
    /* 组身份：组密码由服主设置，能登录就说明有资格拿安装包 */
    const group = await currentGroup(request, env);
    return !!group;
  } catch (e) {
    return false;
  }
}

/* 被拦下来时：浏览器给个能点的页面，软件里给 JSON（installFlow 只认状态码） */
function downloadDenied(request) {
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (accept.indexOf("text/html") < 0) {
    return err("安装包只对实名同学和用户组开放，请先登录或找服主要组密码", 403);
  }
  return html(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>需要登录 · OptiDesk</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#e6ebf5;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{width:min(92vw,380px);padding:26px;border-radius:16px;background:#141a26;border:1px solid #263043;text-align:center}
h1{margin:0 0 10px;font-size:17px}p{margin:0 0 18px;color:#8b95a8;font-size:13px}
a{display:inline-block;margin:0 4px;padding:10px 16px;border-radius:10px;background:#3b6ef5;color:#fff;text-decoration:none;font-size:13px}
a.ghost{background:#24314a;color:#cdd6e6}
</style></head><body>
<div class="card">
<h1>安装包需要登录后下载</h1>
<p>用完成实名的站内账号登录，或者用服主给的「用户组 + 组密码」登录。<br>OptiDesk 里只能用「用户组 + 组密码」登录和更新。</p>
<a href="/account.html">去登录 / 实名</a>
<a class="ghost" href="/1">用 /1 密码登录</a>
</div></body></html>`, null, 403);
}

const HELP = [
  "GET  /1                         浏览器登录 / 控制台；带 ?op= 时走只读接口",
  "POST /1  JSON {op,...}          所有写操作与 D1 操作",
  "PUT  /1?op=b2.put&key=...       原始二进制上传（body = 文件）",
  "DELETE /1?op=b2.delete&key=...  删除 B2 对象",
  "",
  "D1：tables | schema{table} | list{table,where?,limit?,offset?,orderBy?,order?}",
  "    query{sql,params?} | insert{table,values} | update{table,values,where} | delete{table,where|all:true}",
  "密码：password.set{password} | password.clear | password.status",
  "B2：b2.list{prefix?,maxKeys?,token?} | b2.download?key= | b2.put | b2.delete{key}",
  "    b2.presign{method,key,expires?} 生成直传/直下 URL；download / launcher 下载安装包（实名同学 / 用户组 / /1 登录可用）",
].join("\n");

async function handleOp(op, p, env, request) {
  const db = env.DB || null;

  if (op === "help") {
    return out({ ok: true, auth: "Authorization: Bearer <ADMIN_TOKEN>", ops: HELP });
  }

  /* ---------------- B2 ---------------- */
  if (op === "download" || op === "launcher") {
    // 只给实名同学或持有 /1 密码的人；latest 仍然公开，方便已装的软件查版本
    if (!(await canDownloadPackage(request, env))) return downloadDenied(request);
    const cfg = await b2Ready(env);
    const url = await s3Presign(cfg, "GET", PACKAGE_KEY, 900, PACKAGE_NAME);
    return new Response(null, {
      status: 302,
      headers: { location: url, ...NO_STORE },
    });
  }

  /* 桌宠安装包：准入规则与 OptiDesk 完全一致（实名同学 / 用户组 / 服主） */
  if (op === "pet") {
    if (!(await canDownloadPackage(request, env))) return downloadDenied(request);
    const cfg = await b2Ready(env);
    const url = await s3Presign(cfg, "GET", PET_KEY, 900, PET_NAME);
    return new Response(null, {
      status: 302,
      headers: { location: url, ...NO_STORE },
    });
  }

  /* 软件检查更新：公开只读接口，不需要认证 */
  if (op === "latest") {
    return out({
      ok: true,
      version: PACKAGE_VERSION,
      name: PACKAGE_NAME,
      size: PACKAGE_SIZE,
      url: PACKAGE_URL,
    });
  }

  if (op === "b2.presign") {
    const method = String(p.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "PUT") return err("method 只支持 GET / PUT");
    const key = String(p.key || "").trim();
    if (!key) return err("缺少 key");
    const cfg = await b2Ready(env);
    const url = await s3Presign(cfg, method, key, p.expires || 900, p.filename || "");
    return out({ ok: true, method: method, key: key, url: url });
  }

  if (op === "b2.list") {
    const cfg = await b2Ready(env);
    const r = await s3List(cfg, String(p.prefix || ""), clamp(p.maxKeys || 200, 1, 1000), String(p.token || ""));
    return out({ ok: true, prefix: String(p.prefix || ""), ...r });
  }

  if (op === "b2.delete") {
    const key = String(p.key || "").trim();
    if (!key) return err("缺少 key");
    const cfg = await b2Ready(env);
    await s3Delete(cfg, key);
    return out({ ok: true, key });
  }

  if (op === "b2.download") {
    const key = String(p.key || "").trim();
    if (!key) return err("缺少 key");
    const cfg = await b2Ready(env);
    const res = await s3Get(cfg, key, request.headers.get("range") || null);
    if (!res.ok) return err("B2 返回 HTTP " + res.status, res.status);
    const h = new Headers(NO_STORE);
    ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"].forEach((k) => {
      const v = res.headers.get(k);
      if (v) h.set(k, v);
    });
    if (!h.get("content-type")) h.set("content-type", "application/octet-stream");
    return new Response(res.body, { status: res.status, headers: h });
  }

  /* ---------------- D1 ---------------- */
  if (!db) return err("未绑定 D1（env.DB）", 503);

  if (op === "password.status") {
    return out({
      ok: true,
      envConfigured: !!String((env && env.ADMIN_PASSWORD) || "").trim(),
      dbOverride: !!(await dbPasswordOverride(env)),
    });
  }

  if (op === "password.set") {
    const pw = String(p.password || "");
    if (pw.length < 6 || pw.length > 200) return err("密码长度需在 6-200 之间");
    const value = (await hashPassword(passwordOf(env))) + ":" + (await hashPassword(pw));
    await db
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      )
      .bind(PW_KEY, value, Date.now())
      .run();
    return out({ ok: true, updated: true });
  }

  if (op === "password.clear") {
    await clearDbPassword(env);
    return out({ ok: true, cleared: true });
  }

  if (op === "tables") {
    const names = await tableNames(db);
    const rows = [];
    for (const n of names) {
      try {
        const r = await db.prepare('SELECT COUNT(*) AS c FROM "' + n + '"').first();
        rows.push({ table: n, rows: r ? r.c : null });
      } catch (e) {
        rows.push({ table: n, rows: null });
      }
    }
    return out({ ok: true, tables: rows });
  }

  if (op === "schema") {
    const table = await requireTable(db, p.table);
    return out({ ok: true, table, columns: await columnInfo(db, table) });
  }

  if (op === "list") {
    const table = await requireTable(db, p.table);
    const cols = (await columnInfo(db, table)).map((c) => c.name);
    const where = buildWhere(p.where, cols);
    let sql = 'SELECT * FROM "' + table + '"' + where.sql;
    if (p.orderBy) {
      const ob = String(p.orderBy);
      if (!cols.includes(ob)) return err("orderBy 字段不存在: " + ob);
      sql += ' ORDER BY "' + ob + '" ' + (String(p.order || "asc").toLowerCase() === "desc" ? "DESC" : "ASC");
    }
    const limit = clamp(p.limit || 50, 1, 500);
    const offset = clamp(p.offset || 0, 0, 1e9);
    sql += " LIMIT ? OFFSET ?";
    const r = await db.prepare(sql).bind(...where.params, limit, offset).all();
    return out({ ok: true, table, limit, offset, rows: r.results || [] });
  }

  if (op === "query") {
    const sql = String(p.sql || "").trim();
    if (!sql) return err("缺少 sql");
    if (!/^(select|with)\b/i.test(sql)) return err("query 只允许 SELECT / WITH");
    if (/\b(insert|update|delete|replace|drop|alter|create|attach|detach|pragma|vacuum|reindex|trigger)\b/i.test(sql))
      return err("query 只允许只读查询");
    if (sql.replace(/;\s*$/, "").includes(";")) return err("只允许单条语句");
    const params = Array.isArray(p.params) ? p.params : [];
    const r = await db.prepare(sql).bind(...params).all();
    return out({ ok: true, rows: r.results || [], meta: r.meta || {} });
  }

  if (op === "insert") {
    const table = await requireTable(db, p.table);
    const values = p.values;
    if (!values || typeof values !== "object" || Array.isArray(values)) return err("values 必须是对象");
    const keys = Object.keys(values);
    if (!keys.length) return err("values 不能为空");
    await requireColumns(db, table, keys);
    const sql =
      'INSERT INTO "' + table + '" (' + keys.map((k) => '"' + k + '"').join(",") + ") VALUES (" +
      keys.map(() => "?").join(",") + ")";
    const r = await db.prepare(sql).bind(...keys.map((k) => values[k])).run();
    return out({ ok: true, table, meta: r.meta || {} });
  }

  if (op === "update") {
    const table = await requireTable(db, p.table);
    const values = p.values;
    if (!values || typeof values !== "object" || Array.isArray(values)) return err("values 必须是对象");
    const keys = Object.keys(values);
    if (!keys.length) return err("values 不能为空");
    const cols = await requireColumns(db, table, keys);
    const where = buildWhere(p.where, cols);
    if (!where.sql) return err("update 必须带 where，避免整表被改");
    const sql = 'UPDATE "' + table + '" SET ' + keys.map((k) => '"' + k + '"=?').join(",") + where.sql;
    const r = await db.prepare(sql).bind(...keys.map((k) => values[k]), ...where.params).run();
    return out({ ok: true, table, meta: r.meta || {} });
  }

  if (op === "delete") {
    const table = await requireTable(db, p.table);
    const cols = (await columnInfo(db, table)).map((c) => c.name);
    const where = buildWhere(p.where, cols);
    if (!where.sql && p.all !== true) return err("delete 必须带 where；确实要清空整表请传 all:true");
    const sql = 'DELETE FROM "' + table + '"' + where.sql;
    const r = await db.prepare(sql).bind(...where.params).run();
    return out({ ok: true, table, meta: r.meta || {} });
  }

  return err("未知操作: " + op);
}

/* ---------------------------------------------------------- 上传 */

async function handleUpload(request, env, key) {
  const k = String(key || "").trim();
  if (!k) return err("缺少 key");
  if (k.length > 512 || k.includes("..") || k.startsWith("/")) return err("key 不合法");
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length) return err("文件为空");
  if (buf.length > MAX_UPLOAD) return err("单次上传不能超过 25MB");
  const cfg = await b2Ready(env);
  await s3Put(cfg, k, buf, request.headers.get("content-type") || "application/octet-stream");
  return out({ ok: true, key: k, size: buf.length });
}

/* ---------------------------------------------------------- 路由 */

function queryParams(url) {
  const q = url.searchParams;
  let where = [];
  let params = [];
  try { where = q.get("where") ? JSON.parse(q.get("where")) : []; } catch (e) { where = []; }
  try { params = q.get("params") ? JSON.parse(q.get("params")) : []; } catch (e) { params = []; }
  return {
    table: q.get("table") || "",
    key: q.get("key") || "",
    prefix: q.get("prefix") || "",
    token: q.get("token") || "",
    sql: q.get("sql") || "",
    where,
    params,
    limit: q.get("limit"),
    offset: q.get("offset"),
    orderBy: q.get("orderBy"),
    order: q.get("order"),
    maxKeys: q.get("maxKeys"),
    all: q.get("all") === "true",
  };
}

async function handleLogin(form, env) {
  const token = tokenOf(env);
  if (!token) return html(loginPage("服务端还没配置 ADMIN_TOKEN"));
  const pw = String(form.get("password") || "");
  if (!(await verifyPassword(pw, env))) return html(loginPage("密码不对"));
  return html(consolePage(), { "set-cookie": cookieSet(await sessionOf(token)) });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (url.searchParams.get("logout")) {
    return html(loginPage("已退出"), { "set-cookie": cookieClear() });
  }

  const op = url.searchParams.get("op");
  if (op === "latest" || op === "download" || op === "launcher" || op === "pet") {
    try {
      return await handleOp(op, queryParams(url), env, request);
    } catch (e) {
      return err(e && e.message ? e.message : String(e));
    }
  }
  if (op) {
    const a = await authed(request, env);
    if (!a.ok) return err(a.error, a.status || 401);
    try {
      return await handleOp(op, queryParams(url), env, request);
    } catch (e) {
      return err(e && e.message ? e.message : String(e));
    }
  }

  const a = await authed(request, env);
  if (a.ok) return html(consolePage());
  return html(loginPage(url.searchParams.get("err") || ""));
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const ct = (request.headers.get("content-type") || "").toLowerCase();

  if (url.searchParams.get("op") === "b2.put") {
    const a = await authed(request, env);
    if (!a.ok) return err(a.error, a.status || 401);
    try {
      return await handleUpload(request, env, url.searchParams.get("key"));
    } catch (e) {
      return err(e && e.message ? e.message : String(e));
    }
  }

  if (ct.includes("application/json")) {
    const a = await authed(request, env);
    if (!a.ok) return err(a.error, a.status || 401);
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return err("JSON 解析失败");
    }
    const op = String(body.op || "").trim();
    if (!op) return err("缺少 op");
    try {
      return await handleOp(op, body, env, request);
    } catch (e) {
      return err(e && e.message ? e.message : String(e));
    }
  }

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return err("表单解析失败");
  }
  if (String(form.get("action") || "") === "login") return handleLogin(form, env);
  return err("不支持的请求格式");
}

export async function onRequestPut(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (url.searchParams.get("op") !== "b2.put") return err("PUT 只支持 op=b2.put", 405);
  const a = await authed(request, env);
  if (!a.ok) return err(a.error, a.status || 401);
  try {
    return await handleUpload(request, env, url.searchParams.get("key"));
  } catch (e) {
    return err(e && e.message ? e.message : String(e));
  }
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const a = await authed(request, env);
  if (!a.ok) return err(a.error, a.status || 401);
  const key = url.searchParams.get("key") || "";
  if (!key) return err("缺少 key");
  try {
    return await handleOp("b2.delete", { key }, env, request);
  } catch (e) {
    return err(e && e.message ? e.message : String(e));
  }
}

/* ---------------------------------------------------------- 页面 */

function loginPage(msg) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>103 后台</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#e6ebf5;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{width:min(92vw,340px);padding:26px;border-radius:16px;background:#141a26;border:1px solid #263043;box-shadow:0 18px 50px rgba(0,0,0,.45)}
h1{margin:0 0 6px;font-size:18px;letter-spacing:1px}
.sub{margin:0 0 16px;color:#8b95a8;font-size:12px}
.err{min-height:18px;margin-bottom:10px;color:#ff7b72;font-size:12px}
input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #2c374b;background:#0e1320;color:#e6ebf5;outline:none}
input:focus{border-color:#4b6bb5}
button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:10px;background:#3b6ef5;color:#fff;font-weight:600;cursor:pointer}
button:hover{background:#4d7bff}
.tip{margin:14px 0 0;color:#66708a;font-size:11px;line-height:1.6}
</style></head><body>
<form class="card" method="post" action="/1">
<input type="hidden" name="action" value="login">
<h1>103 后台</h1><p class="sub">独立管理入口 · /1</p>
<div class="err">${esc(msg)}</div>
<input type="password" name="password" placeholder="输入密码" autofocus autocomplete="current-password">
<button type="submit">进入</button>
<p class="tip">Agent：请求头 <code>Authorization: Bearer &lt;TOKEN&gt;</code>，接口返回 JSON。</p>
</form></body></html>`;
}

function consolePage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>103 后台 · /1</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b0f17;color:#e6ebf5;font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;align-items:center;gap:10px;padding:14px 20px;border-bottom:1px solid #1e2635;position:sticky;top:0;background:#0b0f17;z-index:2}
header b{font-size:16px;letter-spacing:1px}header .tag{color:#7d879c;font-size:12px}header a{margin-left:auto;color:#8fb0ff;text-decoration:none;font-size:13px}
main{max-width:1100px;margin:0 auto;padding:18px 20px 60px;display:grid;gap:18px}
section{background:#111725;border:1px solid #1f2735;border-radius:14px;padding:16px}
h2{margin:0 0 12px;font-size:15px;color:#cdd6e6}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center}
select,input,textarea{background:#0d1320;color:#e6ebf5;border:1px solid #2a3548;border-radius:9px;padding:9px 10px;font:inherit;outline:none}
input:focus,textarea:focus,select:focus{border-color:#4b6bb5}
textarea{width:100%;min-height:74px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
button{background:#24314a;color:#e6ebf5;border:1px solid #33425c;border-radius:9px;padding:9px 13px;font:inherit;cursor:pointer}
button:hover{background:#2d3d5c}
button.pri{background:#3b6ef5;border-color:#3b6ef5}
button.pri:hover{background:#4d7bff}
button.danger{background:#3a1f27;border-color:#613042;color:#ff9a9a}
pre{margin:10px 0 0;padding:12px;background:#0a0f19;border:1px solid #1c2433;border-radius:10px;max-height:360px;overflow:auto;font:12.5px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all;color:#b9c5da}
.list{margin-top:10px;border-top:1px solid #1c2433}
.item{display:flex;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid #171f2d;font-size:12.5px}
.item .k{flex:1;word-break:break-all}.item .s{color:#7d879c}
.item a{color:#8fb0ff;text-decoration:none}
.item button{padding:4px 8px;font-size:12px}
</style></head><body>
<header><b>103 后台</b><span class="tag">/1</span><a href="/share-admin" style="margin-left:auto;color:#8fb0ff;text-decoration:none;font-size:13px">照片分享</a><a href="/1?logout=1" style="margin-left:14px;color:#8fb0ff;text-decoration:none;font-size:13px">退出</a></header>
<main>
<section>
<h2>OptiDesk 安装包</h2>
<div class="row">
<a href="/1?op=download"><button class="pri">下载 OptiDesk 安装包</button></a>
<span style="color:#7d879c;font-size:12px">Windows 安装版 · 动态壁纸 + 控制台 · 安装时自动清理旧版 103 桌面壁纸 / 103 启动器</span>
</div>
</section>
<section>
<h2>D1 数据库</h2>
<div class="row">
<select id="table" style="min-width:180px"></select>
<button onclick="refreshTables()">刷新表</button>
<button onclick="showSchema()">表结构</button>
</div>
<div class="row">
<input id="where" placeholder='where JSON，如 [{"col":"id","op":"=","value":1}]' style="flex:1;min-width:240px">
<input id="limit" value="50" style="width:84px">
<button onclick="listRows()">读取</button>
</div>
<textarea id="editor" placeholder='写入 JSON，如 {"title":"x"}；更新/删除用上面的 where'></textarea>
<div class="row" style="margin-top:10px">
<button class="pri" onclick="insertRow()">新增</button>
<button onclick="updateRow()">更新</button>
<button class="danger" onclick="deleteRow()">删除</button>
</div>
<div class="row">
<input id="sql" placeholder="SELECT * FROM posts LIMIT 10" style="flex:1;min-width:240px">
<button onclick="runQuery()">执行查询</button>
</div>
<pre id="dbOut">就绪</pre>
</section>
<section>
<h2>B2 对象存储</h2>
<div class="row">
<input id="prefix" placeholder="前缀，如 img/ 或 video/" style="flex:1;min-width:200px">
<button onclick="b2List()">列出</button>
</div>
<div class="row">
<input id="b2key" placeholder="对象 key，如 img/xxx.jpg" style="flex:1;min-width:220px">
<input id="b2file" type="file">
<button class="pri" onclick="b2Upload()">上传</button>
</div>
<div id="b2List" class="list"></div>
<pre id="b2Out">就绪</pre>
</section>
</main>
<script>
function $(id){return document.getElementById(id);}
function dump(id,o){$(id).textContent=typeof o==='string'?o:JSON.stringify(o,null,2);}
async function api(op,p){
  var r=await fetch('/1',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({op:op},p||{}))});
  var j=await r.json().catch(function(){return {ok:false,error:'HTTP '+r.status};});
  return j;
}
function tableName(){return $('table').value;}
async function refreshTables(){
  var j=await api('tables');
  if(!j.ok){dump('dbOut',j);return;}
  var sel=$('table');sel.innerHTML='';
  j.tables.forEach(function(t){
    var o=document.createElement('option');
    o.value=t.table;o.textContent=t.table+'  ('+(t.rows==null?'?':t.rows)+')';
    sel.appendChild(o);
  });
  dump('dbOut',j);
}
function parseJSON(id,fallback){
  var v=$(id).value.trim();
  if(!v)return fallback;
  try{return JSON.parse(v);}catch(e){throw new Error('JSON 解析失败：'+e.message);}
}
async function showSchema(){dump('dbOut',await api('schema',{table:tableName()}));}
async function listRows(){
  dump('dbOut',await api('list',{table:tableName(),where:parseJSON('where',[]),limit:parseInt($('limit').value,10)||50}));
}
async function insertRow(){dump('dbOut',await api('insert',{table:tableName(),values:parseJSON('editor',{})}));}
async function updateRow(){
  dump('dbOut',await api('update',{table:tableName(),values:parseJSON('editor',{}),where:parseJSON('where',[])}));
}
async function deleteRow(){
  if(!confirm('确认删除匹配 where 的行？'))return;
  dump('dbOut',await api('delete',{table:tableName(),where:parseJSON('where',[])}));
}
async function runQuery(){dump('dbOut',await api('query',{sql:$('sql').value}));}
async function b2List(){
  var j=await api('b2.list',{prefix:$('prefix').value,maxKeys:200});
  var box=$('b2List');box.innerHTML='';
  if(!j.ok){dump('b2Out',j);return;}
  j.items.forEach(function(it){
    var row=document.createElement('div');row.className='item';
    var k=document.createElement('div');k.className='k';k.textContent=it.key;
    var s=document.createElement('div');s.className='s';s.textContent=(it.size/1024).toFixed(1)+' KB';
    var a=document.createElement('a');a.href='/1?op=b2.download&key='+encodeURIComponent(it.key);a.textContent='下载';
    var d=document.createElement('button');d.className='danger';d.textContent='删除';
    d.onclick=function(){b2Delete(it.key);};
    row.appendChild(k);row.appendChild(s);row.appendChild(a);row.appendChild(d);box.appendChild(row);
  });
  dump('b2Out',{ok:true,count:j.items.length,truncated:j.truncated,next:j.next});
}
async function b2Delete(key){
  if(!confirm('删除 '+key+' ？'))return;
  var j=await api('b2.delete',{key:key});dump('b2Out',j);if(j.ok)b2List();
}
async function b2Upload(){
  var f=$('b2file').files[0];
  if(!f){alert('先选文件');return;}
  var key=$('b2key').value.trim()||('misc/'+Date.now()+'-'+f.name);
  var r=await fetch('/1?op=b2.put&key='+encodeURIComponent(key),{method:'PUT',headers:{'content-type':f.type||'application/octet-stream'},body:f});
  var j=await r.json().catch(function(){return {ok:false,error:'HTTP '+r.status};});
  dump('b2Out',j);if(j.ok)b2List();
}
refreshTables();
</script></body></html>`;
}
