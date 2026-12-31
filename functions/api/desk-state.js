/* ============================================================
   103 · 桌面数据（OptiDesk）
   GET /api/desk-state   取自己这个组上次存的课表 / 布局 / 设置
   PUT /api/desk-state   覆盖保存

   OptiDesk 只认用户组身份（c103_group）：数据存 desk_state_group，
   全组共用一行；个人账号（c103_session）不参与桌面数据的读写。
   OptiDesk 打开时拉一次、退出时推一次；运行期间只改本地缓存文件，
   所以这里不需要任何"实时"语义，一个组一行就够了。

   新版桌面端直接同步 data\cache.ini 的 v2 纯文本整份（cacheIni 字段）；
   settings / timetable / layout 三个 JSON 字段保留给旧版 Electron 兼容，
   两个字段可以只传其中一个，未传的按 COALESCE 保留原值。
   --init 还会上报这台电脑可用的、远程可连接的 IPv6（ipv6 字段，
   空串表示当前没有），优先同一 /64 下的稳定地址，以 Cloudflare 看到的
   cf-connecting-ip 为准核验。
   ============================================================ */

import { json, fail, notReady, ensureSchema, currentGroup } from "./_utils.js";

/* 单块数据的上限：课表也就二十几 KB，256 KB 足够，防止被塞垃圾 */
const MAX_FIELD = 256 * 1024;
const MAX_INI = 256 * 1024;

function parseJSON(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch (e) {
    return null;
  }
}

