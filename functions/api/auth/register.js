/* ============================================================
   103 纪事 · 注册
   POST /api/auth/register  { username, password, cid }
   完全自由注册:起个名字 + 设个密码就能用。
   注册成功直接算登录,顺手下发 httpOnly 会话 Cookie。
   ============================================================ */

import {
  fail,
  notReady,
  ensureSchema,
  jsonWith,
  hashPassword,
  randomHex,
  USERNAME_RE,
  sessionCookie,
  SESSION_TTL_MS,
  publicUser,
  GRADES,
  classNo,
  STUDENT_NO_RE,
  studentNoClean,
  verifyTurnstile,
} from "../_utils.js";

const MIN_PASSWORD = 6;
const MAX_PASSWORD = 64;
const REG_COOLDOWN_MS = 20000; // 同一台设备 20 秒内只能注册一次,挡批量脚本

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
  const cid = String(payload.cid || "").slice(0, 64);
  // 班级信息:注册时就登记,老账号后面自己去个人中心补
  const grade = String(payload.grade || "").trim();
  const cno = classNo(payload.classNo);
  // 学号:和年级班级一起必填,只有本人和服主看得到
  const sno = studentNoClean(payload.studentNo);

  if (!USERNAME_RE.test(username)) {
    return fail("用户名 2~16 位，中文、字母、数字、下划线都可以");
  }
  if (password.length < MIN_PASSWORD) return fail(`密码至少 ${MIN_PASSWORD} 位`);
  if (password.length > MAX_PASSWORD) return fail("密码太长了，换短一点的");
  if (GRADES.indexOf(grade) < 0) return fail("选一下自己是几年级的");
  if (!cno) return fail("班号填 1~99 之间的数字");
  if (!STUDENT_NO_RE.test(sno)) return fail("学号填 4~20 位数字或字母");

  // 人机验证:后台配了 Turnstile 才生效,没配就照旧放行
  if (!(await verifyTurnstile(env, request, payload.turnstileToken))) {
    return fail("人机验证没通过，刷新页面再试一次", 400);
  }

  const exists = await env.DB.prepare("SELECT id FROM users WHERE username = ?")
    .bind(username)
    .first();
  if (exists) return fail("这个名字已经有人用了，换一个吧", 409);

  const now = Date.now();

  if (cid) {
    const last = await env.DB.prepare(
      "SELECT created_at FROM users WHERE cid = ? ORDER BY created_at DESC LIMIT 1"
    )
      .bind(cid)
      .first();
    if (last && now - last.created_at < REG_COOLDOWN_MS) {
      return fail("注册得有点快啦，稍等一下再试", 429);
    }
  }

  const salt = randomHex(8);
  let res;
  try {
    res = await env.DB.prepare(
      `INSERT INTO users (username, salt, pass_hash, avatar_key, signature, role, cid, created_at, grade, class_no, student_no)
       VALUES (?, ?, ?, NULL, '', 'member', ?, ?, ?, ?, ?)`
    )
      .bind(username, salt, await hashPassword(password, salt), cid, now, grade, cno, sno)
      .run();
  } catch (e) {
    // 同名的两个请求同时进来时,唯一索引会挡下后一个
    return fail("这个名字已经有人用了，换一个吧", 409);
  }

  const id = res.meta.last_row_id;
  const token = randomHex(32);
  await env.DB.prepare(
    "INSERT INTO sessions (token, user_id, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(token, id, now, now + SESSION_TTL_MS, now)
    .run();

  return jsonWith(
    { ok: true, user: publicUser({ id, username, role: "member", avatar_key: "", signature: "", grade, class_no: cno, student_no: sno }) },
    { "set-cookie": sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)) }
  );
}
