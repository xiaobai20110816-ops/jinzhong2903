/* ============================================================
   103 纪事 · 后端公共工具
   Cloudflare Pages Functions 里被各个接口复用的一小撮函数。
   文件名以下划线开头,不会被当成路由。
   ============================================================ */

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

/* 需要顺手下发 Cookie(登录/注册/退出)时用这个 */
export function jsonWith(data, headers, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

/* 统一的「后端还没接上」提示:控制台绑定还没做完时,前端能读到人话而不是 500 */
export function notReady(what = "后端") {
  return fail(`${what}还没接上，需要先完成 Cloudflare 绑定`, 503);
}

/* Cloudflare Turnstile 人机验证:前端拿到一次性 token,后端拿去问 Cloudflare。
   没配 TURNSTILE_SECRET 时直接放行 —— 免得环境变量没设好把所有人都挡在门外 */
export async function verifyTurnstile(env, request, token) {
  const secret = env && env.TURNSTILE_SECRET;
  if (!secret) return true;
  const t = String(token || "").trim();
  if (!t) return false;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", t);
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) form.append("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
    });
    const d = await res.json().catch(() => null);
    return !!(d && d.success);
  } catch (e) {
    return false;
  }
}

export function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* 删帖口令绝不存明文:每条帖子一个随机盐,再算 SHA-256 */
export async function hashPassword(password, salt) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(salt + "::" + password)
  );
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeParse(text) {
  try {
    const value = JSON.parse(text || "[]");
    return Array.isArray(value) ? value : [];
  } catch (e) {
    return [];
  }
}

/* 图片 key 白名单:只接受我们自己上传时生成的形状,
   防止有人往帖子里塞任意字符串当图片地址 */
export const IMAGE_KEY_RE = /^[a-f0-9]{32}\.(jpg|png|webp)$/;

/* 图库图片 key:32 位 hex + (.full 或 .thumb) + 扩展名。
   原图存到 B2 时前面会多个 "b2-" 前缀(区分「在 KV 还是在 B2」),
   缩略图一律留在 KV,所以没有前缀。 */
export const GALLERY_KEY_RE = /^(?:b2-)?[a-f0-9]{32}\.(?:full|thumb)\.(jpg|png|webp)$/;

/* 视频 key:上传时就带上 "b2v-" 前缀(视频一律存 B2,不进 KV)。
   前缀是给读视频的路由认的,库里存的也是带前缀的这一串 */
export const VIDEO_KEY_RE = /^b2v-[a-f0-9]{32}\.(mp4|webm|mov|m4v)$/;

/* 官方认证的三个级别:金 / 红 / 黑,只影响药丸配色。
   空串 = 没级别(头衔也空就是没认证,头衔有值但级别空则按金处理) */
export const CERT_LEVELS = ["gold", "red", "black"];
export function certLevel(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  return CERT_LEVELS.includes(v) ? v : "";
}

/* 建表:第一次请求时自动建好,同一个 isolate 内只跑一次。
   这样用户就不用去控制台手写 SQL 了 */
let schemaReady = null;

/* 表结构版本号:以后改了下面的建表 / 补列语句,就把这个号往上抬一位。
   每个新 isolate 里先查这一次轻量标记,对得上就直接返回,
   不用把十几条建表语句再重跑一遍 —— 冷启动时的数据库往返从十几次降到一次 */
const SCHEMA_KEY = "schema_version";
const SCHEMA_VERSION = "2026-12-27.2";
/* 版本号确认过之后,在边缘缓存里留个记号:
   这个 isolate 之后的所有请求,连那一次 D1 往返都省了 ——
   D1 是跨区域的单点,一次查询几百毫秒,能少一次是一次 */
const SCHEMA_CACHE_URL = "https://class103.internal/__schema/" + SCHEMA_VERSION;

/* SQLite 没有 ADD COLUMN IF NOT EXISTS。先探一下这列在不在,不在才加。
   老库升级 + 并发请求都会走到这里,所以失败要吞掉:多半是别的请求刚加完 */
async function addColumn(db, table, col, type) {
  const has = await db
    .prepare(`SELECT ${col} FROM ${table} LIMIT 1`)
    .first()
    .then(() => true)
    .catch(() => false);
  if (has) return;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
  } catch (e) {
    /* 并发的另一个请求可能刚加过,忽略 */
  }
}

/* 一次性脏数据修复(不用重复执行,做完打标记)。
   个人主页的留言框曾经把「带认证徽章的 HTML」塞进了 placeholder,
   引号撑破属性后,徽章源码变成了输入框内容,成员一点「留言」就把它发了出去。
   源头已在 u.html 修好,这里把历史脏数据清掉 ——
   只删同时满足「以 < 开头 + 含 </svg> + 含 留句话」的行,正常的留言不会中招 */
const REPAIR_KEY = "repair_broken_wall_v1";
const BROKEN_WALL_WHERE =
  "body LIKE '<%' AND body LIKE '%</svg>%' AND body LIKE '%留句话%'";

async function repairBrokenWall(db) {
  const mark = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(REPAIR_KEY)
    .first()
    .catch(() => null);
  if (mark) return;
  // 先清掉挂在脏帖下面的回复,免得留下没有楼主的孤儿回复
  await db
    .prepare(`DELETE FROM posts WHERE parent_id IN (SELECT id FROM posts WHERE ${BROKEN_WALL_WHERE})`)
    .run()
    .catch(() => {});
  await db
    .prepare(`DELETE FROM posts WHERE ${BROKEN_WALL_WHERE}`)
    .run()
    .catch(() => {});
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(REPAIR_KEY, String(Date.now()), Date.now())
    .run()
    .catch(() => {});
}

/* 内置用户组:服主 / 管理员 / AI 助手 / 普通成员。老库第一次建 user_group 时注入这四档。
   这里直接写字符串,不能引用下面的 ROLE_* 常量(模块求值时会撞上 TDZ) */
const BUILTIN_GROUPS = ["owner", "admin", "ai", "member"];

async function seedUserGroups(db, now) {
  for (const name of BUILTIN_GROUPS) {
    await db
      .prepare(
        "INSERT OR IGNORE INTO user_group (name, parent, members, managers, builtin, created_at) VALUES (?, '', '[]', '[]', 1, ?)"
      )
      .bind(name, now)
      .run()
      .catch(() => {});
    // 万一这行是早先被 syncUserGroups 顺手建出来的(builtin 是 0),这里补正
    await db
      .prepare("UPDATE user_group SET builtin = 1 WHERE name = ?")
      .bind(name)
      .run()
      .catch(() => {});
  }
  await syncUserGroups(db).catch(() => {});
}

/* 按 users.role 重新收集每个组的成员。
   members 是冗余快照,改完人的用户组后调一次就行。
   member 也是一个内置组(普通成员),所以照样要收进 members */
