/* ============================================================
   103 纪事 · 教师端登录
   POST /api/auth/teacher-login  { username, password }

   和网站登录用同一套账号密码 / sessions / c103_session Cookie，
   但额外要求这个账号的 id 出现在 user_group.managers（JSON 数组）里。
   不允许用用户组密码（c103_group）登录教师端：只有被登记为组管理人
   的个人账号才能进，登录成功后可凭同一会话调用 /api/auth/me 恢复登录态。
   ============================================================ */

import {
  fail,
  notReady,
  ensureSchema,
  jsonWith,
  hashPassword,
  randomHex,
  sessionCookie,
  SESSION_TTL_MS,
  publicUser,
  verifyTurnstile,
  managerGroupsOf,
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

  const username = String(payload.username || "").trim();
  const password = String(payload.password || "");
  if (!username || !password) return fail("用户名和密码都要填");

  // 人机验证：后台配了 Turnstile 才生效，没配就照旧放行
  if (!(await verifyTurnstile(env, request, payload.turnstileToken))) {
    return fail("人机验证没通过，刷新页面再试一次", 400);
  }

  const row = await env.DB.prepare(
    "SELECT id, username, salt, pass_hash, role, avatar_key, signature, banned, real_name, verified, display_name, wallpaper_key, cert_title, cert_level, photos, grade, class_no, student_no FROM users WHERE username = ?"
  )
    .bind(username)
    .first();

  // 用户名不存在和密码错误给同一句提示，别帮人试探出哪个名字已被占用
  if (!row || row.pass_hash !== (await hashPassword(password, row.salt))) {
    return fail("用户名或密码不对", 401);
  }

  if (row.banned) return fail("这个账号已被封禁，联系服主处理", 403);

  // 教师端白名单：只有 id 登记在 user_group.managers 的用户可登录
  const managerGroups = await managerGroupsOf(env.DB, row.id);
  if (!managerGroups.length) {
    return fail("这个账号不是用户组管理员，无法登录教师端", 403);
  }

  const now = Date.now();
  const token = randomHex(32);
  await env.DB.prepare(
    "INSERT INTO sessions (token, user_id, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(token, row.id, now, now + SESSION_TTL_MS, now)
    .run();

  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at < ?")
    .bind(row.id, now)
    .run()
    .catch(() => {});

  return jsonWith(
    { ok: true, user: publicUser(row), managerGroups: managerGroups },
    { "set-cookie": sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)) }
  );
}
