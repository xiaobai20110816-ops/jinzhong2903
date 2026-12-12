/* ============================================================
   103 · 删除用户组(仅服主)
   DELETE /api/user-groups/:name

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
} from "../_utils.js";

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

  await env.DB.prepare("DELETE FROM user_group WHERE name = ?").bind(name).run();
  return json({ ok: true, name });
}