export async function syncUserGroups(db) {
  const rows = await db
    .prepare("SELECT id, role FROM users")
    .all()
    .then((r) => r.results || [])
    .catch(() => []);
  const map = new Map();
  for (const row of rows) {
    rolesOf(row.role).forEach(function (name) {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(Number(row.id));
    });
  }
  const now = Date.now();
  for (const [name] of map) {
    // 内置组(服主 / 管理员 / AI / 普通成员)要带 builtin 标记,别当成普通组建出来
    const builtin = BUILTIN_GROUPS.indexOf(name) !== -1 ? 1 : 0;
    await db
      .prepare(
        "INSERT OR IGNORE INTO user_group (name, parent, members, managers, builtin, created_at) VALUES (?, '', '[]', '[]', ?, ?)"
      )
      .bind(name, builtin, now)
      .run()
      .catch(() => {});
  }
  // 再统一刷一遍 members:没人的组会被清空,但行还留着(方便以后往里加人)
  const groups = await db
    .prepare("SELECT name FROM user_group")
    .all()
    .then((r) => r.results || [])
    .catch(() => []);
  for (const group of groups) {
    const ids = map.get(group.name) || [];
    await db
      .prepare("UPDATE user_group SET members = ? WHERE name = ?")
      .bind(JSON.stringify(ids), group.name)
      .run()
      .catch(() => {});
  }
  return map;
}

