/* ============================================================
   103 · 超高清 TIFF（金字塔分块）读取与瓦片解码
   ------------------------------------------------------------
   只支持网站需要的目标结构：
   - TIFF / BigTIFF
   - 分块（tiled）
   - 至少 2 层金字塔（overviews，IFD 链或 SubIFD 都行）
   - 压缩：Deflate / LZW / 不压缩
   - 8-bit 或 16-bit、灰度 / RGB / RGBA、chunky
   其它结构一律抛出 TiffError，message 是给人看的中文。
   ============================================================ */

const TYPE_SIZE = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2,
  9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8,
};

const COMPRESSION_NAME = {
  1: "不压缩",
  2: "CCITT",
  3: "CCITT",
  4: "CCITT",
  5: "LZW",
  6: "旧式 JPEG",
  7: "JPEG",
  8: "Deflate",
  32773: "PackBits",
  32946: "Deflate",
};

const SUPPORTED_COMP = { 1: true, 5: true, 8: true, 32946: true };

export class TiffError extends Error {
  constructor(message) {
    super(message);
    this.name = "TiffError";
  }
}

/* ---------------------------------------------------------- 基础 */

function u16(b, o, le) { return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]; }
function u32(b, o, le) {
  return le
    ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u64(b, o, le) {
  let lo, hi;
  if (le) { lo = u32(b, o, true); hi = u32(b, o + 4, true); }
  else { hi = u32(b, o, false); lo = u32(b, o + 4, false); }
  return hi * 4294967296 + lo;
}

function scalarOf(type, bytes, le, count) {
  if (type === 3) return u16(bytes, 0, le);
  if (type === 4 || type === 13) return u32(bytes, 0, le);
  if (type === 16 || type === 18) return u64(bytes, 0, le);
  if (type === 1) return bytes[0];
  return 0;
}

function valuesOf(type, bytes, le, count) {
  const out = [];
  const size = TYPE_SIZE[type] || 1;
  for (let i = 0; i < count; i++) {
    const o = i * size;
    if (type === 3) out.push(u16(bytes, o, le));
    else if (type === 4 || type === 13) out.push(u32(bytes, o, le));
    else if (type === 16 || type === 18) out.push(u64(bytes, o, le));
    else if (type === 1 || type === 7) out.push(bytes[o]);
    else if (type === 2) {
      let s = "";
      for (let k = 0; k < size; k++) {
        const c = bytes[o + k];
        if (!c) break;
        s += String.fromCharCode(c);
      }
      out.push(s);
    }
  }
  return out;
}

/* ---------------------------------------------------------- IFD */

async function readIfd(reader, off, hdr) {
  const le = hdr.le;
  const cntSize = hdr.big ? 8 : 2;
  const cntBuf = await reader.read(off, cntSize);
  if (cntBuf.length < cntSize) throw new TiffError("TIFF 结构不完整：读不到 IFD 条目数");
  const n = hdr.big ? u64(cntBuf, 0, le) : u16(cntBuf, 0, le);
  if (!n || n > 1024) throw new TiffError("TIFF 的 IFD 条目数异常（" + n + "），文件可能损坏");

  const es = hdr.big ? 20 : 12;
  const nextSize = hdr.big ? 8 : 4;
  const body = await reader.read(off + cntSize, n * es + nextSize);
  if (body.length < n * es + nextSize) throw new TiffError("TIFF 的 IFD 数据不完整，文件可能损坏");

  const inlineSize = hdr.big ? 8 : 4;
  const tags = {};
  for (let i = 0; i < n; i++) {
    const e = i * es;
    const tag = u16(body, e, le);
    const type = u16(body, e + 2, le);
    const count = hdr.big ? u64(body, e + 4, le) : u32(body, e + 4, le);
    const size = (TYPE_SIZE[type] || 1) * count;
    const voff = e + (hdr.big ? 12 : 8);
    if (size <= inlineSize) {
      tags[tag] = { type, count, inline: body.slice(voff, voff + inlineSize) };
    } else {
      tags[tag] = {
        type,
        count,
        offset: hdr.big ? u64(body, voff, le) : u32(body, voff, le),
      };
    }
  }

  const nOff = n * es;
  const next = hdr.big ? u64(body, nOff, le) : u32(body, nOff, le);
  return { tags, next };
}

async function tagValues(reader, tag, hdr) {
  if (!tag) return [];
  const total = (TYPE_SIZE[tag.type] || 1) * tag.count;
  let bytes;
  if (tag.inline) {
    bytes = tag.inline.slice(0, total);
  } else {
    bytes = await reader.read(tag.offset, total);
  }
  if (bytes.length < total) throw new TiffError("TIFF 标签数据不完整，文件可能损坏");
  return valuesOf(tag.type, bytes, hdr.le, tag.count);
}

async function tagScalar(reader, tag, hdr, def) {
  if (!tag) return def;
  const total = (TYPE_SIZE[tag.type] || 1) * tag.count;
  let bytes;
  if (tag.inline) bytes = tag.inline.slice(0, total);
  else bytes = await reader.read(tag.offset, total);
  if (!bytes.length) return def;
  return scalarOf(tag.type, bytes, hdr.le, tag.count);
}

/* ---------------------------------------------------------- 层 */

async function parseLevel(reader, ifd, hdr) {
  const t = ifd.tags;
  if (!t[256] || !t[257]) return null;

  const w = await tagScalar(reader, t[256], hdr, 0);
  const h = await tagScalar(reader, t[257], hdr, 0);
  if (!w || !h) return null;

  const tw = await tagScalar(reader, t[322], hdr, 0);
  const th = await tagScalar(reader, t[323], hdr, 0);
  // 没有瓦片标签的 IFD（缩略图 / 蒙版）直接跳过，后面再判断整体是不是分块
  if (!tw || !th) return null;

  if (!t[324] || !t[325]) {
    throw new TiffError("这张 TIFF 缺少瓦片索引（TileOffsets/TileByteCounts），文件可能不完整。");
  }

  const compression = await tagScalar(reader, t[259], hdr, 1);
  const samples = await tagScalar(reader, t[277], hdr, 1);
  const planar = await tagScalar(reader, t[284], hdr, 1);
  const predictor = await tagScalar(reader, t[317], hdr, 1);
  const photometric = await tagScalar(reader, t[262], hdr, 2);
  const sampleFormat = await tagScalar(reader, t[339], hdr, 1);
  const bitsArr = t[258] ? await tagValues(reader, t[258], hdr) : [1];
  const bits = bitsArr[0];
  if (bitsArr.some((b) => b !== bits)) {
    throw new TiffError("这张 TIFF 每个通道的位深不一致，暂不支持。请导出统一的 8-bit 或 16-bit。");
  }

  const cols = Math.ceil(w / tw);
  const rows = Math.ceil(h / th);
  const need = cols * rows;
  if (t[324].count < need || t[325].count < need) {
    throw new TiffError(
      "第 " + w + "×" + h + " 层的瓦片索引不完整（需要 " + need + " 个，实际 " +
      Math.min(t[324].count, t[325].count) + " 个），文件可能损坏。"
    );
  }

  const defOf = (tag) => ({
    type: tag.type,
    offset: tag.inline ? null : tag.offset,
    // 进 KV 前必须变成普通数组，Uint8Array 经 JSON 会变成对象
    inline: tag.inline ? Array.from(tag.inline) : null,
  });

  return {
    w, h, tw, th, cols, rows,
    compression, samples, planar, predictor, photometric, sampleFormat, bits,
    offPos: defOf(t[324]),
    cntPos: defOf(t[325]),
  };
}

/* ---------------------------------------------------------- 主入口 */

export async function readTiffMeta(reader) {
  const head = await reader.read(0, 16);
  if (head.length < 8) throw new TiffError("文件太小，不是有效的 TIFF。");

  const le = head[0] === 0x49 && head[1] === 0x49;
  const be = head[0] === 0x4d && head[1] === 0x4d;
  if (!le && !be) throw new TiffError("这不是有效的 TIFF 文件：文件头既不是 II 也不是 MM。");

  const magic = u16(head, 2, le);
  let big = false;
  let ifd0 = 0;
  if (magic === 42) {
    ifd0 = u32(head, 4, le);
  } else if (magic === 43) {
    big = true;
    ifd0 = u64(head, 8, le);
  } else {
    throw new TiffError("这不是有效的 TIFF 文件：版本号是 " + magic + "，应为 42（TIFF）或 43（BigTIFF）。");
  }
  if (!ifd0) throw new TiffError("TIFF 里没有图像目录（IFD0 为空）。");

  const hdr = { le, big };
  const levels = [];
  const seen = new Set();
  const queue = [ifd0];
  let guard = 0;
  let sawImage = false;

  while (queue.length && guard++ < 40) {
    const off = queue.shift();
    if (!off || seen.has(off)) continue;
    seen.add(off);

    const ifd = await readIfd(reader, off, hdr);
    if (ifd.tags[256] && ifd.tags[257]) {
      sawImage = true;
      const lv = await parseLevel(reader, ifd, hdr);
      if (lv) levels.push(lv);
    }
    if (ifd.tags[330]) {
      const subs = await tagValues(reader, ifd.tags[330], hdr);
      for (const s of subs) if (s) queue.push(s);
    }
    if (ifd.next) queue.push(ifd.next);
  }

  if (!levels.length) {
    throw new TiffError(
      sawImage
        ? "这张 TIFF 不是分块（tiled）格式，网站需要按瓦片读取。请在导出时勾选 TILED=YES（GDAL/QGIS 的创建选项）后重试。"
        : "TIFF 里没有找到图像数据。"
    );
  }

  levels.sort((a, b) => b.w - a.w || b.h - a.h);
  const uniq = [];
  for (const lv of levels) {
    if (!uniq.some((u) => u.w === lv.w && u.h === lv.h && u.tw === lv.tw && u.th === lv.th)) {
      uniq.push(lv);
    }
  }

  if (uniq.length < 2) {
    throw new TiffError(
      "这张 TIFF 只有 1 层，没有金字塔（overviews）。网站需要至少 2 层的分块 TIFF；请用你的工作流生成金字塔后重新上传。"
    );
  }

  const ref = uniq[0];

  if (!SUPPORTED_COMP[ref.compression]) {
    const name = COMPRESSION_NAME[ref.compression] || ("编号 " + ref.compression);
    throw new TiffError(
      "这张 TIFF 的压缩方式是 " + name + "，暂不支持。请导出 Deflate（ZIP）或 LZW 压缩的分块 TIFF。"
    );
  }
  if (ref.planar !== 1) {
    throw new TiffError("这张 TIFF 是分平面（Planar=2）存储，暂不支持。请导出 chunky（交错）格式。");
  }
  if (ref.sampleFormat !== 1) {
    throw new TiffError("这张 TIFF 的采样格式不是无符号整数（SampleFormat=" + ref.sampleFormat + "），暂不支持。");
  }
  if (ref.bits !== 8 && ref.bits !== 16) {
    throw new TiffError("这张 TIFF 的位深是 " + ref.bits + "-bit，暂不支持。请导出 8-bit 或 16-bit。");
  }
  if (ref.samples !== 1 && ref.samples !== 3 && ref.samples !== 4) {
    throw new TiffError("这张 TIFF 有 " + ref.samples + " 个通道，暂不支持。请导出灰度、RGB 或 RGBA。");
  }
  if (ref.photometric !== 1 && ref.photometric !== 2) {
    throw new TiffError(
      "这张 TIFF 的颜色模式是 Photometric=" + ref.photometric + "，暂不支持。请导出灰度或 RGB。"
    );
  }
  if (ref.predictor !== 1 && ref.predictor !== 2) {
    throw new TiffError("这张 TIFF 使用了 Predictor=" + ref.predictor + "，暂不支持。请导出 Predictor=1 或 2。");
  }
  if (ref.tw !== ref.th) {
    throw new TiffError("这张 TIFF 的瓦片不是正方形（" + ref.tw + "×" + ref.th + "），暂不支持。请导出 256×256 或 512×512 的方形瓦片。");
  }
  if (ref.tw < 16 || ref.tw > 1024) {
    throw new TiffError("这张 TIFF 的瓦片尺寸是 " + ref.tw + "×" + ref.th + "，超出支持范围（16~1024）。");
  }

  for (const lv of uniq) {
    if (lv.compression !== ref.compression) {
      throw new TiffError(
        "金字塔各层的压缩方式不一致（" + COMPRESSION_NAME[ref.compression] + " / " +
        (COMPRESSION_NAME[lv.compression] || lv.compression) + "），请统一后重新导出。"
      );
    }
    if (lv.samples !== ref.samples || lv.bits !== ref.bits || lv.planar !== ref.planar) {
      throw new TiffError("金字塔各层的通道数 / 位深 / 平面方式不一致，请统一后重新导出。");
    }
    if (lv.tw !== ref.tw || lv.th !== ref.th) {
      throw new TiffError("金字塔各层的瓦片尺寸不一致，请统一为 " + ref.tw + "×" + ref.th + " 后重新导出。");
    }
    if (lv.predictor !== ref.predictor || lv.photometric !== ref.photometric) {
      throw new TiffError("金字塔各层的 Predictor / 颜色模式不一致，请统一后重新导出。");
    }
  }

  const full = uniq[0];
  const totalPixels = full.w * full.h;
  return {
    width: full.w,
    height: full.h,
    tileWidth: ref.tw,
    tileHeight: ref.th,
    compression: ref.compression,
    predictor: ref.predictor,
    photometric: ref.photometric,
    samples: ref.samples,
    bits: ref.bits,
    planar: 1,
    littleEndian: le,
    bigtiff: big,
    pixels: totalPixels,
    levels: uniq.map((lv) => ({
      w: lv.w, h: lv.h, tw: lv.tw, th: lv.th, cols: lv.cols, rows: lv.rows,
      offPos: lv.offPos, cntPos: lv.cntPos,
    })),
    createdAt: Date.now(),
  };
}

/* ---------------------------------------------------------- 瓦片索引 */

async function readIndexValue(reader, pos, type, index, le) {
  const size = TYPE_SIZE[type] || 4;
  let base;
  let inline = null;
  if (pos.inline) { inline = pos.inline; base = 0; }
  else base = pos.offset;
  const bytes = inline
    ? inline.slice(index * size, index * size + size)
    : await reader.read(base + index * size, size);
  if (bytes.length < size) throw new TiffError("瓦片索引超出文件范围，TIFF 可能损坏。");
  return scalarOf(type, bytes, le, 1);
}

export async function readTileRange(reader, meta, levelIndex, tileIndex) {
  const lv = meta.levels[levelIndex];
  if (!lv) throw new TiffError("金字塔层不存在。");
  const off = await readIndexValue(reader, lv.offPos, lv.offPos.type, tileIndex, meta.littleEndian);
  const len = await readIndexValue(reader, lv.cntPos, lv.cntPos.type, tileIndex, meta.littleEndian);
  if (!off || !len) throw new TiffError("这个瓦片是空的。");
  return { offset: off, length: len };
}

/* ---------------------------------------------------------- 解压 / 解码 */

async function pump(bytes, Ctor, format) {
  const cs = new Ctor(format);
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflate(bytes) {
  try {
    return await pump(bytes, DecompressionStream, "deflate");
  } catch (e) {
    return await pump(bytes, DecompressionStream, "deflate-raw");
  }
}

function lzwDecode(input, expected) {
  const out = new Uint8Array(Math.max(1024, expected || input.length * 4));
  let outPos = 0;
  let bitPos = 0;
  let width = 9;
  let dict = [];
  for (let i = 0; i < 256; i++) dict[i] = [i];
  dict[256] = null;
  dict[257] = null;
  let next = 258;
  let prev = null;

  const readCode = () => {
    if (bitPos + width > input.length * 8) return -1;
    let code = 0;
    for (let i = 0; i < width; i++) {
      const byte = input[bitPos >> 3];
      const bit = (byte >> (7 - (bitPos & 7))) & 1;
      code = (code << 1) | bit;
      bitPos++;
    }
    return code;
  };

  for (;;) {
    const code = readCode();
    if (code < 0) break;
    if (code === 256) {
      dict = [];
      for (let i = 0; i < 256; i++) dict[i] = [i];
      dict[256] = null;
      dict[257] = null;
      next = 258;
      width = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;

    let entry;
    if (dict[code]) entry = dict[code];
    else if (code === next && prev) entry = prev.concat(prev[0]);
    else throw new TiffError("LZW 瓦片数据损坏，解压失败。");

    for (let i = 0; i < entry.length; i++) {
      if (outPos >= out.length) return out.slice(0, outPos);
      out[outPos++] = entry[i];
    }

    if (prev) {
      dict[next++] = prev.concat(entry[0]);
      if (next === (1 << width) - 1 && width < 12) width++;
    }
    prev = entry;
  }
  return out.slice(0, outPos);
}

function undoPredictor(raw, tw, th, samples, bits, le) {
  const bytesPer = bits === 16 ? 2 : 1;
  const rowBytes = tw * samples * bytesPer;
  if (bits === 16) {
    for (let y = 0; y < th; y++) {
      const row = y * rowBytes;
      for (let i = samples; i < tw * samples; i++) {
        const p = row + i * 2;
        const prev = row + (i - samples) * 2;
        const cur = le ? raw[p] | (raw[p + 1] << 8) : (raw[p] << 8) | raw[p + 1];
        const before = le ? raw[prev] | (raw[prev + 1] << 8) : (raw[prev] << 8) | raw[prev + 1];
        const v = (cur + before) & 0xffff;
        if (le) {
          raw[p] = v & 0xff;
          raw[p + 1] = v >> 8;
        } else {
          raw[p] = v >> 8;
          raw[p + 1] = v & 0xff;
        }
      }
    }
  } else {
    for (let y = 0; y < th; y++) {
      const row = y * rowBytes;
      for (let i = samples; i < tw * samples; i++) {
        raw[row + i] = (raw[row + i] + raw[row + i - samples]) & 0xff;
      }
    }
  }
  return raw;
}

function toPixels(raw, tw, th, samples, bits, le) {
  const px = tw * th;
  const outSamples = samples === 1 ? 3 : samples === 4 ? 4 : 3;
  const out = new Uint8Array(px * outSamples);
  const step = bits === 16 ? 2 : 1;

  for (let p = 0; p < px; p++) {
    const src = p * samples * step;
    const dst = p * outSamples;
    if (samples === 1) {
      let g;
      if (bits === 16) g = raw[src + (le ? 1 : 0)];
      else g = raw[src];
      out[dst] = g;
      out[dst + 1] = g;
      out[dst + 2] = g;
    } else {
      for (let c = 0; c < outSamples; c++) {
        const s = src + c * step;
        out[dst + c] = bits === 16 ? raw[s + (le ? 1 : 0)] : raw[s];
      }
    }
  }
  return { pixels: out, samples: outSamples };
}

/* ---------------------------------------------------------- PNG */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function be32(n) {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function chunk(type, data) {
  const t = new Uint8Array([...type].map((c) => c.charCodeAt(0)));
  const body = new Uint8Array(t.length + data.length);
  body.set(t, 0);
  body.set(data, t.length);
  const crc = crc32(body);
  const out = new Uint8Array(4 + body.length + 4);
  out.set(be32(data.length), 0);
  out.set(body, 4);
  out.set(be32(crc), 4 + body.length);
  return out;
}

async function encodePng(pixels, w, h, samples) {
  const colorType = samples === 4 ? 6 : 2;
  const rowBytes = w * samples;
  const raw = new Uint8Array((rowBytes + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (rowBytes + 1)] = 0;
    raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
  }
  const compressed = await pump(raw, CompressionStream, "deflate");

  const ihdr = new Uint8Array(13);
  ihdr.set(be32(w), 0);
  ihdr.set(be32(h), 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", compressed), chunk("IEND", new Uint8Array(0))];
  let total = 0;
  for (const p of parts) total += p.length;
  const png = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { png.set(p, pos); pos += p.length; }
  return png;
}

/* ---------------------------------------------------------- 解码入口 */

export async function decodeTile(meta, levelIndex, compressed) {
  const lv = meta.levels[levelIndex];
  if (!lv) throw new TiffError("金字塔层不存在。");
  const expected = lv.tw * lv.th * meta.samples * (meta.bits === 16 ? 2 : 1);

  let raw;
  if (meta.compression === 1) {
    raw = compressed;
  } else if (meta.compression === 5) {
    raw = lzwDecode(compressed, expected);
  } else if (meta.compression === 8 || meta.compression === 32946) {
    raw = await inflate(compressed);
  } else {
    throw new TiffError("不支持的压缩方式。");
  }

  if (raw.length < expected) {
    throw new TiffError(
      "瓦片解压后长度不对（需要 " + expected + " 字节，实际 " + raw.length + "），文件可能损坏。"
    );
  }

  if (meta.predictor === 2) {
    raw = undoPredictor(raw.subarray(0, expected), lv.tw, lv.th, meta.samples, meta.bits, meta.littleEndian);
  }

  const out = toPixels(raw, lv.tw, lv.th, meta.samples, meta.bits, meta.littleEndian);
  return encodePng(out.pixels, lv.tw, lv.th, out.samples);
}
