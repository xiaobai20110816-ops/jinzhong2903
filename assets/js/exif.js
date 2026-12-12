/* ============================================================
   103 · 照片分享 · EXIF 相机信息
   ------------------------------------------------------------
   只读 JPEG 的 APP1/Exif 段，取相机、镜头、快门、光圈、ISO、
   拍摄时间；GPS 等位置信息一律不读、不存、不上传。
   share-admin.js 在上传前调用，随 finish 一起写进 D1。
   ============================================================ */
(function (root) {
  "use strict";

  const TAG_MAKE = 0x010f;
  const TAG_MODEL = 0x0110;
  const TAG_DATETIME = 0x0132;
  const TAG_EXIF_IFD = 0x8769;
  const TAG_EXPOSURE = 0x829a;
  const TAG_FNUMBER = 0x829d;
  const TAG_ISO = 0x8827;
  const TAG_DT_ORIG = 0x9003;
  const TAG_FOCAL = 0x920a;
  const TAG_LENS = 0xa434;

  function readAscii(dv, off, count) {
    let s = "";
    for (let i = 0; i < count; i++) {
      const c = dv.getUint8(off + i);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s.replace(/\s+/g, " ").trim();
  }

  function typeSize(type) {
    if (type === 1 || type === 2 || type === 7) return 1;
    if (type === 3) return 2;
    if (type === 4 || type === 9) return 4;
    if (type === 5 || type === 10) return 8;
    return 0;
  }

  function readValue(dv, type, count, off, u16, u32) {
    if (type === 2) {
      if (off + count > dv.byteLength) return undefined;
      return readAscii(dv, off, count);
    }
    if (type === 3) {
      return count === 1 && off + 2 <= dv.byteLength ? u16(off) : undefined;
    }
    if (type === 4) {
      return count === 1 && off + 4 <= dv.byteLength ? u32(off) : undefined;
    }
    if (type === 5) {
      if (count !== 1 || off + 8 > dv.byteLength) return undefined;
      const num = u32(off);
      const den = u32(off + 4);
      return den ? num / den : undefined;
    }
    return undefined;
  }

  function readIfd(dv, off, base, u16, u32, out) {
    if (off + 2 > dv.byteLength) return;
    const n = u16(off);
    if (n > 512) return; // 明显异常，直接放弃
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > dv.byteLength) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const count = u32(e + 4);
      const size = typeSize(type) * count;
      if (!size) continue;
      const valueOff = size > 4 ? base + u32(e + 8) : e + 8;
      try {
        const v = readValue(dv, type, count, valueOff, u16, u32);
        if (v !== undefined) out[tag] = v;
      } catch (err) {
        /* 单个标签坏了不影响其他标签 */
      }
    }
  }

  function parseTiff(dv, base) {
    if (base + 8 > dv.byteLength) return null;
    const bom = dv.getUint16(base);
    let le;
    if (bom === 0x4949) le = true;
    else if (bom === 0x4d4d) le = false;
    else return null;

    const u16 = (o) => (o + 2 <= dv.byteLength ? dv.getUint16(o, le) : 0);
    const u32 = (o) => (o + 4 <= dv.byteLength ? dv.getUint32(o, le) : 0);

    if (u16(base + 2) !== 0x002a) return null;
    const ifd0 = base + u32(base + 4);

    const tags = {};
    readIfd(dv, ifd0, base, u16, u32, tags);

    const exifTags = {};
    const exifPtr = tags[TAG_EXIF_IFD];
    if (typeof exifPtr === "number" && exifPtr > 0) {
      readIfd(dv, base + exifPtr, base, u16, u32, exifTags);
    }

    const make = String(tags[TAG_MAKE] || "");
    const model = String(tags[TAG_MODEL] || "");
    // "NIKON CORPORATION" → "NIKON"、"OLYMPUS IMAGING CORP." → "OLYMPUS"
    const brand = make
      .replace(/\b(CORPORATION|CORP|INC|CO|LTD|COMPANY|IMAGING|CAMERA|DIGITAL)\b\.?/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    let camera = "";
    if (model && brand && model.toLowerCase().indexOf(brand.toLowerCase()) === 0) {
      camera = model; // 型号里已经带品牌，不再重复
    } else {
      camera = [brand || make, model].filter(Boolean).join(" ");
    }

    const lens = String(exifTags[TAG_LENS] || "");
    const focal = Number(exifTags[TAG_FOCAL]);
    const fnumber = Number(exifTags[TAG_FNUMBER]);
    const exposure = Number(exifTags[TAG_EXPOSURE]);
    const iso = Number(exifTags[TAG_ISO]);

    const out = {};
    if (camera) out.camera = camera.slice(0, 80);
    if (lens) out.lens = lens.slice(0, 80);
    if (focal > 0) out.focal = trim(focal) + "mm";
    if (fnumber > 0) out.aperture = "f/" + trim(fnumber);
    if (exposure > 0) out.shutter = fmtShutter(exposure);
    if (iso > 0) out.iso = String(iso);

    const dt = String(exifTags[TAG_DT_ORIG] || tags[TAG_DATETIME] || "");
    const shot = fmtDate(dt);
    if (shot) out.shot_at = shot;

    return Object.keys(out).length ? out : null;
  }

  function trim(n) {
    return String(Math.round(n * 10) / 10).replace(/\.0$/, "");
  }

  function fmtShutter(t) {
    if (!t || !isFinite(t)) return "";
    if (t >= 1) return trim(t) + "s";
    const inv = Math.round(1 / t);
    return inv > 0 ? "1/" + inv + "s" : "";
  }

  function fmtDate(s) {
    // "2026:05:01 12:34:56" → "2026-05-01 12:34"
    const m = String(s || "").match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return "";
    return m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5];
  }

  async function read(file) {
    try {
      const type = String((file && file.type) || "").toLowerCase();
      const name = String((file && file.name) || "").toLowerCase();
      const raw = /\.arw$/.test(name) || /arw/.test(type);
      if (!raw) {
        if (type && type !== "image/jpeg" && type !== "image/jpg") return null;
        if (!type && name && !/\.jpe?g$/.test(name)) return null;
      }

      // EXIF 基本都在文件头部，读前 256KB 足够
      const buf = await file.slice(0, 256 * 1024).arrayBuffer();
      const dv = new DataView(buf);

      // ARW 本身就是 TIFF 容器，直接从偏移 0 读 IFD
      if (dv.byteLength >= 8) {
        const bom = dv.getUint16(0);
        if (bom === 0x4949 || bom === 0x4d4d) return parseTiff(dv, 0);
      }

      if (dv.byteLength < 4 || dv.getUint16(0) !== 0xffd8) return null;

      let off = 2;
      while (off + 4 <= dv.byteLength) {
        if (dv.getUint8(off) !== 0xff) {
          off++;
          continue;
        }
        const marker = dv.getUint8(off + 1);
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) break; // 到 SOS/EOI 就不会再有元数据了
        const len = dv.getUint16(off + 2);
        if (len < 2) break;
        if (marker === 0xe1 && off + 10 <= dv.byteLength) {
          const p = off + 4;
          // "Exif\0\0"
          if (dv.getUint32(p) === 0x45786966 && dv.getUint16(p + 4) === 0) {
            return parseTiff(dv, p + 6);
          }
        }
        off += 2 + len;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  const api = { read: read };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.C103Exif = api;
})(typeof window !== "undefined" ? window : globalThis);