export function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const markOk = () => {
        if (!cache) return;
        const put = cache
          .put(
            SCHEMA_CACHE_URL,
            new Response("1", { headers: { "cache-control": "max-age=86400" } })
          )
          .catch(() => {});
        return put;
      };

      // 边缘缓存里有记号 = 这一步已经做过了,直接收工,不碰 D1
      if (cache) {
        const hit = await cache.match(SCHEMA_CACHE_URL).catch(() => null);
        if (hit) return;
      }

      // 先问一句「表建好了吗」。settings 表还不存在时这里会抛错,
      // 正好当成「第一次来」处理,继续往下走完整的建表流程
      const mark = await db
        .prepare("SELECT value FROM settings WHERE key = ?")
        .bind(SCHEMA_KEY)
        .first()
        .catch(() => null);
      if (mark && mark.value === SCHEMA_VERSION) {
        await markOk();
        return;
      }

      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS posts (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             name TEXT NOT NULL,
             body TEXT NOT NULL,
             images TEXT NOT NULL DEFAULT '[]',
             salt TEXT,
             pass_hash TEXT,
             cid TEXT,
             parent_id INTEGER,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC)`)
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_cid ON posts(cid, created_at DESC)`)
        .run();

      // 老库升级:这些列都是后加的
      await addColumn(db, "posts", "parent_id", "INTEGER");
      await addColumn(db, "posts", "user_id", "INTEGER");     // 发帖人账号(老匿名帖为 NULL)
      await addColumn(db, "posts", "region", "TEXT");         // IP 属地,只到省份,如「浙江」
      await addColumn(db, "posts", "reply_to_id", "INTEGER"); // B 站式回复:回复的是哪一条
      await addColumn(db, "posts", "pinned", "INTEGER DEFAULT 0");
      await addColumn(db, "posts", "wall_id", "INTEGER");      // 挂在谁的「个人主页留言墙」下(主留言板为 NULL)
      await addColumn(db, "posts", "visibility", "TEXT DEFAULT 'public'"); // 'public' 所有人可见 / 'class' 仅本班(登录)可见
      // 挂在某个视频下面的评论:有值就不是留言板的帖子,列表查询一律排除掉
      await addColumn(db, "posts", "video_id", "INTEGER");
      // 图库照片下面的评论/回复:和视频评论同一套,用 gallery_id 认领
      await addColumn(db, "posts", "gallery_id", "INTEGER");
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_gallery ON posts(gallery_id, created_at)`)
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_parent ON posts(parent_id, created_at)`)
        .run();
      // 这两个是给高频查询用的,没有它们每次都得全表扫:
      // 「某人发过的主帖」(按 user_id) 和「某人主页的留言墙」(按 wall_id)
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, created_at DESC)`)
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_posts_wall ON posts(wall_id, created_at DESC)`)
        .run();

      // ---- 账号 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS users (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             username TEXT NOT NULL UNIQUE,
             salt TEXT NOT NULL,
             pass_hash TEXT NOT NULL,
             avatar_key TEXT,
             signature TEXT,
             role TEXT NOT NULL DEFAULT 'member',
             cid TEXT,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_users_cid ON users(cid)`).run();

      // 老库升级:封禁标记(1 = 登不进来,但账号和留言都还在)
      await addColumn(db, "users", "banned", "INTEGER DEFAULT 0");
      // 实名:真名由服主 / 管理员在后台录入并审核,
      // verified = 1 才算通过,通过后才出现在「学生风采」里
      await addColumn(db, "users", "real_name", "TEXT");
      await addColumn(db, "users", "verified", "INTEGER DEFAULT 0");
      // 官方认证头衔:只有服主能写,空串 = 没认证;内容公开给所有人看
      await addColumn(db, "users", "cert_title", "TEXT");
      // 官方认证级别:gold / red / black 三档,只决定药丸配色
      await addColumn(db, "users", "cert_level", "TEXT");
      // 个人主页相册:存图片 key 的 JSON 数组(最多 9 张)
      await addColumn(db, "users", "photos", "TEXT");
      // 昵称:用户自己起的显示名,全站优先显示;空 = 没设,退回真名 / 账号名
      await addColumn(db, "users", "display_name", "TEXT");
      // 个人主页壁纸:只存图片 key,空 = 没设
      await addColumn(db, "users", "wallpaper_key", "TEXT");
      // 班级信息:年级(高一 / 高二 / 高三)+ 班号。两个都填了才算「登记过」
      await addColumn(db, "users", "grade", "TEXT");
      await addColumn(db, "users", "class_no", "INTEGER");
      // 学号:和年级班级一起登记,只有本人和服主看得到
      await addColumn(db, "users", "student_no", "TEXT");

      // ---- 个人主页点赞:一人对一人只能点一次,靠联合主键去重 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS profile_likes (
             from_id INTEGER NOT NULL,
             to_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (from_id, to_id)
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_likes_to ON profile_likes(to_id)`).run();

      // ---- 关注:一个人关注另一个人,只留一行;双向都是各自的一行 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS follows (
             follower_id INTEGER NOT NULL,
             followee_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (follower_id, followee_id)
           )`
        )
        .run();
      // 「谁关注了我」按 followee_id 找,「我关注了谁」按主键前缀走
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_follows_to ON follows(followee_id)`).run();

      // ---- AI 助手:一个登不进来的账号,只用来挂 AI 发的回复 ----
      await db
        .prepare(
          `INSERT INTO users (username, salt, pass_hash, role, display_name, created_at)
           SELECT 'AI助手', 'ai-bot', 'ai-bot-no-login', 'ai', 'AI 助手', ?
            WHERE NOT EXISTS (SELECT 1 FROM users WHERE instr(',' || IFNULL(role, '') || ',', ',ai,') > 0)`
        )
        .bind(Date.now())
        .run()
        .catch(() => {});

      // ---- 用户组:role 的拓展,组可以嵌套,成员和可管理人都按用户 ID 记 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS user_group (
             name TEXT PRIMARY KEY,
             parent TEXT,
             members TEXT NOT NULL DEFAULT '[]',
             managers TEXT NOT NULL DEFAULT '[]',
             builtin INTEGER DEFAULT 0,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      // 组密码:用户组也能当身份登录(OptiDesk 的组身份),只存加盐哈希
      await addColumn(db, "user_group", "pass_hash", "TEXT");
      await addColumn(db, "user_group", "pass_salt", "TEXT");
      // 现有角色先转成组:服主 / 管理员 / AI 助手是内置组,成员按 users.role 回收
      await seedUserGroups(db, Date.now());

      // ---- 组会话:组身份登录后拿到的 Cookie 记在这里 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS group_sessions (
             token TEXT PRIMARY KEY,
             group_name TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             expires_at INTEGER NOT NULL
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_gsessions_group ON group_sessions(group_name)`).run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_gsessions_exp ON group_sessions(expires_at)`).run();

      // ---- 帖子点赞:一人对一帖只能点一次,靠联合主键去重 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS post_likes (
             post_id INTEGER NOT NULL,
             user_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (post_id, user_id)
           )`
        )
        .run();
      // 查「这一帖有多少赞」按 post_id 走这个索引
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_postlikes_post ON post_likes(post_id)`).run();

      // ---- 登录会话:token 存库,浏览器只拿 httpOnly Cookie ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS sessions (
             token TEXT PRIMARY KEY,
             user_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             expires_at INTEGER NOT NULL
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`).run();
      // 登录时顺手清过期会话,按 expires_at 找,别扫全表
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at)`).run();
      // 在线状态:每次认证时节流写一次「刚还活着」,5 分钟内算在线
      await addColumn(db, "sessions", "last_seen", "INTEGER");
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_seen ON sessions(last_seen)`).run();

      // ---- 用量统计:每天每个页面被看多少次,每天来过多少个人 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS pageviews (
             day TEXT NOT NULL,
             path TEXT NOT NULL,
             hits INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (day, path)
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_pv_day ON pageviews(day)`).run();
      // 访客去重靠联合主键:同一台设备 / 同一个账号,一天只留一行
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS daily_visitors (
             day TEXT NOT NULL,
             who TEXT NOT NULL,
             PRIMARY KEY (day, who)
           )`
        )
        .run();

      // ---- 站点开关:一行一个开关,靠主键唯一性做「只能成功一次」的事 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS settings (
             key TEXT PRIMARY KEY,
             value TEXT,
             updated_at INTEGER NOT NULL
           )`
        )
        .run();

      // ---- 互动通知:谁回复了我 / 谁在我主页留了言 / 谁赞了我 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS notifications (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             user_id INTEGER NOT NULL,
             actor_id INTEGER,
             type TEXT NOT NULL,
             post_id INTEGER,
             wall_id INTEGER,
             reply_id INTEGER,
             excerpt TEXT,
             read INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      // 老库升级:记下「被回复/被留言的那条自己的 id」,点通知才能直接跳到那一条
      await addColumn(db, "notifications", "reply_id", "INTEGER");
      // 老库升级:视频评论 / 视频点赞产生的通知,点它要跳到 video.html
      await addColumn(db, "notifications", "video_id", "INTEGER");
      // 老库升级:照片评论的通知,点它跳回图库那张图
      await addColumn(db, "notifications", "gallery_id", "INTEGER");
      // 只查「我的、未读的、最新的」,这三列一起建索引最省
      await db
        .prepare(
          `CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, created_at DESC)`
        )
        .run();

      // ---- 私信:一对一的悄悄话,谁和谁都能聊 ----
      // read 的语义是「收件人还没看过」:1 = 已读。
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS messages (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             from_id INTEGER NOT NULL,
             to_id   INTEGER NOT NULL,
             body    TEXT NOT NULL,
             read    INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      // 取「某人某段的对话」按 pair 找;取「我的收件箱」按 to_id + read 找
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_id, to_id, created_at)`)
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_msg_inbox ON messages(to_id, read, created_at DESC)`)
        .run();

      // ---- 班级图库:每张原图 5MB 左右存 KV,表里只记元数据 ----
      // title 是图的名字;full_key / thumb_key 分别是 KV 里的原图和缩略图 key
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS gallery (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             full_key TEXT NOT NULL,
             thumb_key TEXT NOT NULL,
             uploaded_by INTEGER,
             upload_level TEXT DEFAULT 'orig',
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_gallery_created ON gallery(created_at DESC)`)
        .run();
      // 老库升级:记原图字节数,额度按它累计;按上传人算
      await addColumn(db, "gallery", "full_size", "INTEGER DEFAULT 0");
      // 老库升级:记上传时选的画质档位,下载时只能选「这一档及其以下」
      await addColumn(db, "gallery", "upload_level", "TEXT DEFAULT 'orig'");
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_gallery_by ON gallery(uploaded_by, created_at DESC)`)
        .run();

      // ---- 视频:文件本身全在 B2,库里只留元数据(key / 封面 / 时长 / 大小) ----
      // b2_key 是 B2 对象名(带 "b2v-" 前缀),读的时候由 /api/videos/file 签名代理
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS videos (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             user_id INTEGER NOT NULL,
             title TEXT NOT NULL DEFAULT '',
             body TEXT NOT NULL DEFAULT '',
             b2_key TEXT NOT NULL,
             cover_key TEXT NOT NULL DEFAULT '',
             mime TEXT NOT NULL DEFAULT 'video/mp4',
             size INTEGER NOT NULL DEFAULT 0,
             duration REAL NOT NULL DEFAULT 0,
             width INTEGER NOT NULL DEFAULT 0,
             height INTEGER NOT NULL DEFAULT 0,
             visibility TEXT NOT NULL DEFAULT 'public',
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC)`)
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_videos_user ON videos(user_id, created_at DESC)`)
        .run();

      // ---- 视频点赞:一人一视频一条,联合主键去重 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS video_likes (
             video_id INTEGER NOT NULL,
             user_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (video_id, user_id)
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_videolikes_video ON video_likes(video_id)`)
        .run();

      // ---- 视频收藏:和点赞一样,一人一条 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS video_favs (
             video_id INTEGER NOT NULL,
             user_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (video_id, user_id)
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_videofavs_video ON video_favs(video_id)`)
        .run();

      // ---- 表情包:默认表情是 unicode 字符,不入库;
      //      班级自制 / 同学上传的那批是图片,key 指向 KV 里的图(走 /api/img) ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS emojis (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             name TEXT NOT NULL UNIQUE,
             key TEXT NOT NULL,
             uploader_id INTEGER,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_emojis_created ON emojis(created_at DESC)`).run();

      // 收藏的表情:一人一表情一条
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS emoji_favs (
             user_id INTEGER NOT NULL,
             emoji_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (user_id, emoji_id)
           )`
        )
        .run();

      // 最近使用:一行 = 「某人对某表情」,重用时更新 last_used / uses
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS emoji_usage (
             user_id INTEGER NOT NULL,
             emoji_id INTEGER NOT NULL,
             uses INTEGER NOT NULL DEFAULT 0,
             last_used INTEGER NOT NULL,
             PRIMARY KEY (user_id, emoji_id)
           )`
        )
        .run();

      // ---- 群聊:建个群,拉几个人,TEXT 消息全挂在组里 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS groups (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             name TEXT NOT NULL,
             owner_id INTEGER NOT NULL,
             created_at INTEGER NOT NULL
           )`
        )
        .run();

      // 群成员:一人一群一条。last_read_id 记住「这个人读到哪条了」,
      // 群消息没有逐条已读标记,靠它算未读数
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS group_members (
             group_id INTEGER NOT NULL,
             user_id INTEGER NOT NULL,
             last_read_id INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL,
             PRIMARY KEY (group_id, user_id)
           )`
        )
        .run();
      await addColumn(db, "group_members", "last_read_id", "INTEGER DEFAULT 0");
      // 查「我加入了哪些群」按 user_id 走这个索引
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_gmembers_user ON group_members(user_id, group_id)`)
        .run();

      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS group_messages (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             group_id INTEGER NOT NULL,
             from_id INTEGER NOT NULL,
             body TEXT NOT NULL,
             created_at INTEGER NOT NULL
           )`
        )
        .run();
      // 取「某个群的一段消息」按 group_id + id 找
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_gmsg_group ON group_messages(group_id, id)`)
        .run();

      // ---- 问卷:后台建好问卷,同学打开 survey.html?id=xx 填答 ----
      // questions 是 JSON 数组:[{type:'choice'|'text', title, options:[...]}]
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS surveys (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             intro TEXT NOT NULL DEFAULT '',
             questions TEXT NOT NULL DEFAULT '[]',
             open INTEGER NOT NULL DEFAULT 1,
             created_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL
           )`
        )
        .run();
      await db
        .prepare(`CREATE INDEX IF NOT EXISTS idx_surveys_created ON surveys(created_at DESC)`)
        .run();

      // 答卷:一人一份,联合主键去重;answers 是和题目下标一一对应的 JSON 数组
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS survey_answers (
             survey_id INTEGER NOT NULL,
             user_id INTEGER NOT NULL,
             answers TEXT NOT NULL DEFAULT '[]',
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (survey_id, user_id)
           )`
        )
        .run();

      // ---- OptiDesk 桌面数据:一个账号一行,存课表 / 布局 / 设置的 JSON ----
      // 桌面端打开时拉一次、退出时推一次,单行读写就够
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS desk_state (
             user_id INTEGER PRIMARY KEY,
             settings TEXT,
             timetable TEXT,
             layout TEXT,
             updated_at INTEGER NOT NULL,
             client TEXT
           )`
        )
        .run();

      // ---- 组共享的桌面数据:一个用户组一行,组里所有人共用 ----
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS desk_state_group (
             group_name TEXT PRIMARY KEY,
             settings TEXT,
             timetable TEXT,
             layout TEXT,
             updated_at INTEGER NOT NULL,
             client TEXT
           )`
        )
        .run();
      // v2 纯文本缓存整份（data\cache.ini）：settings/timetable/layout 三个 JSON 列留给旧版 Electron，
      // 新版桌面端直接读写 cache_ini，课表 / 布局 / 显示 / 课前准备 / 天气全在里面，格式不转换。
      await addColumn(db, "desk_state_group", "cache_ini", "TEXT");
      // 这台电脑可用的、远程可连接的 IPv6 地址（--init 时上报），空串表示当前没有
      await addColumn(db, "desk_state_group", "ipv6", "TEXT");
      await addColumn(db, "desk_state_group", "ipv6_updated_at", "INTEGER");

      // 顺手做一次性的脏数据修复(settings 表已经建好,标记写在里面)
      await repairBrokenWall(db);

      // 全建好了,记下版本号:下一个 isolate 只查这一行就能直接收工
      await db
        .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(SCHEMA_KEY, SCHEMA_VERSION, Date.now())
        .run();
      await markOk();
    })().catch((err) => {
      schemaReady = null; // 失败就下次重来,不要把错误缓存住
      throw err;
    });
  }
  return schemaReady;
}

