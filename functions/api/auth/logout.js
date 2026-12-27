/* ============================================================
   103 纪事 · 退出登录
   POST /api/auth/logout  可选 body { scope: "all" | "user" | "group" }，默认 all
   同时处理网站个人会话（sessions / c103_session）和 OptiDesk 用户组会话
   （group_sessions / c103_group）；桌面端可只传 scope: "group"，
   避免把浏览器的网站登录一起退掉。
   ============================================================ */

import {
  jsonWith,
  readCookie,
  clearCookie,
  clearGroupCookie,
  COOKIE_NAME,
  GROUP_COOKIE_NAME,
} from "../_utils.js";

export async function onRequestPost({ request, env }) {
  let scope = "all";
  try {
    const payload = await request.json();
    if (payload && (payload.scope === "user" || payload.scope === "group")) {
      scope = payload.scope;
    }
  } catch (e) {
    /* 空 body = 兼容旧调用：全部清掉 */
  }

  const clearUser = scope === "all" || scope === "user";
  const clearGroup = scope === "all" || scope === "group";
  const cookies = [];

  if (clearUser) {
    const token = readCookie(request, COOKIE_NAME);
    if (token && env.DB) {
      await env.DB.prepare("DELETE FROM sessions WHERE token = ?")
        .bind(token)
        .run()
        .catch(() => {
          /* 删不掉也照样把 Cookie 清掉,不让用户卡在登录态 */
        });
    }
    cookies.push(clearCookie());
  }

  if (clearGroup) {
    const token = readCookie(request, GROUP_COOKIE_NAME);
    if (token && env.DB) {
      await env.DB.prepare("DELETE FROM group_sessions WHERE token = ?")
        .bind(token)
        .run()
        .catch(() => {});
    }
    cookies.push(clearGroupCookie());
  }

  return jsonWith({ ok: true }, { "set-cookie": cookies });
}