function textOf(value) {
  if (value == null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return null;
  if (text.length > MAX_FIELD) throw new Error("too large");
  /* 只接受合法 JSON：旧版桌面端读回来要能直接解析 */
  JSON.parse(text);
  return text;
}

function iniOf(value) {
  if (value == null) return null;
  if (typeof value !== "string") throw new Error("cacheIni must be string");
  const text = value.replace(/^\uFEFF/, "");
  if (!text.trim()) return null;
  if (text.length > MAX_INI) throw new Error("too large");
  /* 必须是类 INI 分区文本（docs/cache-format.md 的 v2 格式），别把 JSON 塞进来 */
  if (!/^\s*\[[^\[\]\r\n]+\]\s*$/m.test(text)) throw new Error("not ini");
  return text;
}

/* 严格解析 IPv6，返回 8 个 16 位整数；非全局单播（回环 / 本地链路 / ULA /
   文档地址 / 组播等）一律返回 null —— 这些地址远程连不进来，不能上报 */
function parseIPv6Words(raw) {
  const s = String(raw == null ? "" : raw).trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!s || s.length > 45 || s.indexOf(":::") >= 0 || !/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parts = left.concat(right);
  for (const p of parts) {
    if (p.length < 1 || p.length > 4 || !/^[0-9a-f]+$/.test(p)) return null;
  }
  if (halves.length === 1 && parts.length !== 8) return null;
  if (halves.length === 2 && parts.length >= 8) return null;
  const words = halves.length === 1
    ? left.map((h) => parseInt(h, 16))
    : left.concat(Array(8 - parts.length).fill(0), right).map((h) => parseInt(h, 16));
  /* 全局单播 2000::/3；排除 2001:db8::/32 文档地址 */
  if ((words[0] & 0xe000) !== 0x2000) return null;
  if (words[0] === 0x2001 && words[1] === 0x0db8) return null;
  return words;
}

function parseGlobalIPv6(raw) {
  const words = parseIPv6Words(raw);
  if (!words) return null;
  /* RFC 5952：最长的一段连续零组压缩成 ::（至少 2 组） */
  let bestStart = -1, bestLen = 0, start = -1, len = 0;
  for (let i = 0; i <= 8; i++) {
    if (i < 8 && words[i] === 0) {
      if (start < 0) start = i;
      len++;
    } else {
      if (start >= 0 && len > bestLen) { bestStart = start; bestLen = len; }
      start = -1; len = 0;
    }
  }
  if (bestLen < 2) return words.map((w) => w.toString(16)).join(":");
  const head = words.slice(0, bestStart).map((w) => w.toString(16)).join(":");
  const tail = words.slice(bestStart + bestLen).map((w) => w.toString(16)).join(":");
  return head + "::" + tail;
}

/* 同一 /64 前缀：同一台机器的临时地址与静态 / EUI-64 稳定地址通常共享这一段 */
function prefix64Of(raw) {
  const words = parseIPv6Words(raw);
  return words ? words.slice(0, 4).map((w) => w.toString(16)).join(":") : null;
}

/* 上报值：空串 = 清空当前 IPv6；非空必须是全局单播 IPv6；
   原样保留客户端写法（便于人读），校验用规范化形式 */
function ipv6Of(value) {
  if (value === null || value === undefined) return undefined; // 没传这个字段，保持原值
  if (typeof value !== "string") throw new Error("ipv6 must be string");
  const text = value.trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (!text) return "";
  if (text.length > 45 || !parseGlobalIPv6(text)) throw new Error("invalid ipv6");
  return text.toLowerCase();
}

function clientIpOf(request) {
  const raw = String(request.headers.get("cf-connecting-ip") || "").trim();
  return parseGlobalIPv6(raw);
}

/* 只认组身份：没有 c103_group 就当没登录 */
async function resolveGroup(request, env) {
  const group = await currentGroup(request, env);
  const name = group ? String(group.name || "").trim() : "";
  return name || null;
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const name = await resolveGroup(request, env);
  if (!name) return fail("请先用用户组登录", 401);

  const row = await env.DB.prepare(
    "SELECT settings, timetable, layout, cache_ini, ipv6, ipv6_updated_at, updated_at FROM desk_state_group WHERE group_name = ?"
  )
    .bind(name)
    .first()
    .catch(() => null);

  const identity = { kind: "group", id: name, name: name };
  const clientIp = clientIpOf(request);
  if (!row) {
    return json({
      ok: true,
      identity: identity,
      cacheIni: null,
      state: null,
      ipv6: "",
      ipv6UpdatedAt: 0,
      clientIp: clientIp || "",
      updatedAt: 0,
    });
  }

  return json({
    ok: true,
    identity: identity,
    cacheIni: row.cache_ini || null,
    state: {
      settings: parseJSON(row.settings),
      timetable: parseJSON(row.timetable),
      layout: parseJSON(row.layout),
    },
    ipv6: row.ipv6 || "",
    ipv6UpdatedAt: Number(row.ipv6_updated_at) || 0,
    clientIp: clientIp || "",
    updatedAt: Number(row.updated_at) || 0,
  });
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const name = await resolveGroup(request, env);
  if (!name) return fail("请先用用户组登录", 401);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的数据读不出来，请重试");
  }

  const state = payload && payload.state;
  let cacheIni;
  let settings;
  let timetable;
  let layout;
  let ipv6;
  try {
    cacheIni = iniOf(payload && payload.cacheIni);
    if (state && typeof state === "object") {
      settings = textOf(state.settings);
      timetable = textOf(state.timetable);
      layout = textOf(state.layout);
    }
    if (payload && Object.prototype.hasOwnProperty.call(payload, "ipv6")) {
      ipv6 = ipv6Of(payload.ipv6);
    }
  } catch (e) {
    return fail("数据格式不对或太大了");
  }

  if (cacheIni == null && settings == null && timetable == null && layout == null && ipv6 === undefined) {
    return fail("没有要保存的数据");
  }

  /* Cloudflare 看到的是 IPv6 时，上报值必须与它同属一个 /64 ——
     Windows 出站常走会轮换的临时地址，而报给网站的是同网段的稳定地址；
     同 /64 校验既允许这种选择，也挡住随手填一个连不回来的地址 */
  const seenIp = clientIpOf(request);
  if (seenIp && ipv6 && prefix64Of(ipv6) !== prefix64Of(seenIp)) {
    return fail("上报的 IPv6 不在当前连接地址的同一网段内");
  }

  const now = Date.now();
  const client = String(request.headers.get("user-agent") || "").slice(0, 120);
  const ipv6At = ipv6 === undefined ? null : now;

  await env.DB.prepare(
    `INSERT INTO desk_state_group (group_name, settings, timetable, layout, cache_ini, ipv6, ipv6_updated_at, updated_at, client)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_name) DO UPDATE SET
       settings = COALESCE(excluded.settings, desk_state_group.settings),
       timetable = COALESCE(excluded.timetable, desk_state_group.timetable),
       layout = COALESCE(excluded.layout, desk_state_group.layout),
       cache_ini = COALESCE(excluded.cache_ini, desk_state_group.cache_ini),
       ipv6 = COALESCE(excluded.ipv6, desk_state_group.ipv6),
       ipv6_updated_at = COALESCE(excluded.ipv6_updated_at, desk_state_group.ipv6_updated_at),
       updated_at = excluded.updated_at,
       client = excluded.client`
  )
    .bind(name, settings, timetable, layout, cacheIni, ipv6 ?? null, ipv6At, now, client)
    .run();

  return json({ ok: true, identity: { kind: "group", id: name, name: name }, ipv6: ipv6 ?? null, updatedAt: now });
}
