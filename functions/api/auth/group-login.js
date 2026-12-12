/* ============================================================
   103 · 用户组登录
   POST /api/auth/group-login  { group, password }
   成功下发 c103_group Cookie，之后可以用「组身份」同步桌面数据、下载安装包

   组密码由服主在 admin.html 的「用户组」里设置（只存加盐哈希）。
   服主 / 管理员 / AI 是身份组，不能拿来做组身份登录。
   ============================================================ */

import {
  fail,
  notReady,
  ensureSchema,
  jsonWith,
  hashPassword,
  randomHex,
  groupCookie,
  GROUP_SESSION_TTL_MS,
} from "../_utils.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的内容读不出来，请刷新页面重试");
  }

  const group = String(payload.group || payload.name || "").trim().toLowerCase();
  const password = String(payload.password || "");
  if (!group || !password) return fail("组名和组密码都要填");

  const row = await env.DB.prepare(
    "SELECT name, builtin, pass_hash, pass_salt FROM user_group WHERE name = ?"
  )
    .bind(group)
    .first();

  if (!row) return fail("没有这个用户组，刷新一下再试", 404);
  if (row.builtin) return fail("服主 / 管理员 / AI 是身份组，不能作为组身份登录", 403);
  if (!row.pass_hash || !row.pass_salt) return fail("这个用户组还没设置组密码，找服主设置一下", 403);

  if (row.pass_hash !== (await hashPassword(password, row.pass_salt))) {
    return fail("组名或组密码不对", 401);
  }

  const now = Date.now();
  const token = randomHex(32);
  await env.DB.prepare(
    "INSERT INTO group_sessions (token, group_name, created_at, expires_at) VALUES (?, ?, ?, ?)"
  )
    .bind(token, row.name, now, now + GROUP_SESSION_TTL_MS)
    .run();

  // 顺手清这个组已经过期的会话
  await env.DB.prepare("DELETE FROM group_sessions WHERE group_name = ? AND expires_at < ?")
    .bind(row.name, now)
    .run()
    .catch(() => {});

  return jsonWith(
    { ok: true, group: { name: row.name } },
    { "set-cookie": groupCookie(token, Math.floor(GROUP_SESSION_TTL_MS / 1000)) }
  );
}
