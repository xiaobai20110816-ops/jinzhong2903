/* ============================================================
   103 · 用户组(仅服主)
   GET  /api/user-groups   列出所有组 + 每个组里的人
   POST /api/user-groups   新建一个空组 { name, parent }
   PUT  /api/user-groups   批量移动 { ids: [12, 13], to: "班委" }

   几条规矩:
   · 组可以嵌套(parent),组名全局唯一;
   · 同一个人不能同时待在两个并列的组里 —— 移动时整条归属链换成目标组的链,
     原来那些并列的组自动退出(不做「保留别的分支」,这样移动结果一眼可预期);
   · 服主 / 管理员 / AI 是身份组,不会被移走。要移动服主或管理员时,
     在目标组里自动建一个「服主 / 管理员」子组,把人放进那个子组,
     目标组本身的层级结构一点不动;
   · 普通成员不能移动进身份组,免得一次误操作就把人提成了管理员。
   ============================================================ */

import {
  json,
  fail,
  notReady,
  ensureSchema,
  currentUser,
  isOwner,
  rolesOf,
  syncUserGroups,
  safeParse,
  ROLE_OWNER,
  ROLE_ADMIN,
  ROLE_AI,
  ROLE_MEMBER,
} from "../_utils.js";

const MAX_NAME = 20;
const MAX_MOVE = 200;
/* 组名:中文 / 字母 / 数字 / 下划线 / 短横线 / 间隔号。
   逗号是 role 的分隔符、斜杠留给自动子组,都不让用户自己写 */
const NAME_RE = /^[a-z0-9\u4e00-\u9fa5_·\-]{1,20}$/i;
/* 身份组:既是根组,也是账号的权限身份 */
const IDENTITY_GROUPS = [ROLE_OWNER, ROLE_ADMIN, ROLE_AI];
/* 保留字:这些名字不能拿来当组名(member 是「不属于任何组」的哨兵值) */
const RESERVED = IDENTITY_GROUPS.concat([ROLE_MEMBER]);

async function loadGroups(db) {
  const { results } = await db
    .prepare(
      "SELECT name, parent, members, managers, builtin, pass_hash, created_at FROM user_group ORDER BY builtin DESC, created_at ASC, name ASC"
    )
    .all();
  return (results || []).map((g) => ({
    name: String(g.name || ""),
    parent: String(g.parent || ""),
    builtin: g.builtin ? 1 : 0,
    /* 只告诉前端「有没有设组密码」，哈希本身不出库 */
    has_password: g.pass_hash ? 1 : 0,
    members: safeParse(g.members).map(Number).filter(Boolean),
    created_at: g.created_at,
  }));
}

/* 实时归属:一律按 users.role 现算,不信 user_group.members 那份快照
   (快照由 syncUserGroups 维护,只用来兜底) */
async function liveMembers(db) {
  const { results } = await db
    .prepare("SELECT id, role FROM users")
    .all()
    .catch(() => ({ results: [] }));
  const map = new Map();
  for (const row of results || []) {
    rolesOf(row.role).forEach((name) => {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(Number(row.id));
    });
  }
  return map;
}

/* 从某个组一路往上取到根:[自己, 父组, 祖父组…] */
function chainOf(name, byName) {
  const out = [];
  let cur = name;
  for (let i = 0; i < 16 && cur; i += 1) {
    if (out.indexOf(cur) !== -1) break; // 数据坏了也不会转死循环
    out.push(cur);
    const g = byName.get(cur);
    cur = g ? g.parent : "";
  }
  return out;
}

const normalize = (v) => String(v == null ? "" : v).trim().toLowerCase();

