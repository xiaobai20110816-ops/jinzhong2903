/* ============================================================
   103 纪事 · 帖子接口
   GET  /api/posts?page=1          读主留言板(倒序分页,服主置顶排最前)
   GET  /api/posts?author=<id>     读某个人发过的主帖
   GET  /api/posts?wall=<id>       读某个人的「个人主页留言墙」(扁平一层)
   GET  /api/posts?gallery=<id>    读图库某张照片下面的评论(一层平铺)
   POST /api/posts                 发一条(登录后才能发)

   回复结构参考 B 站:所有回复都拍平成一层挂在主帖下面,
   每条回复用 reply_to_name 说明「回复的是谁」,不再一层套一层。
   留言墙的留言挂在 posts 表里用 wall_id 区分,视频评论用 video_id,
   照片评论用 gallery_id —— 这三类都不进主留言板。
   ============================================================ */

import {
  json,
  fail,
  notReady,
  ensureSchema,
  currentUser,
  classGate,
  isOwner,
  canViewClass,
  toPost,
  loadThread,
  IMAGE_KEY_RE,
  regionOf,
  POST_COLS,
  notify,
  loadAuthors,
  likeCounts,
  likedBy,
  onlineUserIds,
} from "./_utils.js";
import { moderate } from "./_moderation.js";
import { wantsAi, replyAsAi } from "./_ai_comment.js";

const PAGE_SIZE = 20;
const MAX_BODY = 4000;
const MAX_IMAGES = 3;
const COOLDOWN_MS = 15000; // 同一个账号 15 秒内只能发一条新帖
const REPLY_COOLDOWN_MS = 3000; // 回复 / 留言墙放宽到 3 秒,不然聊不起来

