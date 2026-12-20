/* ============================================================
   103 纪事 · Backblaze B2 客户端
   ------------------------------------------------------------
   为什么用 B2:KV 单值上限 25MiB,视频根本放不下;R2 要绑卡,
   B2 不要。B2 是 Cloudflare Bandwidth Alliance 成员,B2 → CF
   这段流量免费,所以「Function 代理 + 边缘缓存」不花出流量钱。

   为什么不是「公开桶 + CDN 直连」:
   B2 现在不允许没有付款记录的新账号把桶设成 allPublic
   (b2_update_bucket 直接回 no_payment_history)。学生没有信用卡,
   所以桶只能是私有的,由本站 Function 签名去 B2 取流再转发,
   顺手写进 caches.default,同一张图第二次打开就走边缘缓存。

   这里手写两套调用:
   1) 原生 B2 API —— 只用来「测试连接(验证密钥 + 列桶)」
      鉴权是最朴素的 Basic(keyID:applicationKey)。
   2) S3 兼容 API —— 上传 / 读取 / 删除,用 AWS SigV4 签名,
      路径走 path-style:https://s3.<region>.backblazeb2.com/<桶>/<key>

   注意:主应用程序密钥(keyID = 12 位账号 ID)不能用于 S3 接口,
   B2 会回 InvalidAccessKeyId / Malformed Access Key Id。
   必须去控制台 Application Keys 里单独建一把,S3 用它的 keyID。

   文件名以下划线开头,不会被当成路由。
   ============================================================ */

import { getSetting } from "./_utils.js";

const TE = new TextEncoder();

/* ---------- 小工具 ---------- */

const toHex = (buf) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256hex(data) {
  const input = typeof data === "string" ? TE.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", input));
}

