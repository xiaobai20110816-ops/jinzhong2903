/* ============================================================
   103 · 桌面数据（OptiDesk）
   GET /api/desk-state   取自己（或自己这个组）上次存的课表 / 布局 / 设置
   PUT /api/desk-state   覆盖保存

   OptiDesk 可以用两种身份登录：
   - 个人账号（c103_session）→ 数据存 desk_state，一个账号一行；
   - 用户组（c103_group）    → 数据存 desk_state_group，全组共用一行。
   个人身份优先，其次才是组身份。

   OptiDesk 打开时拉一次、退出时推一次；运行期间只改本地缓存文件，
   所以这里不需要任何"实时"语义，一个身份一行就够了。
   ============================================================ */

import { json, fail, notReady, ensureSchema, currentUser, currentGroup } from "./_utils.js";

/* 单块数据的上限：课表也就二十几 KB，256 KB 足够，防止被塞垃圾 */
const MAX_FIELD = 256 * 1024;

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
  /* 只接受合法 JSON：桌面端读回来要能直接解析 */
  JSON.parse(text);
  return text;
}

/* 认身份：个人账号在前，组身份在后；两个都没有就是没登录 */
async function resolveIdentity(request, env) {
  const me = await currentUser(request, env);
  if (me) return { kind: "user", id: me.id, name: me.username || "" };
  const group = await currentGroup(request, env);
  if (group) return { kind: "group", id: group.name, name: group.name };
  return null;
}

const TABLE_OF = { user: "desk_state", group: "desk_state_group" };
const COL_OF = { user: "user_id", group: "group_name" };

export async function onRequestGet({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const who = await resolveIdentity(request, env);
  if (!who) return fail("请先登录", 401);

  const table = TABLE_OF[who.kind];
  const col = COL_OF[who.kind];

  const row = await env.DB.prepare(
    `SELECT settings, timetable, layout, updated_at FROM ${table} WHERE ${col} = ?`
  )
    .bind(who.id)
    .first()
    .catch(() => null);

  if (!row) return json({ ok: true, identity: who, state: null, updatedAt: 0 });

  return json({
    ok: true,
    identity: who,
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

  const who = await resolveIdentity(request, env);
  if (!who) return fail("请先登录", 401);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的数据读不出来，请重试");
  }

  const state = payload && payload.state;
  if (!state || typeof state !== "object") return fail("没有要保存的数据");

  let settings;
  let timetable;
  let layout;
  try {
    settings = textOf(state.settings);
    timetable = textOf(state.timetable);
    layout = textOf(state.layout);
  } catch (e) {
    return fail("数据格式不对或太大了");
  }

  const table = TABLE_OF[who.kind];
  const col = COL_OF[who.kind];
  const now = Date.now();
  const client = String(request.headers.get("user-agent") || "").slice(0, 120);

  await env.DB.prepare(
    `INSERT INTO ${table} (${col}, settings, timetable, layout, updated_at, client)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(${col}) DO UPDATE SET
       settings = COALESCE(excluded.settings, ${table}.settings),
       timetable = COALESCE(excluded.timetable, ${table}.timetable),
       layout = COALESCE(excluded.layout, ${table}.layout),
       updated_at = excluded.updated_at,
       client = excluded.client`
  )
    .bind(who.id, settings, timetable, layout, now, client)
    .run();

  return json({ ok: true, identity: who, updatedAt: now });
}