export async function onRequestGet({ request, env }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const url = new URL(request.url);
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;
  const authorId = parseInt(url.searchParams.get("author") || "0", 10) || 0;
  const wallId = parseInt(url.searchParams.get("wall") || "0", 10) || 0;
  const galleryId = parseInt(url.searchParams.get("gallery") || "0", 10) || 0;
  // feed=cards:小红书式卡片流,只要主帖本身(封面 / 标题 / 作者 / 点赞),不带回复树
  const cards = url.searchParams.get("feed") === "cards";

  // 先认人:真名能不能看见、class 帖能不能看见,都取决于看的人是谁
  const me = await currentUser(request, env);

  // ---- 定位:某条帖子 / 回复在第几页 ----
  // 点通知深链进来时要直接翻到那一条,前端先问一句「它在第几页」再加载。
  // 只回页码和根帖 id,不重复吐内容。
  const findId = parseInt(url.searchParams.get("find") || "0", 10) || 0;
  if (findId) {
    const row = await env.DB.prepare(
      "SELECT id, parent_id, wall_id, video_id, gallery_id FROM posts WHERE id = ?"
    )
      .bind(findId)
      .first();
    if (!row) return json({ ok: true, kind: "none", page: 1, root_id: 0 });

    // 视频下面的评论不在留言板里,让前端去 video.html 找人
    if (row.video_id) {
      return json({ ok: true, kind: "video", video_id: row.video_id, page: 1, root_id: 0 });
    }
    // 照片下面的评论同理,回图库开灯箱
    if (row.gallery_id) {
      return json({ ok: true, kind: "gallery", gallery_id: row.gallery_id, page: 1, root_id: 0 });
    }

    // 回复是一层平铺,parent_id 直接就是根帖;留言墙的墙主记在 wall_id
    const rootId = row.parent_id || row.id;
    const root = await env.DB.prepare(
      "SELECT id, pinned, created_at FROM posts WHERE id = ?"
    )
      .bind(rootId)
      .first();
    if (!root) return json({ ok: true, kind: "none", page: 1, root_id: 0 });

    // 留言墙:顺序是「新 → 旧」,数前面有几条就知道在第几页
    if (row.wall_id) {
      const before = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM posts
          WHERE wall_id = ? AND parent_id IS NULL
            AND (created_at > ? OR (created_at = ? AND id > ?))`
      )
        .bind(row.wall_id, root.created_at, root.created_at, rootId)
        .first();
      return json({
        ok: true,
        kind: "wall",
        wall_id: row.wall_id,
        page: Math.floor(((before && before.n) || 0) / PAGE_SIZE) + 1,
        root_id: rootId,
      });
    }

    // 主留言板:排序是「置顶 → 新 → id」,可见性口径和下面 GET 保持一致
    const visOnly = canViewClass(me) ? "" : " AND (visibility IS NULL OR visibility = 'public')";
    const before = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM posts
        WHERE parent_id IS NULL AND wall_id IS NULL AND video_id IS NULL AND gallery_id IS NULL ${visOnly}
          AND (pinned > ? OR (pinned = ? AND (created_at > ? OR (created_at = ? AND id > ?))))`
    )
      .bind(root.pinned || 0, root.pinned || 0, root.created_at, root.created_at, rootId)
      .first();
    return json({
      ok: true,
      kind: "board",
      page: Math.floor(((before && before.n) || 0) / PAGE_SIZE) + 1,
      root_id: rootId,
    });
  }

  // ---- 个人主页留言墙:扁平一层,不挂回复树 ----
  if (wallId) {
    const totalRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM posts WHERE wall_id = ? AND parent_id IS NULL"
    )
      .bind(wallId)
      .first();

    const { results: roots } = await env.DB.prepare(
      `SELECT ${POST_COLS}
         FROM posts
        WHERE wall_id = ? AND parent_id IS NULL
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?`
    )
      .bind(wallId, PAGE_SIZE, offset)
      .all();

    const list = roots || [];
    const authors = await loadAuthors(env.DB, list, me);
    return json({
      ok: true,
      total: totalRow ? totalRow.n : 0,
      page,
      size: PAGE_SIZE,
      posts: list.map((r) => ({
        ...toPost(r),
        author: authors.get(r.user_id) || null,
        replies: [],
      })),
    });
  }

  // ---- 图库照片的评论:一层平铺,根评论 + 挂在根下面的回复 ----
  if (galleryId) {
    const { results } = await env.DB.prepare(
      `SELECT ${POST_COLS} FROM posts WHERE gallery_id = ? ORDER BY created_at ASC, id ASC`
    )
      .bind(galleryId)
      .all()
      .catch(() => ({ results: [] }));

    const rows = results || [];
    const authors = await loadAuthors(env.DB, rows, me);
    const roots = [];
    const byId = new Map();
    const rowById = new Map(rows.map((r) => [r.id, r]));
    for (const r of rows) {
      if (r.parent_id) continue;
      const item = { ...toPost(r), author: authors.get(r.user_id) || null, replies: [] };
      roots.push(item);
      byId.set(r.id, item);
    }
    for (const r of rows) {
      if (!r.parent_id) continue;
      const root = byId.get(r.parent_id) || byId.get(rowById.get(r.parent_id)?.parent_id);
      if (!root) continue;
      // 只有「回复某条评论」才带 @;直接评论照片不显示回复对象
      const targetRow = r.reply_to_id ? rowById.get(r.reply_to_id) || null : null;
      const target = targetRow ? { name: targetRow.name, author: authors.get(targetRow.user_id) || null } : null;
      const targetAuthor = target && target.author;
      root.replies.push({
        ...toPost(r),
        author: authors.get(r.user_id) || null,
        // 回复某条回复时,「@某某」取被回复的人;否则不显示
        reply_to_name: target
          ? (targetAuthor && (targetAuthor.display_name || targetAuthor.real_name || targetAuthor.name)) ||
            target.name
          : "",
        reply_to_verified: targetAuthor && targetAuthor.verified && targetAuthor.real_name ? 1 : 0,
      });
    }

    return json({ ok: true, gallery: galleryId, total: rows.length, posts: roots });
  }

  // ---- 主留言板 / 某个人的主帖 ----
  // 分页分的是「主帖」,回复跟着主帖一起出来,不会被翻页截断
  // 未注册 / 未实名的普通用户只看得到 public 的主帖(管理员标记过的)
  const visOnly = canViewClass(me) ? "" : " AND (visibility IS NULL OR visibility = 'public')";
  const where = authorId
    ? "parent_id IS NULL AND wall_id IS NULL AND video_id IS NULL AND gallery_id IS NULL AND user_id = ?" + visOnly
    : "parent_id IS NULL AND wall_id IS NULL AND video_id IS NULL AND gallery_id IS NULL" + visOnly;
  const bindWhere = authorId ? [authorId] : [];

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM posts WHERE ${where}`)
    .bind(...bindWhere)
    .first();

  const { results: roots } = await env.DB.prepare(
    `SELECT ${POST_COLS}
       FROM posts
      WHERE ${where}
      ORDER BY pinned DESC, created_at DESC, id DESC
      LIMIT ? OFFSET ?`
  )
    .bind(...bindWhere, PAGE_SIZE, offset)
    .all();

  const list = roots || [];

  // ---- 卡片流:一条 SQL 批量补齐点赞数 / 我赞没赞 / 作者在不在线,不再捞回复树 ----
  if (cards) {
    const ids = list.map((r) => r.id);
    const counts = await likeCounts(env.DB, ids);
    const mine = await likedBy(env.DB, me && me.id, ids);
    const online = await onlineUserIds(env.DB, list.map((r) => r.user_id));
    const authors = await loadAuthors(env.DB, list, me);
    const out = list.map((r) => {
      const a = authors.get(r.user_id) || null;
      return {
        ...toPost(r),
        author: a ? { ...a, online: online.has(r.user_id) ? 1 : 0 } : null,
        likes: counts.get(r.id) || 0,
        liked: mine.has(r.id) ? 1 : 0,
        replies: [],
      };
    });
    return json({
      ok: true,
      total: totalRow ? totalRow.n : 0,
      page,
      size: PAGE_SIZE,
      feed: "cards",
      posts: out,
    });
  }

  const rows = [...list, ...(await loadThread(env.DB, list.map((r) => r.id)))];
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const authors = await loadAuthors(env.DB, rows, me);

  // 未实名的人看不到「仅本班」的回复;主帖本身已经在上面滤过了
  const seeClass = canViewClass(me);

  const out = list.map((r) => ({
    ...toPost(r),
    author: authors.get(r.user_id) || null,
    replies: [],
  }));
  const rootById = new Map(out.map((r) => [r.id, r]));

  // 顺着 parent 往上找到主帖(老数据可能更深,这里一律归到根)
  function rootIdOf(row) {
    let cur = row;
    let guard = 0;
    while (cur && cur.parent_id && guard++ < 50) {
      const up = rowById.get(cur.parent_id);
      if (!up) break; // 父帖被删了,就把它自己当根
      cur = up;
    }
    return cur ? cur.id : 0;
  }

  for (const row of rows) {
    if (!row.parent_id) continue;
    // 「仅本班」的回复:没权限的人直接跳过
    if (!seeClass && row.visibility === "class") continue;
    const root = rootById.get(rootIdOf(row));
    if (!root) continue;

    // reply_to_id 是新字段;老回复没有它,那就用真正的父帖当「回复对象」
    const targetId = row.reply_to_id || row.parent_id;
    const target = rowById.get(targetId);
    // 「回复 @某某」也走同一套实名规则:有权限的人看到的是真名
    const targetAuthor = target ? authors.get(target.user_id) : null;
    root.replies.push({
      ...toPost(row),
      author: authors.get(row.user_id) || null,
      // 昵称优先,其次才是有权限时拿到的真名,最后退回账号名
      reply_to_name: targetAuthor
        ? targetAuthor.display_name || targetAuthor.real_name || targetAuthor.name
        : target
        ? target.name
        : "",
      reply_to_verified: targetAuthor && targetAuthor.verified && targetAuthor.real_name ? 1 : 0,
    });
  }

  // 回复按时间从早到晚排,和聊天记录一个方向
  for (const r of out) r.replies.sort((a, b) => a.created_at - b.created_at || a.id - b.id);

  return json({ ok: true, total: totalRow ? totalRow.n : 0, page, size: PAGE_SIZE, posts: out });
}

/* @ 到的人各发一条通知。名字按「昵称 / 账号名 / 已审核的真名」三种写法匹配,
   命中一次就够;同一条评论里重复 @ 同一个人不会重复通知 */
async function notifyMentions(db, body, authorId, opts) {
  const text = String(body || "");
  if (!text || text.indexOf("@") < 0) return;

  const { results } = await db
    .prepare(
      "SELECT id, username, display_name, real_name, verified FROM users WHERE IFNULL(banned, 0) = 0 AND instr(',' || IFNULL(role, '') || ',', ',ai,') = 0"
    )
    .all()
    .catch(() => ({ results: [] }));

  const seen = new Set();
  for (const u of results || []) {
    if (!u.id || u.id === authorId || seen.has(u.id)) continue;
    const names = [u.display_name, u.username];
    if (u.verified) names.push(u.real_name);
    const hit = names.some((n) => {
      const t = String(n || "").trim();
      return t && text.includes("@" + t);
    });
    if (!hit) continue;
    seen.add(u.id);
    await notify(db, {
      userId: u.id,
      actorId: authorId,
      type: "mention",
      postId: opts.postId || 0,
      wallId: opts.wallId || 0,
      videoId: opts.videoId || 0,
      galleryId: opts.galleryId || 0,
      excerpt: text.slice(0, 100),
    });
  }
}

export async function onRequestPost({ request, env, waitUntil }) {
  if (!env.DB) return notReady("数据库");
  await ensureSchema(env.DB);

  const me = await currentUser(request, env);
  const gate = classGate(me);
  if (gate) return gate;

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return fail("提交的内容读不出来，请刷新页面重试");
  }

  const body = String(payload.body || "").trim().slice(0, MAX_BODY);
  const images = (Array.isArray(payload.images) ? payload.images : [])
    .map(String)
    .filter((k) => IMAGE_KEY_RE.test(k))
    .slice(0, MAX_IMAGES);
  const replyTo = parseInt(payload.reply_to_id, 10) || 0;
  const wallId = parseInt(payload.wall, 10) || 0;
  // 评论区挂在某个视频下面(video.html 里留言):和留言墙一样是另一条支线,
  // 不进主留言板,靠 posts.video_id 认领
  let videoId = parseInt(payload.video, 10) || 0;
  let videoOwner = 0;
  if (videoId) {
    const v = await env.DB.prepare("SELECT id, user_id, visibility FROM videos WHERE id = ?")
      .bind(videoId)
      .first();
    if (!v) return fail("这个视频已经不在了，刷新一下再看看", 404);
    if (v.visibility === "class" && !canViewClass(me))
      return fail("这条内容仅限已实名的本班同学查看", 403);
    videoOwner = v.user_id || 0;
  }
  // 图库照片下面的评论(图库里点开一张图留言):同样不进主留言板,
  // 靠 posts.gallery_id 认领,通知发回给照片的上传者
  let galleryId = parseInt(payload.gallery, 10) || 0;
  let galleryOwner = 0;
  if (galleryId) {
    const g = await env.DB.prepare("SELECT id, uploaded_by FROM gallery WHERE id = ?")
      .bind(galleryId)
      .first();
    if (!g) return fail("这张照片已经不在了，刷新一下再看看", 404);
    galleryOwner = g.uploaded_by || 0;
  }
  // 可见性在发帖这一刻只对「主帖」有意义:回复先按公开落库,
  // 之后服主 / 管理员可以在后台把某条回复单独标成「仅本班」;留言墙一律公开
  const visibility = payload.visibility === "class" ? "class" : "public";

  if (!body && images.length === 0) return fail("写点什么，或者放张图吧");

  // 写库前先审核:规则层永远在,AI 层接上了才参与
  const mod = await moderate(env, body, wallId ? "留言" : videoId || galleryId || replyTo ? "评论" : "帖子");
  if (!mod.ok) return fail(mod.reason, 422);

  // 留言墙:挂在别人(或自己)的个人主页上,不进主留言板
  if (wallId) {
    const target = await env.DB.prepare("SELECT id, banned FROM users WHERE id = ?")
      .bind(wallId)
      .first();
    if (!target || target.banned) return fail("找不到这个人", 404);

    const nowWall = Date.now();
    const lastWall = await env.DB.prepare(
      "SELECT created_at FROM posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1"
    )
      .bind(me.id)
      .first();
    if (lastWall && nowWall - lastWall.created_at < REPLY_COOLDOWN_MS) {
      const wait = Math.ceil((REPLY_COOLDOWN_MS - (nowWall - lastWall.created_at)) / 1000);
      return fail(`发得有点快啦，${wait} 秒后再来`, 429);
    }

    const regionWall = regionOf(request);
    const resWall = await env.DB.prepare(
      `INSERT INTO posts (name, body, images, salt, pass_hash, cid, parent_id, user_id, region, reply_to_id, pinned, wall_id, visibility, created_at)
       VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, 0, ?, 'public', ?)`
    )
      .bind(me.name, body, JSON.stringify(images), me.id, regionWall, wallId, nowWall)
      .run();

    // 在别人主页留言 → 通知主页的主人(postId 记这条留言自己的 id,点通知好定位)
    await notify(env.DB, {
      userId: wallId,
      actorId: me.id,
      type: "wall",
      postId: resWall.meta.last_row_id,
      wallId: wallId,
      excerpt: body || "[图片]",
    });

    // 留言里 @ 了谁,也一并通知
    await notifyMentions(env.DB, body, me.id, {
      postId: resWall.meta.last_row_id,
      wallId,
      videoId: 0,
      galleryId: 0,
    });

    return json({
      ok: true,
      post: {
        id: resWall.meta.last_row_id,
        name: me.name,
        body,
        images,
        region: regionWall,
        parent_id: null,
        reply_to_id: 0,
        pinned: 0,
        wall_id: wallId,
        author: me,
        reply_to_name: "",
        replies: [],
        created_at: nowWall,
      },
    });
  }

  // 回复:不管回复的是主帖还是别人,一律挂到主帖下面,回复关系记在 reply_to_id
  let parentId = null;
  let replyTarget = null;
  if (replyTo) {
    const target = await env.DB.prepare(
      "SELECT id, parent_id, user_id, video_id, gallery_id FROM posts WHERE id = ?"
    )
      .bind(replyTo)
      .first();
    if (!target) return fail("要回复的那条已经不在了，刷新一下再看看");
    parentId = target.parent_id || target.id;
    replyTarget = target;
    // 回复的是视频下面的评论,那这条回复也跟着留在这个视频下面
    if (target.video_id) {
      videoId = target.video_id;
      const v = await env.DB.prepare("SELECT user_id FROM videos WHERE id = ?")
        .bind(videoId)
        .first()
        .catch(() => null);
      videoOwner = (v && v.user_id) || 0;
    }
    // 回复的是照片下面的评论,同理留在那张照片下面
    if (target.gallery_id) {
      galleryId = target.gallery_id;
      const g = await env.DB.prepare("SELECT uploaded_by FROM gallery WHERE id = ?")
        .bind(galleryId)
        .first()
        .catch(() => null);
      galleryOwner = (g && g.uploaded_by) || 0;
    }
  }

  const now = Date.now();
  const last = await env.DB.prepare(
    "SELECT created_at FROM posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1"
  )
    .bind(me.id)
    .first();
  // 视频 / 照片下面的评论和「回复」一样属于聊天,不该按发主帖的 15 秒来卡
  const waitMs = parentId || videoId || galleryId ? REPLY_COOLDOWN_MS : COOLDOWN_MS;
  if (last && now - last.created_at < waitMs) {
    const wait = Math.ceil((waitMs - (now - last.created_at)) / 1000);
    return fail(`发得有点快啦，${wait} 秒后再来`, 429);
  }

  // IP 属地:只算到省份;服主发的主帖自动置顶
  const region = regionOf(request);
  const pinned = isOwner(me) && !parentId ? 1 : 0;
  const vis = parentId ? "public" : visibility; // 回复先一律公开;要「仅本班」由管理后台事后标记

  const res = await env.DB.prepare(
    `INSERT INTO posts (name, body, images, salt, pass_hash, cid, parent_id, user_id, region, reply_to_id, pinned, wall_id, video_id, gallery_id, visibility, created_at)
     VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  )
    .bind(
      me.name,
      body,
      JSON.stringify(images),
      parentId,
      me.id,
      region,
      replyTo || null,
      pinned,
      videoId || null,
      galleryId || null,
      vis,
      now
    )
    .run();

  // 回复了谁 → 通知谁(自己回自己不记)。
  // postId 是根帖、replyId 是这条回复自己 —— 点通知能直接翻到那条回复上
  if (replyTarget) {
    await notify(env.DB, {
      userId: replyTarget.user_id,
      actorId: me.id,
      type: "reply",
      postId: parentId,
      replyId: res.meta.last_row_id,
      videoId: videoId || 0,
      galleryId: galleryId || 0,
      excerpt: body || "[图片]",
    });
  } else if (videoId) {
    // 在别人视频底下留了条评论 → 告诉视频作者
    await notify(env.DB, {
      userId: videoOwner,
      actorId: me.id,
      type: "vcomment",
      videoId: videoId,
      excerpt: body || "[图片]",
    });
  } else if (galleryId) {
    // 在别人照片底下留了条评论 → 告诉上传的人
    await notify(env.DB, {
      userId: galleryOwner,
      actorId: me.id,
      type: "gcomment",
      galleryId: galleryId,
      excerpt: body || "[图片]",
    });
  }

  // ---- @ 通知:正文里出现「@某人的名字」就告诉那个人 ----
  await notifyMentions(env.DB, body, me.id, {
    postId: parentId || res.meta.last_row_id,
    wallId,
    videoId,
    galleryId,
  });

  // ---- 叫了 AI 助手:让它回一条。放 waitUntil 里跑,评论本身不用等模型 ----
  if (wantsAi(body)) {
    const job = replyAsAi(env, {
      postId: res.meta.last_row_id,
      rootId: parentId || res.meta.last_row_id,
      body,
      authorId: me.id,
      galleryId: galleryId || 0,
      videoId: videoId || 0,
    }).catch(() => 0);
    if (waitUntil) waitUntil(job);
    else await job;
  }

  return json({
    ok: true,
    post: {
      id: res.meta.last_row_id,
      name: me.name,
      body,
      images,
      region,
      parent_id: parentId,
      reply_to_id: replyTo,
      pinned,
      wall_id: 0,
      video_id: videoId || 0,
      gallery_id: galleryId || 0,
      visibility: vis,
      author: me,
      reply_to_name: "",
      replies: [],
      created_at: now,
    },
  });
}