/* ============================================================
   账号 / 会话
   ============================================================ */

export const COOKIE_NAME = "c103_session";
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 登录状态保留 90 天

export const ROLE_OWNER = "owner";
export const ROLE_ADMIN = "admin";
export const ROLE_AI = "ai";
export const ROLE_MEMBER = "member";

/* ============================================================
   用户组
   users.role 现在可以是一串用户组名,用逗号分隔,比如 "admin,class1",
   表示这个人同时属于 class1 和它的子组 admin。判断权限一律用「属于某个组」,
   不再用字符串相等 —— 这样同一个组挪到哪个层级下都不会掉权限。
   ============================================================ */
/* "admin,class1" → ["admin", "class1"],去重、去空、统一小写 */
export function rolesOf(value) {
  const raw = Array.isArray(value) ? value.join(",") : String(value == null ? "" : value);
  const out = [];
  raw.split(",").forEach(function (part) {
    const name = part.trim().toLowerCase();
    if (name && out.indexOf(name) === -1) out.push(name);
  });
  return out;
}

/* 这个人属不属于某个组(接受用户对象,也接受裸的 role 字符串) */
export function hasRole(userOrRole, name) {
  const target = String(name || "").trim().toLowerCase();
  if (!target) return false;
  if (userOrRole && typeof userOrRole === "object" && Array.isArray(userOrRole.roles) && userOrRole.roles.length) {
    return userOrRole.roles.indexOf(target) !== -1;
  }
  const value = typeof userOrRole === "string" ? userOrRole : userOrRole && userOrRole.role;
  return rolesOf(value).indexOf(target) !== -1;
}

/* 展示用的主身份:服主 > 管理员 > 其他组 > 普通成员。
   前端老代码读的是 user.role,这里保证它的含义不变 */
export function primaryRole(value) {
  const list = rolesOf(value);
  if (list.indexOf(ROLE_OWNER) !== -1) return ROLE_OWNER;
  if (list.indexOf(ROLE_ADMIN) !== -1) return ROLE_ADMIN;
  return list.length ? list[0] : ROLE_MEMBER;
}

