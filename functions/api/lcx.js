/* ============================================================
   卢辰奚生日页 · 蛋糕层 + 弹幕祝福
   ------------------------------------------------------------
   GET  /api/lcx                    → { total, layers[], pool[] }
   GET  /api/lcx?action=danmaku&n=  → { items:[{name,text}] }
   POST /api/lcx {action:"send", name, text}
                                    → { ok, total, layer }

   表格：
   lcx_blessings  200 条随机祝福语池（首次访问自动写入）
   lcx_cakes      每送出一条祝福 = 一层蛋糕
   ============================================================ */

const WISHES = [
  "生日快乐，新的一岁也要开开心心",
  "今天所有的蛋糕都归你",
  "愿你许的每个愿望都悄悄成真",
  "新的一岁，烦恼自动清零",
  "生日快乐，往后每天都有好事发生",
  "愿你被这个世界温柔以待",
  "希望你今年笑的时间比去年更长",
  "生日快乐，作业少一点，快乐多一点",
  "愿你想要的都能得到，喜欢的都能长久",
  "新的一岁，继续做闪闪发光的自己",
  "生日快乐，吃好睡好，万事顺意",
  "愿你前程似锦，归途有风",
  "希望你每天醒来都有期待",
  "生日快乐，愿你被爱，也学会爱",
  "愿你眼里有光，心里有海",
  "新的一岁，运气一路绿灯",
  "生日快乐，往后余生都是上坡路",
  "愿你保持热爱，奔赴下一场山海",
  "希望你的快乐不用假装",
  "生日快乐，愿你永远有底气说不",
  "愿你身边一直是喜欢的人",
  "新的一岁，慢慢来，一切都来得及",
  "生日快乐，愿你的努力都有回响",
  "愿你永远有重新开始的勇气",
  "希望你被生活偏爱",
  "生日快乐，今天你最大",
  "愿你今后的每一天都比昨天更自在",
  "新的一岁，愿你所求皆如愿",
  "生日快乐，愿你的世界一直晴朗",
  "愿你走路带风，心里有光",
  "希望你永远年轻，永远热泪盈眶",
  "生日快乐，愿你和喜欢的一切在一起",
  "愿你被好运追着跑",
  "新的一岁，愿你更自由",
  "生日快乐，愿所有的遗憾都变成惊喜的铺垫",
  "愿你活得认真，笑得放肆",
  "希望你一直是那个有趣的少年",
  "生日快乐，愿你的名字总被温柔念起",
  "新的一岁，愿你不负自己",
  "生日快乐，愿你有酒有肉有朋友",
];

const SUBJECTS = ["卢辰奚", "辰奚", "小朋友", "十六岁的你", "今天的小寿星"];

/* 40 × 5 = 正好 200 条 */
function seedList() {
  const out = [];
  for (const s of SUBJECTS) for (const w of WISHES) out.push(s + "，" + w + "。");
  return out;
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const fail = (msg, status = 400) => json({ ok: false, error: msg }, status);

function clean(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS lcx_blessings (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS lcx_cakes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL)"
    ),
  ]);

  const row = await db.prepare("SELECT COUNT(*) AS n FROM lcx_blessings").first();
  const have = Number((row && row.n) || 0);
  if (have !== 200) {
    await db.prepare("DELETE FROM lcx_blessings").run();
    const list = seedList().slice(0, 200);
    const stmts = list.map((t) => db.prepare("INSERT INTO lcx_blessings (text) VALUES (?)").bind(t));
    for (let i = 0; i < stmts.length; i += 100) {
      await db.batch(stmts.slice(i, i + 100));
    }
  }
  schemaReady = true;
}

async function totalOf(db) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM lcx_cakes").first();
  return Number((r && r.n) || 0);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.DB) return fail("数据库未绑定", 503);

  try {
    await ensureSchema(env.DB);
  } catch (e) {
    return fail("初始化失败：" + (e && e.message ? e.message : e), 500);
  }

  const db = env.DB;
  const url = new URL(request.url);

  /* ---------------- 读 ---------------- */
  if (request.method === "GET") {
    const action = String(url.searchParams.get("action") || "");

    if (action === "danmaku") {
      const n = Math.min(60, Math.max(6, parseInt(url.searchParams.get("n"), 10) || 24));
      const layers = await db
        .prepare("SELECT name, text FROM lcx_cakes ORDER BY RANDOM() LIMIT ?")
        .bind(n)
        .all();
      const pool = await db
        .prepare("SELECT text FROM lcx_blessings ORDER BY RANDOM() LIMIT ?")
        .bind(n)
        .all();
      const items = [];
      for (const r of layers.results || []) items.push({ name: r.name, text: r.text });
      for (const r of pool.results || []) items.push({ name: "", text: r.text });
      // 打乱
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      return json({ ok: true, items: items.slice(0, n * 2) });
    }

    const total = await totalOf(db);
    const rows = await db
      .prepare("SELECT id, name, text, created_at FROM lcx_cakes ORDER BY id DESC LIMIT 40")
      .all();
    const pool = await db
      .prepare("SELECT text FROM lcx_blessings ORDER BY RANDOM() LIMIT 12")
      .all();
    return json({
      ok: true,
      total,
      layers: (rows.results || []).map((r) => ({
        id: r.id,
        name: r.name,
        text: r.text,
        at: r.created_at,
      })),
      pool: (pool.results || []).map((r) => r.text),
    });
  }

  /* ---------------- 写：送出一层 ---------------- */
  if (request.method === "POST") {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return fail("请求体不是 JSON");
    }
    if (String(body.action || "send") !== "send") return fail("未知动作");

    const name = clean(body.name, 12) || "匿名同学";
    let text = clean(body.text, 60);
    if (!text) {
      const pick = await db
        .prepare("SELECT text FROM lcx_blessings ORDER BY RANDOM() LIMIT 1")
        .first();
      text = (pick && pick.text) || "生日快乐！";
    }

    const at = Date.now();
    await db
      .prepare("INSERT INTO lcx_cakes (name, text, created_at) VALUES (?, ?, ?)")
      .bind(name, text, at)
      .run();

    const total = await totalOf(db);
    return json({ ok: true, total, layer: { name, text, at } });
  }

  return fail("不支持的方法", 405);
}
