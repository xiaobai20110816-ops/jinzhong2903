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
    "SELECT settings, timetable, layout, cache_ini, updated_at FROM desk_state_group WHERE group_name = ?"
  )
    .bind(name)
    .first()
    .catch(() => null);

  const identity = { kind: "group", id: name, name: name };
  if (!row) return json({ ok: true, identity: identity, cacheIni: null, state: null, updatedAt: 0 });

  return json({
    ok: true,
    identity: identity,
    cacheIni: row.cache_ini || null,
    state: {
      settings: parseJSON(row.settings),
      timetable: parseJSON(row.timetable),
      layout: parseJSON(row.layout),
    },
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
  try {
    cacheIni = iniOf(payload && payload.cacheIni);
    if (state && typeof state === "object") {
      settings = textOf(state.settings);
      timetable = textOf(state.timetable);
      layout = textOf(state.layout);
    }
  } catch (e) {
    return fail("数据格式不对或太大了");
  }

  if (cacheIni == null && settings == null && timetable == null && layout == null) {
    return fail("没有要保存的数据");
  }

  const now = Date.now();
  const client = String(request.headers.get("user-agent") || "").slice(0, 120);

  await env.DB.prepare(
    `INSERT INTO desk_state_group (group_name, settings, timetable, layout, cache_ini, updated_at, client)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_name) DO UPDATE SET
       settings = COALESCE(excluded.settings, desk_state_group.settings),
       timetable = COALESCE(excluded.timetable, desk_state_group.timetable),
       layout = COALESCE(excluded.layout, desk_state_group.layout),
       cache_ini = COALESCE(excluded.cache_ini, desk_state_group.cache_ini),
       updated_at = excluded.updated_at,
       client = excluded.client`
  )
    .bind(name, settings, timetable, layout, cacheIni, now, client)
    .run();

  return json({ ok: true, identity: { kind: "group", id: name, name: name }, updatedAt: now });
}