export async function onRequestGet({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  if (!isOwner(me)) return fail("只有服主能管理用户组", 403);

  const groups = await loadGroups(env.DB);
  const live = await liveMembers(env.DB);
  const children = new Map();
  groups.forEach((g) => {
    if (!children.has(g.parent)) children.set(g.parent, []);
    children.get(g.parent).push(g.name);
  });

  return json({
    ok: true,
    groups: groups.map((g) => ({
      name: g.name,
      parent: g.parent,
      builtin: g.builtin,
      has_password: g.has_password,
      members: live.get(g.name) || [],
      children: children.get(g.name) || [],
    })),
  });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  if (!isOwner(me)) return fail("只有服主能新建用户组", 403);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的内容读不出来，请刷新页面重试");
  }

  const name = normalize(payload.name);
  if (!name) return fail("先给新用户组起个名字");
  if (name.length > MAX_NAME) return fail(`组名最多 ${MAX_NAME} 个字`);
  if (!NAME_RE.test(name)) return fail("组名只能用中文、字母、数字、下划线、短横线和「·」");
  if (RESERVED.indexOf(name) !== -1) return fail("这个名字是保留字（服主 / 管理员 / AI / 普通成员），换一个吧");

  const parent = normalize(payload.parent);
  if (parent) {
    const p = await env.DB.prepare("SELECT name FROM user_group WHERE name = ?").bind(parent).first();
    if (!p) return fail("父组不存在，刷新一下再试");
  }

  const dup = await env.DB.prepare("SELECT name FROM user_group WHERE name = ?").bind(name).first();
  if (dup) return fail("已经有同名用户组了，换一个名字", 409);

  await env.DB.prepare(
    "INSERT INTO user_group (name, parent, members, managers, builtin, created_at) VALUES (?, ?, '[]', '[]', 0, ?)"
  )
    .bind(name, parent, Date.now())
    .run();

  return json({ ok: true, name, parent });
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  if (!isOwner(me)) return fail("只有服主能移动成员", 403);

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的内容读不出来，请刷新页面重试");
  }

  const to = normalize(payload.to);
  if (!to) return fail("先选一个目标用户组");
  // to = "member" 是老规矩里的「普通成员」:把人从所有用户组里摘出来
  const toMember = to === ROLE_MEMBER;
  if (!toMember && IDENTITY_GROUPS.indexOf(to) !== -1) {
    return fail("服主 / 管理员 / AI 是身份组,不能作为移动目标:要把人分成一组,请先新建一个普通组");
  }

  const ids = (Array.isArray(payload.ids) ? payload.ids : [])
    .map((n) => parseInt(n, 10))
    .filter((n) => n > 0);
  if (!ids.length) return fail("先勾选要移动的人");
  if (ids.length > MAX_MOVE) return fail(`一次最多移动 ${MAX_MOVE} 个人`);

  const groups = await loadGroups(env.DB);
  const byName = new Map(groups.map((g) => [g.name, g]));
  if (!toMember && !byName.has(to)) return fail("目标用户组不存在，刷新一下再试");

  // 目标组的归属链(去掉身份组:普通组如果被建在 owner 下面,不能让成员顺带拿到 owner)
  const chain = toMember
    ? []
    : chainOf(to, byName).filter((n) => IDENTITY_GROUPS.indexOf(n) === -1);
  if (!toMember && !chain.length) chain.push(to);

  const { results: rows } = await env.DB.prepare(
    `SELECT id, role FROM users WHERE id IN (${ids.map(() => "?").join(",")})`
  )
    .bind(...ids)
    .all()
    .catch(() => ({ results: [] }));

  const moved = [];
  const autoMade = [];
  const now = Date.now();

  for (const row of rows || []) {
    const roles = rolesOf(row.role);
    const identity = roles.filter((r) => IDENTITY_GROUPS.indexOf(r) !== -1);
    let next = [];

    if (identity.indexOf(ROLE_OWNER) !== -1 || identity.indexOf(ROLE_ADMIN) !== -1) {
      // 服主 / 管理员:身份不动,在目标组里建一个专属子组,人放进那个子组
      const who = identity.indexOf(ROLE_OWNER) !== -1 ? ROLE_OWNER : ROLE_ADMIN;
      if (toMember) {
        next = [who]; // 移出所有用户组,只留身份
      } else {
        const sub = to + (who === ROLE_OWNER ? "/服主" : "/管理员");
        if (!byName.has(sub)) {
          await env.DB.prepare(
            "INSERT OR IGNORE INTO user_group (name, parent, members, managers, builtin, created_at) VALUES (?, ?, '[]', '[]', 0, ?)"
          )
            .bind(sub, to, now)
            .run();
          byName.set(sub, { name: sub, parent: to, builtin: 0, members: [] });
          autoMade.push(sub);
        }
        next = [who].concat(chain, [sub]);
      }
    } else {
      // 普通成员:归属链整体换成目标组这一条
      next = chain.slice();
      if (identity.indexOf(ROLE_AI) !== -1) next.unshift(ROLE_AI);
      if (!next.length) next = [ROLE_MEMBER];
    }

    const value = Array.from(new Set(next)).join(",");
    if (value === String(row.role || "")) continue;
    await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(value, row.id).run();
    moved.push(Number(row.id));
  }

  // 组的成员名单跟着刷新
  await syncUserGroups(env.DB).catch(() => {});
  // 自动子组里没人了就顺手清掉,别在树里留一堆空壳(下面还挂着组的不动)
  await env.DB.prepare(
    "DELETE FROM user_group WHERE instr(name, '/') > 0 AND members = '[]' " +
      "AND NOT EXISTS (SELECT 1 FROM user_group c WHERE c.parent = user_group.name)"
  )
    .run()
    .catch(() => {});

  return json({ ok: true, to, moved: moved.length, ids: moved, auto: autoMade });
}