/* 判断角色列表里是否含 AI(AI 不算人,排序和 @ 都要排除) */
export function isAiRole(value) {
  return hasRole(value, ROLE_AI);
}

/* 会话 Cookie:httpOnly 让 JS 读不到(防 XSS 偷 token),
   SameSite=Lax 挡掉跨站请求伪造,Secure 只在 https 下发送 */
export function sessionCookie(token, maxAgeSec) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

/* 用户名规则:2~16 位,中文 / 字母 / 数字 / 下划线 */
export const USERNAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9_]{2,16}$/;

/* ============================================================
   班级信息(年级 + 班号)
   注册时必填;老账号也得补上。没登记的账号只能看、不能写,
   和游客一个待遇 —— 见 classGate。
   ============================================================ */

export const GRADES = ["高一", "高二", "高三"];

/* 班号:1~99 的整数,存 INTEGER 列 */
export function classNo(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 && n <= 99 ? n : 0;
}

/* 年级 + 班号 → 「高一(3)班」。缺一个就返回空串 */
export function classLabel(grade, no) {
  const g = String(grade == null ? "" : grade).trim();
  const n = classNo(no);
  return GRADES.indexOf(g) >= 0 && n ? `${g}(${n})班` : "";
}

/* 学号:4~20 位数字 / 字母,统一去掉首尾空白 */
export const STUDENT_NO_RE = /^[0-9A-Za-z]{4,20}$/;
export function studentNoClean(value) {
  return String(value == null ? "" : value).trim();
}

/* 学号只在「同一个用户组」里查重(member 组例外,可以重复):
   逐个比对同学号的其它账号,只要和自己有共同的非 member 用户组,就算冲突。
   返回冲突的组名,没冲突返回空串。
   注册时组是 member,所以天然不会撞;挪组 / 改组时才会真正查。 */
export async function studentNoClash(db, no, groups, exceptId) {
  const target = studentNoClean(no);
  if (!target) return "";
  const mine = (groups || []).filter((g) => g && g !== ROLE_MEMBER);
  if (!mine.length) return "";
  const rows = await db
    .prepare("SELECT id, role FROM users WHERE student_no = ?")
    .bind(target)
    .all()
    .then((r) => r.results || [])
    .catch(() => []);
  for (const row of rows) {
    if (exceptId && Number(row.id) === Number(exceptId)) continue;
    const theirGroups = rolesOf(row.role).filter((g) => g !== ROLE_MEMBER);
    const shared = theirGroups.filter((g) => mine.indexOf(g) !== -1)[0];
    if (shared) return shared;
  }
  return "";
}

/* 这行 users 记录登记过班级没有 */
export function classReady(row) {
  // 年级 / 班号 / 学号 三样齐了才算登记完成
  return !!classLabel(row && row.grade, row && row.class_no) && !!studentNoClean(row && row.student_no);
}

/* 没登记班级的账号一律按游客对待:只能看,不能发。
   服主 / 管理员豁免 —— 他们本来就该能管事,别把人锁在门外(自己那份班级信息
   在个人中心照样能补)。
   放行返回 null,拦下来返回一个 403 响应,直接 return 出去就行 */
export function classGate(me) {
  if (!me) return fail("登录后才能操作", 401);
  if (isStaff(me)) return null;
  if (!me.classed) {
    return fail("先把班级信息和学号补上：你是几年级几班的、学号是多少？在个人中心填一下就能发了", 403);
  }
  return null;
}

/* 一行 users 记录 → 前端能用的样子(绝不外泄 salt / pass_hash)。
   这个函数只用在「返回给本人」的接口上(登录 / 注册 / 我),
   所以真名一并带上没问题 —— 自己当然看得到自己的真名 */
export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.username,
    // role 仍是「主身份」,老代码不用改;roles 是完整的用户组列表
    role: primaryRole(row.role),
    roles: rolesOf(row.role),
    avatar: row.avatar_key || "",
    signature: row.signature || "",
    banned: row.banned ? 1 : 0,
    verified: row.verified ? 1 : 0,
    real_name: String(row.real_name == null ? "" : row.real_name).trim(),
    // 昵称:全站优先显示的主名,自己当然也看得到
    display_name: String(row.display_name == null ? "" : row.display_name).trim(),
    // 个人主页壁纸 key:自己看自己时带上,方便个人中心回显 / 清除
    wallpaper_key: row.wallpaper_key || "",
    // 班级信息:年级 + 班号,再加上学号,三样齐了 classed 才是 true
    grade: String(row.grade == null ? "" : row.grade).trim(),
    class_no: classNo(row.class_no),
    class_label: classLabel(row.grade, row.class_no),
    classed: classReady(row) ? 1 : 0,
    // 学号:只有本人(这个接口只回给本人)和服主看得到,不跟着公开资料下发
    student_no: studentNoClean(row.student_no),
    // 官方认证头衔:公开信息,自己当然也看得到
    cert_title: String(row.cert_title == null ? "" : row.cert_title).trim(),
    cert_level: certLevel(row.cert_level),
    // 个人主页相册:自己看自己时一并带上,方便直接渲染
    photos: safeParse(row.photos),
  };
}

/* ============================================================
   实名可见性
   规则:真名只给「服主 / 管理员」和「已实名的同学」看。
   没权限的人(游客、还没实名的账号)看到的一律是账号名。
   ============================================================ */

export function canSeeRealName(viewer) {
  return isStaff(viewer) || !!(viewer && viewer.verified);
}

/* 一行 users → 按「看的人」的权限决定带不带真名。
   服主 / 管理员连没审核的真名也看得到(要拿来审核);
   已实名的同学只看得到同样审核通过的人的真名。 */
export function namedUser(row, viewer) {
  if (!row) return null;
  const out = {
    id: row.id,
    name: row.username,
    role: primaryRole(row.role),
    roles: rolesOf(row.role),
    avatar: row.avatar_key || "",
    verified: row.verified ? 1 : 0,
    // 昵称是公开信息,谁都能看,不跟真名一样做权限过滤
    display_name: String(row.display_name == null ? "" : row.display_name).trim(),
    // 认证头衔是公开信息,不跟真名一样做权限过滤
    cert_title: String(row.cert_title == null ? "" : row.cert_title).trim(),
    cert_level: certLevel(row.cert_level),
  };
  const rn = String(row.real_name == null ? "" : row.real_name).trim();
  if (rn) {
    if (isStaff(viewer)) out.real_name = rn;
    else if (viewer && viewer.verified && out.verified) out.real_name = rn;
  }
  return out;
}

/* 一批帖子的作者资料一次查齐,别逐条查库。
   真名按「看的人(viewer)」的权限决定带不带 —— 见 namedUser。
   返回 Map(userId → 作者对象) */