export async function hmacSha256(key, data) {
  const k = typeof key === "string" ? TE.encode(key) : key;
  const d = typeof data === "string" ? TE.encode(data) : data;
  const ck = await crypto.subtle.importKey(
    "raw",
    k,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", ck, d));
}

/* keyID / applicationKey 都是十六进制 ASCII,直接 btoa 就是合法的 Basic 凭据 */
const b64 = (s) => btoa(s);

/* ---------- 配置读取:环境变量优先,回落 D1 settings ---------- */

const FIELDS = {
  keyId: ["B2_KEY_ID", "b2_key_id"],
  appKey: ["B2_APP_KEY", "b2_app_key"],
  endpoint: ["B2_ENDPOINT", "b2_endpoint"],
  bucket: ["B2_BUCKET", "b2_bucket"],
};

export const B2_SETTING_KEYS = Object.values(FIELDS).map((p) => p[1]);

/* 用户可能粘成 "s3.us-west-004.backblazeb2.com" 或带 http:// 或带结尾斜杠,统一成 https://host */
function normalizeEndpoint(v) {
  let s = String(v || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return s ? "https://" + s : "";
}

export function regionOfEndpoint(endpoint) {
  const host = String(endpoint || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const parts = host.split(".");
  // s3.us-west-004.backblazeb2.com → us-west-004
  return parts.length > 1 ? parts[1] : "";
}

export async function b2Config(env, db) {
  const out = { keyId: "", appKey: "", endpoint: "", bucket: "" };
  for (const field of Object.keys(FIELDS)) {
    const [envName, dbName] = FIELDS[field];
    let v = env && env[envName] ? String(env[envName]).trim() : "";
    if (!v && db) v = ((await getSetting(db, dbName).catch(() => "")) || "").trim();
    out[field] = v;
  }
  out.endpoint = normalizeEndpoint(out.endpoint);
  out.bucket = out.bucket.replace(/\s+/g, "");
  out.region = regionOfEndpoint(out.endpoint);
  out.ready = !!(out.keyId && out.appKey && out.endpoint && out.bucket);
  return out;
}

/* ---------- key 约定 ----------
   库里存的 key 是 <hex>.full.jpg / <hex>.thumb.jpg;
   存到 B2 的原图会多一个 "b2-" 前缀,用来区分「在 KV 还是在 B2」。
   B2 里的对象名 = "img/" + 去掉前缀的 key(1:1 可逆,不用额外加列)。 */

export const B2_PREFIX = "b2-";

export function isB2Key(key) {
  return typeof key === "string" && key.startsWith(B2_PREFIX);
}

export function b2ObjectName(dbKey) {
  return "img/" + String(dbKey).slice(B2_PREFIX.length);
}

/* 视频单独一个前缀,存到 B2 的目录也分开("video/")。
   视频体积大,一律走 B2,不进 KV,所以前缀是在上传时就写死的。
   库里存的 b2_key 就是带前缀的这一串,对象名 1:1 可逆。 */
export const B2V_PREFIX = "b2v-";

export function isVideoKey(key) {
  return typeof key === "string" && key.startsWith(B2V_PREFIX);
}

export function videoObjectName(dbKey) {
  return "video/" + String(dbKey).slice(B2V_PREFIX.length);
}

/* ---------- SigV4 签名 ---------- */

/* AWS SigV4 的 URI 编码：encodeURIComponent 不转义 ! ' ( ) *，
   但 B2 重算签名时会把它们转成 %21 %27 %28 %29 %2A，
   只要 query 里出现这些字符（例如附件名 filename*=UTF-8''…）签名就会对不上。 */
function awsEncode(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function canonicalQuery(params) {
  const keys = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .sort();
  return keys.map((k) => awsEncode(k) + "=" + awsEncode(params[k])).join("&");
}

async function signV4({ method, host, path, query, region, keyId, appKey, bodyBytes, unsignedPayload }) {
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = unsignedPayload
    ? "UNSIGNED-PAYLOAD"
    : await sha256hex(bodyBytes || new Uint8Array(0));

  const canonicalHeaders =
    "host:" + host + "\n" +
    "x-amz-content-sha256:" + payloadHash + "\n" +
    "x-amz-date:" + amzDate + "\n";
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  const canonicalRequest = [
    method,
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256("AWS4" + appKey, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return {
    amzDate,
    payloadHash,
    authorization:
      "AWS4-HMAC-SHA256 Credential=" + keyId + "/" + scope +
      ", SignedHeaders=" + signedHeaders +
      ", Signature=" + signature,
  };
}

/* 把 S3 的错误 XML 抠成一句人话 */
async function s3Error(res) {
  const text = await res.text().catch(() => "");
  const code = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || "";
  const msg = (text.match(/<Message>([^<]+)<\/Message>/) || [])[1] || "";
  // 最常见的坑:拿主应用程序密钥(keyID = 12 位账号 ID)来签 S3,B2 一律回这句
  if (code === "InvalidAccessKeyId")
    return "B2 不认这把密钥。S3 接口要用「Application Keys」里单独建的那把（keyID 是 24 位左右的一长串，不是 12 位的账号 ID）；主密钥只能用于原生接口";
  if (code || msg) return "B2 拒绝了这次请求：" + [code, msg].filter(Boolean).join(" · ");
  if (res.status === 403) return "B2 拒绝了这次请求（403）：密钥没有这个桶的权限，或桶名 / Endpoint 写错了";
  return "B2 返回 HTTP " + res.status;
}

/* ---------- S3 兼容接口 ---------- */

async function s3Request(cfg, opts) {
  const host = String(cfg.endpoint).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const region = cfg.region;
  const key = opts.key || "";
  const path =
    "/" + cfg.bucket + (key ? "/" + key.split("/").map(encodeURIComponent).join("/") : "");
  const query = canonicalQuery(opts.query || {});
  const bodyBytes =
    opts.body == null ? null : typeof opts.body === "string" ? TE.encode(opts.body) : opts.body;

  const sig = await signV4({
    method: opts.method,
    host,
    path,
    query,
    region,
    keyId: cfg.keyId,
    appKey: cfg.appKey,
    bodyBytes,
    unsignedPayload: !!opts.unsignedPayload,
  });

  const headers = {
    authorization: sig.authorization,
    "x-amz-date": sig.amzDate,
    "x-amz-content-sha256": sig.payloadHash,
  };
  if (opts.contentType) headers["content-type"] = opts.contentType;
  // 额外的头(range 之类)不参与签名,B2 只要求 host / x-amz-* 进签名
  if (opts.extraHeaders) {
    for (const k of Object.keys(opts.extraHeaders)) headers[k] = opts.extraHeaders[k];
  }

  return fetch("https://" + host + path + (query ? "?" + query : ""), {
    method: opts.method,
    headers,
    body: opts.bodyStream || bodyBytes || undefined,
  });
}

export async function s3Put(cfg, key, bytes, contentType) {
  const res = await s3Request(cfg, {
    method: "PUT",
    key,
    body: bytes,
    contentType: contentType || "application/octet-stream",
  });
  if (!res.ok) throw new Error(await s3Error(res));
  return true;
}

/* 流式 PUT：请求体直接从浏览器流转给 B2，不读进 Worker 内存，也不做 SHA256 */
export async function s3PutStream(cfg, key, body, contentLength, contentType) {
  const res = await s3Request(cfg, {
    method: "PUT",
    key,
    bodyStream: body,
    contentType: contentType || "application/octet-stream",
    unsignedPayload: true,
  });
  if (!res.ok) throw new Error(await s3Error(res));
  return true;
}

/* ---------- 分片上传（B2 S3 Multipart） ----------
   浏览器只和本站 Function 通信，Function 再调 B2，
   所以不需要给桶配 CORS，也不受单次 5GB PUT 的限制。 */

export async function s3CreateMultipart(cfg, key) {
  const res = await s3Request(cfg, { method: "POST", key, query: { uploads: "" }, body: "" });
  if (!res.ok) throw new Error(await s3Error(res));
  const text = await res.text();
  const m = text.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!m) throw new Error("B2 没有返回 UploadId");
  return m[1];
}

export async function s3UploadPart(cfg, key, uploadId, partNumber, bytes) {
  const res = await s3Request(cfg, {
    method: "PUT",
    key,
    query: { partNumber: String(partNumber), uploadId: uploadId },
    body: bytes,
    contentType: "application/octet-stream",
  });
  if (!res.ok) throw new Error(await s3Error(res));
  const etag = res.headers.get("etag") || "";
  if (!etag) throw new Error("B2 没有返回分片 ETag");
  return etag;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function s3CompleteMultipart(cfg, key, uploadId, parts) {
  const list = parts
    .slice()
    .sort((a, b) => a.partNumber - b.partNumber)
    .map(
      (p) =>
        "<Part><PartNumber>" +
        p.partNumber +
        "</PartNumber><ETag>" +
        xmlEscape(p.etag) +
        "</ETag></Part>"
    )
    .join("");
  const xml = "<CompleteMultipartUpload>" + list + "</CompleteMultipartUpload>";
  const res = await s3Request(cfg, {
    method: "POST",
    key,
    query: { uploadId: uploadId },
    body: xml,
    contentType: "application/xml",
  });
  if (!res.ok) throw new Error(await s3Error(res));
  const body = await res.text();
  if (/<Error>/i.test(body)) {
    const code = (body.match(/<Code>([^<]+)<\/Code>/) || [])[1] || "";
    const msg = (body.match(/<Message>([^<]+)<\/Message>/) || [])[1] || "";
    throw new Error("B2 合并失败：" + [code, msg].filter(Boolean).join(" · "));
  }
  return true;
}

export async function s3AbortMultipart(cfg, key, uploadId) {
  const res = await s3Request(cfg, {
    method: "DELETE",
    key,
    query: { uploadId: uploadId },
  });
  if (!res.ok && res.status !== 404) throw new Error(await s3Error(res));
  return true;
}

/* 读一个对象,把 B2 的原始响应交回去(状态码 / 头 / body 流都不动)。
   桶是私有的,所以必须带着签名来取;range 直接透传,视频才能拖动进度。 */
export function s3Get(cfg, key, range) {
  return s3Request(cfg, {
    method: "GET",
    key,
    extraHeaders: range ? { range: range } : null,
  });
}

export async function s3Delete(cfg, key) {
  const res = await s3Request(cfg, { method: "DELETE", key });
  // 404 = 本来就没有,当成删成功
  if (!res.ok && res.status !== 404) throw new Error(await s3Error(res));
  return true;
}

/* 只问对象在不在:HEAD 不读 body,比 GET 轻得多 */
export async function s3Head(cfg, key) {
  const res = await s3Request(cfg, { method: "HEAD", key });
  return res.ok;
}

/* 测试连接:列 1 个对象。能过就说明 SigV4 签名、桶名、Endpoint 全都对 */
export async function s3Probe(cfg) {
  const res = await s3Request(cfg, {
    method: "GET",
    query: { "list-type": "2", "max-keys": "1" },
  });
  if (!res.ok) throw new Error(await s3Error(res));
  const text = await res.text();
  const n = (text.match(/<Key>/g) || []).length;
  return { objects: n };
}

/* 数一数桶里存了多少、占多大。分页翻到翻完为止(最多 10 页 = 1 万个对象,
   这个量级的班级站点早就超了,再多也没必要为了看板把接口拖慢)。
   顺便按前缀把「视频 / 图片」分开算,看板上好一眼看出空间都花在哪 */
export async function s3Usage(cfg, maxPages = 10) {
  let token = "";
  let objects = 0;
  let bytes = 0;
  let pages = 0;
  let truncated = false;
  const byPrefix = {};

  for (let i = 0; i < maxPages; i++) {
    const query = { "list-type": "2", "max-keys": "1000" };
    if (token) query["continuation-token"] = token;

    const res = await s3Request(cfg, { method: "GET", query });
    if (!res.ok) throw new Error(await s3Error(res));
    const text = await res.text();
    pages++;

    // 一条对象长这样:<Contents><Key>video/x.mp4</Key>…<Size>123</Size></Contents>
    for (const block of text.split("<Contents>").slice(1)) {
      const key = (block.match(/<Key>([\s\S]*?)<\/Key>/) || [])[1] || "";
      const size = parseInt((block.match(/<Size>(\d+)<\/Size>/) || [])[1], 10) || 0;
      objects++;
      bytes += size;
      const dir = key.indexOf("video/") === 0 ? "video" : key.indexOf("img/") === 0 ? "img" : "other";
      if (!byPrefix[dir]) byPrefix[dir] = { objects: 0, bytes: 0 };
      byPrefix[dir].objects++;
      byPrefix[dir].bytes += size;
    }

    truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text);
    if (!truncated) break;
    token =
      (text.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/) || [])[1] || "";
    if (!token) {
      truncated = false;
      break;
    }
  }

  return { objects, bytes, pages, truncated, byPrefix };
}

/* 列出一个前缀下的对象(S3 ListObjectsV2),供 /1 后台分页浏览用。
   返回 key / size / lastModified / etag,以及是否还有下一页的 token。 */
export async function s3List(cfg, prefix = "", maxKeys = 200, token = "") {
  const query = { "list-type": "2", "max-keys": String(maxKeys) };
  if (prefix) query.prefix = prefix;
  if (token) query["continuation-token"] = token;

  const res = await s3Request(cfg, { method: "GET", query });
  if (!res.ok) throw new Error(await s3Error(res));
  const text = await res.text();

  const items = [];
  for (const block of text.split("<Contents>").slice(1)) {
    const key = xmlUnescape((block.match(/<Key>([\s\S]*?)<\/Key>/) || [])[1] || "");
    const size = parseInt((block.match(/<Size>(\d+)<\/Size>/) || [])[1], 10) || 0;
    const lastModified = (block.match(/<LastModified>([\s\S]*?)<\/LastModified>/) || [])[1] || "";
    const etag = ((block.match(/<ETag>([\s\S]*?)<\/ETag>/) || [])[1] || "").replace(/&quot;/g, '"');
    items.push({ key, size, lastModified, etag });
  }

  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text);
  const next = truncated
    ? (text.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/) || [])[1] || ""
    : "";
  return { items, truncated, next };
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/* 生成预签名 URL。
   安装包一百多 MB，Worker 的请求体上限放不下，所以让本机直接 PUT 到 B2；
   下载也直接 302 到 B2，避免 Worker 长时间转发大文件。 */
export async function s3Presign(cfg, method, key, expires, filename) {
  const host = String(cfg.endpoint).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const upper = String(method || "GET").toUpperCase();
  const path =
    "/" + cfg.bucket + (key ? "/" + key.split("/").map(encodeURIComponent).join("/") : "");

  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + "/" + cfg.region + "/s3/aws4_request";
  const maxAge = Math.max(60, Math.min(604800, parseInt(expires, 10) || 900));

  const query = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": cfg.keyId + "/" + scope,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(maxAge),
    "X-Amz-SignedHeaders": "host",
  };
  if (filename) {
    // ASCII 兜底 + RFC 5987 中文名，浏览器优先用 filename*
    const clean = String(filename).replace(/["\\\r\n]/g, "").trim() || "download";
    const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
    query["response-content-disposition"] =
      'attachment; filename="' + ascii + "\"; filename*=UTF-8''" + encodeURIComponent(clean);
  }

  const queryStr = canonicalQuery(query);
  const canonicalRequest = [
    upper,
    path,
    queryStr,
    "host:" + host + "\n",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256("AWS4" + cfg.appKey, dateStamp);
  const kRegion = await hmacSha256(kDate, cfg.region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return "https://" + host + path + "?" + queryStr + "&X-Amz-Signature=" + signature;
}

/* ---------- 原生 B2 API(授权 / 列桶) ---------- */

const API_ROOT = "https://api.backblazeb2.com";

export async function b2Authorize(keyId, appKey) {
  const headers = { authorization: "Basic " + b64(keyId + ":" + appKey) };

  // 先试 v3:v3 会直接给出 S3 Endpoint(s3ApiUrl),省得用户自己猜区域
  let res = await fetch(API_ROOT + "/b2api/v3/b2_authorize_account", { headers });
  let d = await res.json().catch(() => ({}));
  if (!res.ok && (res.status === 404 || d.code === "bad_request")) {
    res = await fetch(API_ROOT + "/b2api/v2/b2_authorize_account", { headers });
    d = await res.json().catch(() => ({}));
  }
  if (!res.ok) {
    throw new Error(
      res.status === 401
        ? "keyID 或 applicationKey 不对（B2 返回 401）"
        : "B2 授权失败：" + (d.message || d.code || "HTTP " + res.status)
    );
  }

  const st = (d.apiInfo && d.apiInfo.storageApi) || {};
  const allowed = st.allowed || d.allowed || {};
  return {
    accountId: d.accountId || "",
    token: d.authorizationToken || "",
    apiUrl: st.apiUrl || d.apiUrl || "",
    downloadUrl: st.downloadUrl || d.downloadUrl || "",
    s3ApiUrl: st.s3ApiUrl || d.s3ApiUrl || "",
    allowedBucket: allowed.bucketName || "",
    capabilities: (st.capabilities || allowed.capabilities || []).slice(0, 40),
  };
}

async function nativeCall(auth, name, body) {
  const res = await fetch(auth.apiUrl + "/b2api/v3/" + name, {
    method: "POST",
    headers: {
      authorization: auth.token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body || {}),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      "B2 " + name + " 失败：" + (d.message || d.code || "HTTP " + res.status)
    );
  }
  return d;
}

/* 列桶。只为「体检」用,真正干活的是下面的 S3 接口。
   注意:限定到某个桶的 Application Key 必须带上 bucketName,
   否则 B2 不区分「没权限」和「没指定桶」,统一回 401 unauthorized。 */
export async function b2ListBuckets(auth, bucketName) {
  const body = { accountId: auth.accountId };
  if (bucketName) body.bucketName = bucketName;
  const d = await nativeCall(auth, "b2_list_buckets", body);
  return (d.buckets || []).map((b) => ({
    id: b.bucketId || "",
    name: b.bucketName || "",
    type: b.bucketType || "",
    public: b.bucketType === "allPublic",
  }));
}
