/* ============================================================
   103 纪事 · 我是谁
   GET /api/auth/me   返回当前登录身份
   - user: 网站个人账号，没登录就 null（前端据此决定导航栏和发帖框）
   - group: OptiDesk 用户组身份（c103_group），没登录就 null
   - managerGroups: 当前个人账号 id 在 user_group.managers 中登记的组名，供教师端核验权限
   - identity: 统一的当前身份，方便桌面端恢复登录态；个人优先，其次组身份
   ============================================================ */

import { json, ensureSchema, currentUser, currentGroup, notReady, recordView, managerGroupsOf } from "../_utils.js";

export async function onRequestGet({ request, env, waitUntil }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const user = await currentUser(request, env);
  const group = await currentGroup(request, env);
  // 页面浏览统计顺便在这记一笔:前端会带上 ?p=当前路径。
  // 丢给 waitUntil 后台执行,不占用这次请求的时间
  recordView(env, request, user, waitUntil);
  return json({
    ok: true,
    user,
    managerGroups: user ? await managerGroupsOf(env.DB, user.id) : [],
    group: group ? { name: group.name } : null,
    identity: user
      ? { kind: "user", id: user.id, name: user.username || "" }
      : group
        ? { kind: "group", id: group.name, name: group.name }
        : null,
  });
}