export async function loadAuthors(db, rows, viewer) {
  const uids = [...new Set((rows || []).map((r) => r.user_id).filter(Boolean))];
  const authors = new Map();
  if (!uids.length) return authors;

  const holes = uids.map(() => "?").join(",");
  const { results } = await db
    .prepare(
      `SELECT id, username, role, avatar_key, real_name, verified, display_name, cert_title, cert_level FROM users WHERE id IN (${holes})`
    )
    .bind(...uids)
    .all();
  for (const u of results || []) authors.set(u.id, namedUser(u, viewer));
  return authors;
}

/* 从 Cookie 里认出当前登录的人;没登录或已过期就返回 null。
   顺便把过期的会话删掉,免得 sessions 表越攒越大 */
export async function currentUser(request, env) {
  if (!env.DB) return null;
  const token = readCookie(request, COOKIE_NAME);
  if (!token) return null;

  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.role, u.avatar_key, u.signature, u.banned,
            u.real_name, u.verified, u.display_name, u.wallpaper_key, u.grade, u.class_no, u.student_no,
            u.cert_title, u.cert_level, u.photos, s.expires_at, s.last_seen
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ?`
  )
    .bind(token)
    .first()
    .catch(() => null);

  if (!row) return null;
  if (row.expires_at < Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run().catch(() => {});
    return null;
  }
  // 被封禁的账号等于没登录:留着会话也进不来,顺便把这条废会话清掉
  if (row.banned) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run().catch(() => {});
    return null;
  }
  // 在线状态:每个会话每分钟最多写一次,不用每次请求都写库
  const now = Date.now();
  if (!row.last_seen || now - Number(row.last_seen) > PRESENCE_WRITE_MS) {
    await env.DB.prepare("UPDATE sessions SET last_seen = ? WHERE token = ?")
      .bind(now, token)
      .run()
      .catch(() => {});
  }
  return publicUser(row);
}

/* 用户组 managers 里登记了这个用户 ID 的组名列表。
   user_group.managers 是 JSON 数组字符串（元素可能是数字或字符串 ID）。
   教师端只认这张白名单：组密码登录不算，普通成员也不算。 */
export async function managerGroupsOf(db, userId) {
  if (!db || userId == null) return [];
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const { results } = await db
    .prepare("SELECT name, managers FROM user_group")
    .all()
    .catch(() => ({ results: [] }));
  const out = [];
  for (const row of results || []) {
    const list = safeParse(row.managers);
    if (list.some((v) => Number(v) === id)) out.push(String(row.name || ""));
  }
  return out;
}

/* ============================================================
   组身份(用户组登录)
   ------------------------------------------------------------
   用户组也能当一个"身份"用:服主给组设一个组密码,组里的人
   (或者只知道组密码的人)就能以组身份登录 OptiDesk —— 共享同一份
   桌面数据、下载安装包,但拿不到网站后台权限。
   会话单独一张表、单独一个 Cookie,和个人账号的 Cookie 互不影响。
   ============================================================ */

export const GROUP_COOKIE_NAME = "c103_group";
export const GROUP_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function groupCookie(token, maxAgeSec) {
  return `${GROUP_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export function clearGroupCookie() {
  return `${GROUP_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/* 从 Cookie 认出当前的组身份;没登录、过期或者组密码已被清掉都返回 null */
export async function currentGroup(request, env) {
  if (!env.DB) return null;
  const token = readCookie(request, GROUP_COOKIE_NAME);
  if (!token) return null;

  const row = await env.DB.prepare(
    `SELECT gs.group_name, gs.expires_at, g.pass_hash, g.builtin
       FROM group_sessions gs JOIN user_group g ON g.name = gs.group_name
      WHERE gs.token = ?`
  )
    .bind(token)
    .first()
    .catch(() => null);

  if (!row) return null;
  /* 服主把组密码清了,或者这个组没了:旧会话立刻作废 */
  if (Number(row.expires_at) < Date.now() || !row.pass_hash) {
    await env.DB.prepare("DELETE FROM group_sessions WHERE token = ?").bind(token).run().catch(() => {});
    return null;
  }
  return { name: String(row.group_name || ""), builtin: row.builtin ? 1 : 0 };
}

/* ============================================================
   在线状态 / 点赞批量查询
   列表页一次要几十个用户、几十条帖子,逐条查会打爆数据库,
   所以这些 helper 都只发一条 SQL
   ============================================================ */

/* 5 分钟内有过请求 = 在线 */
export const ONLINE_WINDOW_MS = 5 * 60 * 1000;
/* 每人每分钟最多写一次 last_seen,避免读接口变成写放大 */
export const PRESENCE_WRITE_MS = 60 * 1000;

/* 一批用户里,谁在线。返回 Set(userId) */
export async function onlineUserIds(db, uids, windowMs = ONLINE_WINDOW_MS) {
  const ids = (uids || []).map((n) => parseInt(n, 10)).filter((n) => n > 0);
  const uniq = Array.from(new Set(ids));
  if (!uniq.length) return new Set();
  const holes = uniq.map(() => "?").join(",");
  const now = Date.now();
  const { results } = await db
    .prepare(
      `SELECT DISTINCT user_id FROM sessions
        WHERE user_id IN (${holes}) AND last_seen >= ? AND expires_at > ?`
    )
    .bind(...uniq, now - windowMs, now)
    .all()
    .catch(() => ({ results: [] }));
  return new Set((results || []).map((r) => r.user_id));
}

/* 一批帖子的点赞数。返回 Map(post_id → n) */
export async function likeCounts(db, postIds) {
  const ids = (postIds || []).map((n) => parseInt(n, 10)).filter((n) => n > 0);
  const uniq = Array.from(new Set(ids));
  const out = new Map();
  if (!uniq.length) return out;
  const holes = uniq.map(() => "?").join(",");
  const { results } = await db
    .prepare(`SELECT post_id, COUNT(*) AS n FROM post_likes WHERE post_id IN (${holes}) GROUP BY post_id`)
    .bind(...uniq)
    .all()
    .catch(() => ({ results: [] }));
  for (const r of results || []) out.set(r.post_id, Number(r.n) || 0);
  return out;
}

/* 这批帖子里,我点过赞的。返回 Set(post_id) */
export async function likedBy(db, userId, postIds) {
  const uid = parseInt(userId, 10) || 0;
  const ids = (postIds || []).map((n) => parseInt(n, 10)).filter((n) => n > 0);
  const uniq = Array.from(new Set(ids));
  if (!uid || !uniq.length) return new Set();
  const holes = uniq.map(() => "?").join(",");
  const { results } = await db
    .prepare(`SELECT post_id FROM post_likes WHERE user_id = ? AND post_id IN (${holes})`)
    .bind(uid, ...uniq)
    .all()
    .catch(() => ({ results: [] }));
  return new Set((results || []).map((r) => r.post_id));
}

export function isStaff(user) {
  return hasRole(user, ROLE_OWNER) || hasRole(user, ROLE_ADMIN);
}

/* 只有服主:转移所有权、删账号、改 B2 这类高危操作 */
export function isOwner(user) {
  return hasRole(user, ROLE_OWNER);
}

/* AI 助手那个账号的 id:回复要挂在它名下,才有一个稳定的作者身份。
   老库第一次跑 ensureSchema 时补的行;万一是只读库拿不到,退回 0 */
export async function aiBotId(db) {
  const row = await db
    .prepare("SELECT id FROM users WHERE instr(',' || IFNULL(role, '') || ',', ',ai,') > 0 ORDER BY id LIMIT 1")
    .first()
    .catch(() => null);
  return row ? Number(row.id) || 0 : 0;
}

/* 一个人对外的显示名:昵称 > 真名 > 账号名,和前端 nameOf 保持同一顺序 */
export function displayNameOf(row) {
  if (!row) return "";
  return String(row.display_name || row.real_name || row.username || "").trim();
}

/* 「本班实名视线」:看的人是管理员 / 服主,或者已经通过实名。
   未注册(游客)和登录了但没实名的,在视频 / 图库 / 宿舍风采这些板块
   都算「看不见的人」,只有被管理员标记为 public 的帖子 / 视频能漏出去 */
export function canViewClass(me) {
  return !!me && (isStaff(me) || me.verified === 1);
}

/* 板块级门禁:整个板块(图库、宿舍数据这种)不给未注册 / 未实名的人看。
   放行返回 null,拦下来返回 401(没登录) / 403(没实名),直接 return 出去就行 */
export function sectionGate(me, label) {
  if (!me) return fail("请先登录再查看" + label, 401);
  if (!canViewClass(me)) return fail(label + "仅限已实名的本班同学查看，去个人中心完成实名吧", 403);
  return null;
}

/* 关联表的两个批量查询:一张表只有两列有意义(对象 id + 用户 id),
   点赞 / 收藏都是这个形状,所以抽出来共用,别为每种动作各写一遍 SQL */

function uniqIds(ids) {
  return Array.from(new Set((ids || []).map((n) => parseInt(n, 10)).filter((n) => n > 0)));
}

/* 这批对象各有多少条记录。返回 Map(id → n) */
async function relCounts(db, table, col, ids) {
  const uniq = uniqIds(ids);
  const out = new Map();
  if (!uniq.length) return out;
  const holes = uniq.map(() => "?").join(",");
  const { results } = await db
    .prepare(`SELECT ${col} AS id, COUNT(*) AS n FROM ${table} WHERE ${col} IN (${holes}) GROUP BY ${col}`)
    .bind(...uniq)
    .all()
    .catch(() => ({ results: [] }));
  for (const r of results || []) out.set(r.id, Number(r.n) || 0);
  return out;
}

/* 这批对象里,「我」有记录的。返回 Set(id) */
async function relMine(db, table, col, userId, ids) {
  const uid = parseInt(userId, 10) || 0;
  const uniq = uniqIds(ids);
  if (!uid || !uniq.length) return new Set();
  const holes = uniq.map(() => "?").join(",");
  const { results } = await db
    .prepare(`SELECT ${col} AS id FROM ${table} WHERE user_id = ? AND ${col} IN (${holes})`)
    .bind(uid, ...uniq)
    .all()
    .catch(() => ({ results: [] }));
  return new Set((results || []).map((r) => r.id));
}

export const videoLikeCounts = (db, ids) => relCounts(db, "video_likes", "video_id", ids);
export const videoLikedBy = (db, uid, ids) => relMine(db, "video_likes", "video_id", uid, ids);
export const videoFavCounts = (db, ids) => relCounts(db, "video_favs", "video_id", ids);
export const videoFavedBy = (db, uid, ids) => relMine(db, "video_favs", "video_id", uid, ids);

/* ============================================================
   IP 属地:只解析到省级就停,原始 IP 一个字节都不落库
   ============================================================ */

const CN_REGION = {
  BJ: "北京", TJ: "天津", HE: "河北", SX: "山西", NM: "内蒙古",
  LN: "辽宁", JL: "吉林", HL: "黑龙江", SH: "上海", JS: "江苏",
  ZJ: "浙江", AH: "安徽", FJ: "福建", JX: "江西", SD: "山东",
  HA: "河南", HB: "湖北", HN: "湖南", GD: "广东", GX: "广西",
  HI: "海南", CQ: "重庆", SC: "四川", GZ: "贵州", YN: "云南",
  XZ: "西藏", SN: "陕西", GS: "甘肃", QH: "青海", NX: "宁夏",
  XJ: "新疆", TW: "台湾", HK: "香港", MO: "澳门",
};

const OVERSEAS = {
  US: "美国", JP: "日本", KR: "韩国", SG: "新加坡", MY: "马来西亚",
  TH: "泰国", GB: "英国", FR: "法国", DE: "德国", AU: "澳大利亚",
  CA: "加拿大", RU: "俄罗斯", NZ: "新西兰", IT: "意大利", ES: "西班牙",
};

/* Cloudflare 会在 request.cf 里给出 regionCode(如 ZJ)与 country(如 CN)。
   我们只用它算出「浙江」两个字,原始 IP 不读取、不存储 */
export function regionOf(request) {
  const cf = request.cf || {};
  const code = String(cf.regionCode || "").toUpperCase();
  if (CN_REGION[code]) return CN_REGION[code];
  const country = String(cf.country || "").toUpperCase();
  if (country === "CN") return "中国";
  if (!country) return "";
  return OVERSEAS[country] || "海外";
}

/* 把一页根帖下面所有回复一次捞齐(广度优先,避免逐条查库)。
   返回扁平数组,顺序是「根帖先、同层按时间早晚」 */
export async function loadThread(db, rootIds) {
  const all = [];
  let frontier = rootIds.filter((id) => id);
  while (frontier.length) {
    const holes = frontier.map(() => "?").join(",");
    const { results } = await db
      .prepare(
        `SELECT ${POST_COLS}
           FROM posts
          WHERE parent_id IN (${holes})
          ORDER BY created_at ASC, id ASC`
      )
      .bind(...frontier)
      .all();
    if (!results || !results.length) break;
    all.push(...results);
    frontier = results.map((r) => r.id);
  }
  return all;
}

/* 列表要读的列:集中一处,加字段时不会漏掉某条 SQL */
export const POST_COLS =
  "id, name, body, images, parent_id, user_id, region, reply_to_id, pinned, wall_id, visibility, video_id, gallery_id, created_at";

/* 一行数据库记录 → 前端要的样子 */
export function toPost(row) {
  return {
    id: row.id,
    name: row.name,
    body: row.body,
    images: safeParse(row.images).filter((k) => IMAGE_KEY_RE.test(k)),
    user_id: row.user_id || 0,
    region: row.region || "",
    parent_id: row.parent_id || 0, // 回复带这个,后台审核靠它认出「这是一条回复」
    reply_to_id: row.reply_to_id || 0,
    pinned: row.pinned ? 1 : 0,
    wall_id: row.wall_id || 0,
    video_id: row.video_id || 0,
    gallery_id: row.gallery_id || 0,
    visibility: row.visibility === "class" ? "class" : "public",
    created_at: row.created_at,
  };
}

/* 一行 videos 记录 → 前端要的样子。file 是 B2 key,
   前端统一用 /api/videos/file/<file> 取流,不用关心存在哪儿 */
export function toVideo(row) {
  return {
    id: row.id,
    user_id: row.user_id || 0,
    title: row.title || "",
    body: row.body || "",
    file: row.b2_key || "",
    cover: row.cover_key || "",
    mime: row.mime || "video/mp4",
    size: Number(row.size) || 0,
    duration: Number(row.duration) || 0,
    width: Number(row.width) || 0,
    height: Number(row.height) || 0,
    visibility: row.visibility === "class" ? "class" : "public",
    created_at: row.created_at,
  };
}

/* ============================================================
   用量统计
   ============================================================ */

/* 按「北京时间的自然日」归堆。库里存的是毫秒时间戳,
   直接切 UTC 日期会把凌晨 0~8 点的访问算到前一天去 */
export function dayKey(ts = Date.now(), shiftDays = 0) {
  const t = Number(ts) + 8 * 3600 * 1000 + shiftDays * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/* 记一次页面浏览。挂在 /api/auth/me 上顺带完成,
   所以统计本身不会给页面多添一个网络请求;
   也可以用 waitUntil 丢到后台,不拖慢响应 */
export function recordView(env, request, me, waitUntil) {
  if (!env.DB) return;
  const job = doRecordView(env, request, me).catch(() => {
    /* 统计是附带的事,出任何错都不能影响正常请求 */
  });
  if (waitUntil) waitUntil(job);
}

async function doRecordView(env, request, me) {
  const url = new URL(request.url);
  const raw = url.searchParams.get("p");
  if (!raw) return;

  // 只留路径:去掉查询串、结尾的 .html 和斜杠,页面改名也不会把统计拆散
  let path = String(raw).split("?")[0].split("#")[0].trim().slice(0, 60);
  if (!path) return;
  if (!path.startsWith("/")) path = "/" + path;
  path = path.replace(/\.html$/, "");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  if (!path) path = "/";

  const day = dayKey();
  const cid = (url.searchParams.get("v") || "").slice(0, 40);

  const jobs = [
    env.DB.prepare(
      `INSERT INTO pageviews (day, path, hits) VALUES (?, ?, 1)
       ON CONFLICT(day, path) DO UPDATE SET hits = hits + 1`
    )
      .bind(day, path)
      .run()
      .catch(() => {}),
  ];

  // 同一个人一天只算一次访客:登录了按账号算,没登录按设备随机 id 算
  const who = me ? "u" + me.id : cid ? "c" + cid : "";
  if (who) {
    jobs.push(
      env.DB.prepare("INSERT OR IGNORE INTO daily_visitors (day, who) VALUES (?, ?)")
        .bind(day, who)
        .run()
        .catch(() => {})
    );
  }

  await Promise.all(jobs);
}

/* settings 表里存一行(用量看板的 Cloudflare Token 就用它) */
export async function putSetting(db, key, value) {
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(key, String(value == null ? "" : value), Date.now())
    .run();
}

export async function delSetting(db, key) {
  await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export async function getSetting(db, key) {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first()
    .catch(() => null);
  return row ? String(row.value || "") : "";
}

/* ============================================================
   互动通知
   谁回复了我的帖子 / 谁在我主页留言 / 谁赞了我 —— 记一行给「我」。
   自己对自己做的事不记;通知只是锦上添花,失败一律吞掉,绝不影响主流程。
   ============================================================ */

export async function notify(db, opts) {
  const userId = parseInt(opts.userId, 10) || 0;
  const actorId = parseInt(opts.actorId, 10) || 0;
  if (!userId || userId === actorId) return;
  try {
    await db
      .prepare(
        `INSERT INTO notifications (user_id, actor_id, type, post_id, wall_id, reply_id, video_id, gallery_id, excerpt, read, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .bind(
        userId,
        actorId,
        String(opts.type || ""),
        parseInt(opts.postId, 10) || null,
        parseInt(opts.wallId, 10) || null,
        parseInt(opts.replyId, 10) || null,
        parseInt(opts.videoId, 10) || null,
        parseInt(opts.galleryId, 10) || null,
        String(opts.excerpt || "").slice(0, 120),
        Date.now()
      )
      .run();
  } catch (e) {
    /* 记不上就算了,别让通知拖垮正经业务 */
  }
}

/* ============================================================
   问卷
   题目只有两种:choice(单选) / text(填空)。
   questions 存 JSON:[{type, title, options:[...]}]
   ============================================================ */

export const SURVEY_MAX_QUESTIONS = 30;
export const SURVEY_MAX_OPTIONS = 10;
export const SURVEY_MAX_TITLE = 60;
export const SURVEY_MAX_INTRO = 500;

/* 把前端传上来的题目数组规整成能入库的形状。
   有问题返回 { error },没问题返回 { questions } */
export function normQuestions(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) return { error: "问卷至少要有一道题" };
  if (list.length > SURVEY_MAX_QUESTIONS)
    return { error: `一份问卷最多 ${SURVEY_MAX_QUESTIONS} 道题` };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const q = list[i] || {};
    const type = q.type === "choice" ? "choice" : q.type === "text" ? "text" : "";
    if (!type) return { error: `第 ${i + 1} 题的类型不对（只能是单选或填空）` };
    const title = String(q.title || "").trim().slice(0, 120);
    if (!title) return { error: `第 ${i + 1} 题还没写题目` };
    if (type === "text") {
      out.push({ type, title, options: [] });
      continue;
    }
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => String(o == null ? "" : o).trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, SURVEY_MAX_OPTIONS);
    if (options.length < 2) return { error: `第 ${i + 1} 题是单选题，至少要两个选项` };
    out.push({ type, title, options });
  }
  return { questions: out };
}

/* 把传上来的答案按题目校验一遍,返回干净数组;不合格返回 { error } */
export function normAnswers(questions, input) {
  const answers = Array.isArray(input) ? input : [];
  if (answers.length !== questions.length) return { error: "每道题都要答完才能提交" };
  const out = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i] || {};
    const a = answers[i];
    if (q.type === "choice") {
      const n = typeof a === "number" ? a : parseInt(a, 10);
      if (!Number.isInteger(n) || n < 0 || n >= (q.options || []).length)
        return { error: `第 ${i + 1} 题还没选` };
      out.push(n);
    } else {
      const t = String(a == null ? "" : a).trim().slice(0, 500);
      if (!t) return { error: `第 ${i + 1} 题还没填` };
      out.push(t);
    }
  }
  return { answers: out };
}
