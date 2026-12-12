/* ============================================================
   103 · 用户组详情
   PUT    /api/user-groups/:name  设置 / 清空组密码（仅服主）
                                    body { password } ；空字符串 = 清除
   DELETE /api/user-groups/:name  删除用户组（仅服主）

   只删「空组」:组里没人、下面也没有子组才让删。
   内置身份组(服主 / 管理员 / AI)永远不删 —— 它们是账号的权限身份,
   删掉之后那一批人会直接变成普通成员,权限就凭空没了。
   ============================================================ */

import {
  json,
  fail,
  notReady,
  ensureSchema,
  currentUser,
  isOwner,
  rolesOf,
  hashPassword,
  randomHex,
} from "../_utils.js";

/* 组密码:6-64 位,只存 SHA-256(salt::password),和账号密码同款 */
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 64;

function nameOf(params) {
  const raw = String((params && params.name) || "");
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch (e) {
    name = raw;
  }
  return name.trim().toLowerCase();
}

export async function onRequestPut({ request, env, params }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  if (!isOwner(me)) return fail("只有服主能设置组密码", 403);

  const name = nameOf(params);
  if (!name) return fail("没说是哪个用户组");

  const row = await env.DB.prepare("SELECT name, builtin FROM user_group WHERE name = ?")
    .bind(name)
    .first();
  if (!row) return fail("没有这个用户组，刷新一下再试", 404);
  if (row.builtin) return fail("服主 / 管理员 / AI 是身份组，不能设置组密码");

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的内容读不出来，请刷新页面重试");
  }

  const password = String(payload.password == null ? "" : payload.password);

  /* 空密码 = 清掉组密码，同时把已经发出的组会话全部作废 */
  if (!password) {
    await env.DB.prepare("UPDATE user_group SET pass_hash = NULL, pass_salt = NULL WHERE name = ?")
      .bind(name)
      .run();
    await env.DB.prepare("DELETE FROM group_sessions WHERE group_name = ?").bind(name).run().catch(() => {});
    return json({ ok: true, name, has_password: false });
  }

  if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
    return fail(`组密码长度需在 ${MIN_PASSWORD}-${MAX_PASSWORD} 位之间`);
  }

  const salt = randomHex(16);
  const hash = await hashPassword(password, salt);
  await env.DB.prepare("UPDATE user_group SET pass_hash = ?, pass_salt = ? WHERE name = ?")
    .bind(hash, salt, name)
    .run();

  /* 改密码等于让旧会话失效：组密码是共享的，改了就当作换了锁 */
  await env.DB.prepare("DELETE FROM group_sessions WHERE group_name = ?").bind(name).run().catch(() => {});

  return json({ ok: true, name, has_password: true });
}

export async function onRequestDelete({ request, env, params }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  if (!isOwner(me)) return fail("只有服主能删除用户组", 403);

  const raw = String((params && params.name) || "");
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch (e) {
    name = raw;
  }
  name = name.trim().toLowerCase();
  if (!name) return fail("没说要删哪个用户组");

  const row = await env.DB.prepare("SELECT name, builtin FROM user_group WHERE name = ?")
    .bind(name)
    .first();
  if (!row) return fail("没有这个用户组，刷新一下再试", 404);
  if (row.builtin) return fail("服主 / 管理员 / AI 是内置身份组，不能删");

  const child = await env.DB.prepare("SELECT name FROM user_group WHERE parent = ? LIMIT 1")
    .bind(name)
    .first();
  if (child) return fail(`「${name}」下面还有子组「${child.name}」，先把子组处理掉`);

  const { results } = await env.DB.prepare("SELECT id, username, role FROM users")
    .all()
    .catch(() => ({ results: [] }));
  const insiders = (results || []).filter((u) => rolesOf(u.role).indexOf(name) !== -1);
  if (insiders.length) {
    const who = insiders.slice(0, 3).map((u) => u.username).join("、");
    const more = insiders.length > 3 ? ` 等 ${insiders.length} 人` : "";
    return fail(`「${name}」里还有 ${who}${more}，先把人移到别的组`, 409);
  }

  await env.DB.prepare("DELETE FROM group_sessions WHERE group_name = ?").bind(name).run().catch(() => {});
  await env.DB.prepare("DELETE FROM user_group WHERE name = ?").bind(name).run();
  return json({ ok: true, name });
}
