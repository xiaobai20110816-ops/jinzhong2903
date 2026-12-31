/* ============================================================
   103 · 桌面端上报的 IPv6（只读）
   GET /api/ipv6

   返回 --init 通过 PUT /api/desk-state 上报到 desk_state_group 的
   最近一条可用 IPv6。教师端不能用组密码登录，所以单独开一个只读
   接口给它开机时取地址；IPv6 是网络地址，不是会话凭据。
   ============================================================ */

import { json, notReady, ensureSchema } from "./_utils.js";

export async function onRequestGet({ env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const row = await env.DB.prepare(
    "SELECT group_name, ipv6, ipv6_updated_at FROM desk_state_group WHERE ipv6 IS NOT NULL AND ipv6 != '' ORDER BY ipv6_updated_at DESC LIMIT 1"
  )
    .first()
    .catch(() => null);

  return json({
    ok: true,
    ipv6: row ? String(row.ipv6 || "") : "",
    ipv6UpdatedAt: row ? Number(row.ipv6_updated_at) || 0 : 0,
    group: row ? String(row.group_name || "") : "",
  });
}
