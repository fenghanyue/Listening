/**
 * 本地音频工具模块（零依赖、离线可用，网页版与安卓 APK 共用）：
 * 1. 纯前端二进制标签解析：MP3 (ID3v2)、FLAC (STREAMINFO/Vorbis/PICTURE)、OGG (Vorbis/Opus)、M4A/MP4 (atoms)、WAV (RIFF)
 * 2. .lrc 歌词解码（UTF-8 / BOM / GB18030 自动回退）与文件名兜底解析
 * 3. 本地音频独立存储库（IndexedDB：listening-local-library 与兜底库 listening-local-blobs）
 * 4. 每条本地音频独立断点进度读写（localStorage：listening-local-progress-v1）
 */
(function (root) {
  'use strict';

  const AUDIO_EXTS = new Set(['mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'webm']);
  const LOCAL_DB_NAME = 'listening-local-library';
  const LOCAL_DB_VERSION = 1;
  const LOCAL_TRACKS_STORE = 'tracks';
  const LOCAL_FOLDERS_STORE = 'folders';
  const LOCAL_BLOBS_DB = 'listening-local-blobs';
  const LOCAL_BLOBS_STORE = 'blobs';
  const LOCAL_PROGRESS_KEY = 'listening-local-progress-v1';
  const RESUME_MIN_SEC = 5;
  const RESUME_END_MARGIN_SEC = 10;
  const MAX_TAG_READ_BYTES = 4 * 1024 * 1024;

  function fileExt(name) {
    const s = String(name || '');
    const i = s.lastIndexOf('.');
    return i > 0 ? s.slice(i + 1).toLowerCase() : '';
  }

  function isAudioFile(name, mime) {
    const ext = fileExt(name);
    if (AUDIO_EXTS.has(ext)) return true;
    return typeof mime === 'string' && /^audio\//i.test(mime);
  }

  function isLrcFile(name) {
    return fileExt(name) === 'lrc';
  }

  function fileBaseKey(name) {
    const s = String(name || '').trim();
    const slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    const base = slash >= 0 ? s.slice(slash + 1) : s;
    const dot = base.lastIndexOf('.');
    return (dot > 0 ? base.slice(0, dot) : base).trim().toLowerCase();
  }

  function parseFilenameMeta(filename) {
    const s = String(filename || '').trim();
    const slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    const base = slash >= 0 ? s.slice(slash + 1) : s;
    const dot = base.lastIndexOf('.');
    const stem = (dot > 0 ? base.slice(0, dot) : base).trim();
    const m = stem.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (m) {
      return { artist: m[1].trim(), title: m[2].trim() };
    }
    return { title: stem || base || 'Untitled', artist: '' };
  }

  function decodeLrcBytes(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    if (!bytes.length) return '';
    // UTF-16 BOM detection
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2)).replace(/^\uFEFF/, '');
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2)).replace(/^\uFEFF/, '');
    }
    const body = (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
      ? bytes.subarray(3) : bytes;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(body).replace(/^\uFEFF/, '');
    } catch (e) {
      try {
        return new TextDecoder('gb18030').decode(body).replace(/^\uFEFF/, '');
      } catch (e2) {
        return new TextDecoder('utf-8').decode(body).replace(/^\uFEFF/, '');
      }
    }
  }

  function readU16BE(b, o) { return (b[o] << 8) | b[o + 1]; }
  function readU32BE(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function readU32LE(b, o) { return (b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0)) >>> 0; }
  function readSyncsafe(b, o) { return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f); }
  function readAscii(b, o, len) {
    let s = '';
    const end = Math.min(b.length, o + len);
    for (let i = o; i < end; i++) s += String.fromCharCode(b[i]);
    return s;
  }

  function decodeId3Text(enc, bytes) {
    if (!bytes || !bytes.length) return '';
    let out = '';
    if (enc === 0) {
      // ISO-8859-1（部分中文老 MP3 会把 GBK 字节标成 0，优先按 UTF-8/GB18030 智能解）
      let hasHigh = false;
      for (let i = 0; i < bytes.length; i++) { if (bytes[i] >= 0x80) { hasHigh = true; break; } }
      if (!hasHigh) {
        out = readAscii(bytes, 0, bytes.length);
      } else {
        try { out = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
        catch (e) {
          try { out = new TextDecoder('gb18030').decode(bytes); }
          catch (e2) { out = new TextDecoder('iso-8859-1').decode(bytes); }
        }
      }
    } else if (enc === 1) {
      if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        out = new TextDecoder('utf-16be').decode(bytes.subarray(2));
      } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        out = new TextDecoder('utf-16le').decode(bytes.subarray(2));
      } else {
        out = new TextDecoder('utf-16le').decode(bytes);
      }
    } else if (enc === 2) {
      out = new TextDecoder('utf-16be').decode(bytes);
    } else {
      out = new TextDecoder('utf-8').decode(bytes);
    }
    return out.replace(/\u0000+$/g, '').trim();
  }

  function findNullTerminator(bytes, start, wide) {
    if (wide) {
      for (let i = start; i + 1 < bytes.length; i += 2) {
        if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
      }
      return bytes.length;
    }
    for (let i = start; i < bytes.length; i++) {
      if (bytes[i] === 0) return i;
    }
    return bytes.length;
  }

  function parseId3v2(bytes, out) {
    if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return false;
    const ver = bytes[3];
    if (ver < 2 || ver > 4) return false;
    const flags = bytes[5];
    const tagSize = readSyncsafe(bytes, 6);
    const tagEnd = Math.min(bytes.length, 10 + tagSize);
    let pos = 10;
    if ((flags & 0x40) && pos + 4 <= tagEnd) {
      const extSize = ver === 4 ? readSyncsafe(bytes, pos) : readU32BE(bytes, pos);
      pos += ver === 4 ? extSize : extSize + 4;
    }
    const headerLen = ver === 2 ? 6 : 10;
    while (pos + headerLen <= tagEnd) {
      if (bytes[pos] === 0) break;
      let frameId, frameSize;
      if (ver === 2) {
        frameId = readAscii(bytes, pos, 3);
        frameSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      } else {
        frameId = readAscii(bytes, pos, 4);
        frameSize = ver === 4 ? readSyncsafe(bytes, pos + 4) : readU32BE(bytes, pos + 4);
      }
      pos += headerLen;
      if (frameSize <= 0 || pos + frameSize > tagEnd) break;
      const data = bytes.subarray(pos, pos + frameSize);
      pos += frameSize;

      if (frameId === 'TIT2' || frameId === 'TT2') {
        const v = decodeId3Text(data[0], data.subarray(1));
        if (v) out.title = v;
      } else if (frameId === 'TPE1' || frameId === 'TP1') {
        const v = decodeId3Text(data[0], data.subarray(1));
        if (v) out.artist = v;
      } else if (frameId === 'TALB' || frameId === 'TAL') {
        const v = decodeId3Text(data[0], data.subarray(1));
        if (v) out.album = v;
      } else if (frameId === 'USLT' || frameId === 'ULT') {
        if (data.length > 4) {
          const enc = data[0];
          const wide = enc === 1 || enc === 2;
          const descEnd = findNullTerminator(data, 4, wide);
          const textStart = descEnd + (wide ? 2 : 1);
          if (textStart < data.length) {
            const v = decodeId3Text(enc, data.subarray(textStart));
            if (v && !out.lrc) out.lrc = v;
          }
        }
      } else if (frameId === 'APIC' && !out.coverBytes) {
        if (data.length > 4) {
          const enc = data[0];
          const mimeEnd = findNullTerminator(data, 1, false);
          let mime = readAscii(data, 1, mimeEnd - 1).trim() || 'image/jpeg';
          if (mime === 'JPG' || mime === 'jpg') mime = 'image/jpeg';
          const picTypePos = mimeEnd + 1;
          const wide = enc === 1 || enc === 2;
          const descEnd = findNullTerminator(data, picTypePos + 1, wide);
          const imgStart = descEnd + (wide ? 2 : 1);
          if (imgStart < data.length) {
            out.coverBytes = data.slice(imgStart);
            out.coverMime = /^image\//i.test(mime) ? mime : 'image/jpeg';
          }
        }
      } else if (frameId === 'PIC' && !out.coverBytes) {
        if (data.length > 6) {
          const enc = data[0];
          const fmt = readAscii(data, 1, 3).toLowerCase();
          const mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
          const wide = enc === 1 || enc === 2;
          const descEnd = findNullTerminator(data, 5, wide);
          const imgStart = descEnd + (wide ? 2 : 1);
          if (imgStart < data.length) {
            out.coverBytes = data.slice(imgStart);
            out.coverMime = mime;
          }
        }
      }
    }
    return true;
  }

  function parseFlacPictureBlock(bytes, out) {
    if (bytes.length < 32 || out.coverBytes) return;
    let p = 4; // picture type
    const mimeLen = readU32BE(bytes, p); p += 4;
    if (p + mimeLen > bytes.length) return;
    const mime = readAscii(bytes, p, mimeLen) || 'image/jpeg'; p += mimeLen;
    if (p + 4 > bytes.length) return;
    const descLen = readU32BE(bytes, p); p += 4 + descLen + 16; // desc + w + h + depth + colors
    if (p + 4 > bytes.length) return;
    const imgLen = readU32BE(bytes, p); p += 4;
    if (imgLen > 0 && p + imgLen <= bytes.length) {
      out.coverBytes = bytes.slice(p, p + imgLen);
      out.coverMime = /^image\//i.test(mime) ? mime : 'image/jpeg';
    }
  }

  function parseVorbisComments(bytes, out) {
    if (bytes.length < 8) return;
    let p = 0;
    const vendorLen = readU32LE(bytes, p); p += 4 + vendorLen;
    if (p + 4 > bytes.length) return;
    const count = readU32LE(bytes, p); p += 4;
    const dec = new TextDecoder('utf-8');
    for (let i = 0; i < count && p + 4 <= bytes.length; i++) {
      const len = readU32LE(bytes, p); p += 4;
      if (p + len > bytes.length) break;
      const entry = dec.decode(bytes.subarray(p, p + len));
      p += len;
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      const k = entry.slice(0, eq).toUpperCase();
      const v = entry.slice(eq + 1).trim();
      if (!v) continue;
      if (k === 'TITLE' && !out.title) out.title = v;
      else if ((k === 'ARTIST' || k === 'ALBUMARTIST') && !out.artist) out.artist = v;
      else if (k === 'ALBUM' && !out.album) out.album = v;
      else if ((k === 'LYRICS' || k === 'UNSYNCEDLYRICS') && !out.lrc) out.lrc = v;
      else if (k === 'METADATA_BLOCK_PICTURE' && !out.coverBytes) {
        try {
          const bin = atob(v);
          const pic = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j++) pic[j] = bin.charCodeAt(j);
          parseFlacPictureBlock(pic, out);
        } catch (e) { /* 忽略损坏内嵌图 */ }
      }
    }
  }

  function parseFlac(bytes, out) {
    if (bytes.length < 8 || readAscii(bytes, 0, 4) !== 'fLaC') return false;
    let p = 4;
    while (p + 4 <= bytes.length) {
      const hdr = bytes[p];
      const isLast = (hdr & 0x80) !== 0;
      const type = hdr & 0x7f;
      const len = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
      p += 4;
      if (p + len > bytes.length) break;
      const block = bytes.subarray(p, p + len);
      p += len;
      if (type === 0 && block.length >= 18) {
        // STREAMINFO: sampleRate (20 bits at byte 10..12), totalSamples (36 bits at byte 13..17)
        const sampleRate = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
        const totalSamples = ((block[13] & 0x0f) * 4294967296) + readU32BE(block, 14);
        if (sampleRate > 0 && totalSamples > 0) out.duration = totalSamples / sampleRate;
      } else if (type === 4) {
        parseVorbisComments(block, out);
      } else if (type === 6) {
        parseFlacPictureBlock(block, out);
      }
      if (isLast) break;
    }
    return true;
  }

  function parseOgg(bytes, out) {
    if (bytes.length < 28 || readAscii(bytes, 0, 4) !== 'OggS') return false;
    // 顺序扫描前几页 Ogg 包，寻找 \x03vorbis 或 OpusTags
    const chunks = [];
    let p = 0;
    let pages = 0;
    while (p + 27 <= bytes.length && pages < 12) {
      if (readAscii(bytes, p, 4) !== 'OggS') break;
      const segCount = bytes[p + 26];
      if (p + 27 + segCount > bytes.length) break;
      let bodyLen = 0;
      for (let i = 0; i < segCount; i++) bodyLen += bytes[p + 27 + i];
      const bodyStart = p + 27 + segCount;
      if (bodyStart + bodyLen > bytes.length) break;
      const body = bytes.subarray(bodyStart, bodyStart + bodyLen);
      chunks.push(body);
      p = bodyStart + bodyLen;
      pages++;
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    for (let i = 0; i + 8 < merged.length; i++) {
      if (merged[i] === 0x03 && readAscii(merged, i + 1, 6) === 'vorbis') {
        parseVorbisComments(merged.subarray(i + 7), out);
        return true;
      }
      if (readAscii(merged, i, 8) === 'OpusTags') {
        parseVorbisComments(merged.subarray(i + 8), out);
        return true;
      }
    }
    return true;
  }

  function parseMp4Boxes(bytes, start, end, out) {
    let p = start;
    const dec = new TextDecoder('utf-8');
    while (p + 8 <= end) {
      let size = readU32BE(bytes, p);
      const type = readAscii(bytes, p + 4, 4);
      let hdr = 8;
      if (size === 1 && p + 16 <= end) {
        size = readU32BE(bytes, p + 8) * 4294967296 + readU32BE(bytes, p + 12);
        hdr = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < hdr || p + size > end) break;
      const boxStart = p + hdr;
      const boxEnd = p + size;
      if (type === 'moov' || type === 'udta' || type === 'ilst') {
        parseMp4Boxes(bytes, boxStart, boxEnd, out);
      } else if (type === 'meta') {
        // meta box has 4-byte version/flags before children
        if (boxStart + 4 < boxEnd) parseMp4Boxes(bytes, boxStart + 4, boxEnd, out);
      } else if (type === 'mvhd' && boxStart + 20 <= boxEnd) {
        const ver = bytes[boxStart];
        if (ver === 0 && boxStart + 20 <= boxEnd) {
          const scale = readU32BE(bytes, boxStart + 12);
          const dur = readU32BE(bytes, boxStart + 16);
          if (scale > 0 && dur > 0) out.duration = dur / scale;
        } else if (ver === 1 && boxStart + 32 <= boxEnd) {
          const scale = readU32BE(bytes, boxStart + 20);
          const dur = readU32BE(bytes, boxStart + 24) * 4294967296 + readU32BE(bytes, boxStart + 28);
          if (scale > 0 && dur > 0) out.duration = dur / scale;
        }
      } else if (type === '\xa9nam' || type === '\xa9ART' || type === '\xa9alb' || type === '\xa9lyr' || type === 'covr') {
        // Look for child 'data' atom inside iTunes metadata item
        let cp = boxStart;
        while (cp + 16 <= boxEnd) {
          const cSize = readU32BE(bytes, cp);
          const cType = readAscii(bytes, cp + 4, 4);
          if (cSize < 16 || cp + cSize > boxEnd) break;
          if (cType === 'data') {
            const dataType = readU32BE(bytes, cp + 8);
            const payload = bytes.subarray(cp + 16, cp + cSize);
            if (type === 'covr' && !out.coverBytes) {
              out.coverBytes = payload.slice();
              out.coverMime = dataType === 14 ? 'image/png' : 'image/jpeg';
            } else if (type !== 'covr') {
              const v = dec.decode(payload).trim();
              if (v) {
                if (type === '\xa9nam' && !out.title) out.title = v;
                else if (type === '\xa9ART' && !out.artist) out.artist = v;
                else if (type === '\xa9alb' && !out.album) out.album = v;
                else if (type === '\xa9lyr' && !out.lrc) out.lrc = v;
              }
            }
            break;
          }
          cp += cSize;
        }
      }
      p += size;
    }
  }

  function parseMp4(bytes, out) {
    if (bytes.length < 12 || readAscii(bytes, 4, 4) !== 'ftyp') return false;
    parseMp4Boxes(bytes, 0, bytes.length, out);
    return true;
  }

  function parseWav(bytes, out) {
    if (bytes.length < 12 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') return false;
    let p = 12;
    let byteRate = 0;
    let dataSize = 0;
    const dec = new TextDecoder('utf-8');
    while (p + 8 <= bytes.length) {
      const id = readAscii(bytes, p, 4);
      const size = readU32LE(bytes, p + 4);
      p += 8;
      if (id === 'fmt ' && p + 16 <= bytes.length) {
        byteRate = readU32LE(bytes, p + 8);
      } else if (id === 'data') {
        dataSize = size;
      } else if (id === 'LIST' && p + 4 <= bytes.length && readAscii(bytes, p, 4) === 'INFO') {
        let lp = p + 4;
        const lend = Math.min(bytes.length, p + size);
        while (lp + 8 <= lend) {
          const tid = readAscii(bytes, lp, 4);
          const tsz = readU32LE(bytes, lp + 4);
          lp += 8;
          if (lp + tsz > lend) break;
          const v = dec.decode(bytes.subarray(lp, lp + tsz)).replace(/\u0000+$/g, '').trim();
          if (v) {
            if (tid === 'INAM' && !out.title) out.title = v;
            else if (tid === 'IART' && !out.artist) out.artist = v;
            else if (tid === 'IPRD' && !out.album) out.album = v;
          }
          lp += tsz + (tsz & 1);
        }
      }
      p += size + (size & 1);
      if (p > bytes.length) break;
    }
    if (byteRate > 0 && dataSize > 0) out.duration = dataSize / byteRate;
    return true;
  }

  function parseAudioTags(buffer, filename) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
    const out = { title: '', artist: '', album: '', lrc: '', duration: 0, coverBytes: null, coverMime: '' };
    if (bytes.length >= 4) {
      if (!parseId3v2(bytes, out)) {
        if (!parseFlac(bytes, out)) {
          if (!parseOgg(bytes, out)) {
            if (!parseMp4(bytes, out)) {
              parseWav(bytes, out);
            }
          }
        }
      }
    }
    const fallback = parseFilenameMeta(filename);
    if (!out.title) out.title = fallback.title;
    if (!out.artist && fallback.artist) out.artist = fallback.artist;
    let coverBlob = null;
    if (out.coverBytes && out.coverBytes.length && typeof Blob !== 'undefined') {
      coverBlob = new Blob([out.coverBytes], { type: out.coverMime || 'image/jpeg' });
    }
    return {
      title: out.title,
      artist: out.artist,
      album: out.album,
      lrc: out.lrc || null,
      duration: out.duration > 0 ? out.duration : 0,
      coverBlob,
    };
  }

  async function parseAudioFile(file, filename) {
    const name = filename || (file && file.name) || '';
    if (!file || typeof file.slice !== 'function') return parseAudioTags(new Uint8Array(0), name);
    const headSize = Math.min(file.size || 0, MAX_TAG_READ_BYTES);
    const headBuf = await file.slice(0, headSize).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    const meta = parseAudioTags(headBytes, name);
    // M4A/MP4 文件有时把 moov 放在文件尾部：如果开头没读到标签或封面，再顺手扫一下尾部 512KB
    if (headBytes.length >= 12 && readAscii(headBytes, 4, 4) === 'ftyp' && file.size > headSize && (!meta.album || !meta.coverBlob || !meta.duration)) {
      const tailLen = Math.min(file.size - headSize, 512 * 1024);
      const tailBuf = await file.slice(file.size - tailLen, file.size).arrayBuffer();
      const tailBytes = new Uint8Array(tailBuf);
      const tailOut = { title: '', artist: '', album: '', lrc: '', duration: 0, coverBytes: null, coverMime: '' };
      // 在尾部缓冲区查找 moov box 起点
      for (let i = 4; i + 4 <= tailBytes.length; i++) {
        if (tailBytes[i] === 0x6d && tailBytes[i + 1] === 0x6f && tailBytes[i + 2] === 0x6f && tailBytes[i + 3] === 0x76) {
          const boxSize = readU32BE(tailBytes, i - 4);
          if (boxSize >= 8 && (i - 4 + boxSize) <= tailBytes.length) {
            parseMp4Boxes(tailBytes, i - 4, i - 4 + boxSize, tailOut);
            break;
          }
        }
      }
      if (tailOut.title && meta.title === parseFilenameMeta(name).title) meta.title = tailOut.title;
      if (tailOut.artist && !meta.artist) meta.artist = tailOut.artist;
      if (tailOut.album && !meta.album) meta.album = tailOut.album;
      if (tailOut.lrc && !meta.lrc) meta.lrc = tailOut.lrc;
      if (tailOut.duration > 0 && !meta.duration) meta.duration = tailOut.duration;
      if (tailOut.coverBytes && !meta.coverBlob && typeof Blob !== 'undefined') {
        meta.coverBlob = new Blob([tailOut.coverBytes], { type: tailOut.coverMime || 'image/jpeg' });
      }
    }
    return meta;
  }

  // ====================== 独立断点续播进度（localStorage） ======================
  function loadLocalProgressMap() {
    try {
      const raw = localStorage.getItem(LOCAL_PROGRESS_KEY);
      if (!raw) return {};
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        const n = Number(v);
        if (isFinite(n) && n >= RESUME_MIN_SEC) out[k] = Math.floor(n);
      }
      return out;
    } catch (e) {
      return {};
    }
  }

  function writeLocalProgressMap(map) {
    try {
      localStorage.setItem(LOCAL_PROGRESS_KEY, JSON.stringify(map || {}));
    } catch (e) { /* 存储不可用时跳过，不影响播放 */ }
  }

  function computeSavedResume(sec, duration) {
    const s = Number(sec);
    if (!isFinite(s) || s < RESUME_MIN_SEC) return 0;
    const d = Number(duration);
    if (isFinite(d) && d > 0 && (d - s) <= RESUME_END_MARGIN_SEC) return 0;
    return Math.floor(s);
  }

  function saveLocalProgress(localId, sec, duration) {
    if (!localId) return loadLocalProgressMap();
    const map = loadLocalProgressMap();
    const saved = computeSavedResume(sec, duration);
    if (saved > 0) map[localId] = saved;
    else delete map[localId];
    writeLocalProgressMap(map);
    return map;
  }

  function clearLocalProgress(localId) {
    const map = loadLocalProgressMap();
    if (localId && Object.prototype.hasOwnProperty.call(map, localId)) {
      delete map[localId];
      writeLocalProgressMap(map);
    }
    return map;
  }

  function clearAllLocalProgress() {
    writeLocalProgressMap({});
    return {};
  }

  // ====================== 本地音频 IndexedDB 存储 ======================
  let _localDbPromise = null;
  let _localBlobsDbPromise = null;

  function idbTxDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function openLocalDB() {
    if (!_localDbPromise) {
      _localDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(LOCAL_TRACKS_STORE)) {
            db.createObjectStore(LOCAL_TRACKS_STORE, { keyPath: 'localId' });
          }
          if (!db.objectStoreNames.contains(LOCAL_FOLDERS_STORE)) {
            db.createObjectStore(LOCAL_FOLDERS_STORE, { keyPath: 'folderId' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); _localDbPromise = null; };
          db.onclose = () => { _localDbPromise = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }).catch(e => { _localDbPromise = null; throw e; });
    }
    return _localDbPromise;
  }

  function openLocalBlobsDB() {
    if (!_localBlobsDbPromise) {
      _localBlobsDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(LOCAL_BLOBS_DB, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(LOCAL_BLOBS_STORE)) {
            req.result.createObjectStore(LOCAL_BLOBS_STORE, { keyPath: 'localId' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); _localBlobsDbPromise = null; };
          db.onclose = () => { _localBlobsDbPromise = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }).catch(e => { _localBlobsDbPromise = null; throw e; });
    }
    return _localBlobsDbPromise;
  }

  async function listTracks() {
    const db = await openLocalDB();
    const list = await new Promise((resolve, reject) => {
      const req = db.transaction(LOCAL_TRACKS_STORE, 'readonly').objectStore(LOCAL_TRACKS_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return list;
  }

  async function listFolders() {
    const db = await openLocalDB();
    const list = await new Promise((resolve, reject) => {
      const req = db.transaction(LOCAL_FOLDERS_STORE, 'readonly').objectStore(LOCAL_FOLDERS_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return list;
  }

  async function putFolder(folderRec) {
    const db = await openLocalDB();
    const tx = db.transaction(LOCAL_FOLDERS_STORE, 'readwrite');
    tx.objectStore(LOCAL_FOLDERS_STORE).put(folderRec);
    await idbTxDone(tx);
  }

  async function putTracks(items) {
    if (!items || !items.length) return;
    const blobItems = items.filter(it => it.storageMode === 'blob' && it.blob);
    if (blobItems.length) {
      const bdb = await openLocalBlobsDB();
      const btx = bdb.transaction(LOCAL_BLOBS_STORE, 'readwrite');
      const bstore = btx.objectStore(LOCAL_BLOBS_STORE);
      for (const it of blobItems) {
        bstore.put({ localId: it.localId, blob: it.blob, size: it.blob.size || 0 });
      }
      await idbTxDone(btx);
    }
    const db = await openLocalDB();
    const tx = db.transaction(LOCAL_TRACKS_STORE, 'readwrite');
    const store = tx.objectStore(LOCAL_TRACKS_STORE);
    for (const it of items) {
      const rec = { ...it };
      delete rec.blob;
      store.put(rec);
    }
    await idbTxDone(tx);
  }

  async function updateTrackMeta(localId, patch) {
    if (!localId || !patch) return null;
    const db = await openLocalDB();
    let updated = null;
    const tx = db.transaction(LOCAL_TRACKS_STORE, 'readwrite');
    const store = tx.objectStore(LOCAL_TRACKS_STORE);
    const req = store.get(localId);
    req.onsuccess = () => {
      if (!req.result) return;
      updated = { ...req.result, ...patch };
      store.put(updated);
    };
    await idbTxDone(tx);
    return updated;
  }

  async function deleteTrack(localId) {
    if (!localId) return;
    const db = await openLocalDB();
    const tx = db.transaction(LOCAL_TRACKS_STORE, 'readwrite');
    tx.objectStore(LOCAL_TRACKS_STORE).delete(localId);
    await idbTxDone(tx);
    try {
      const bdb = await openLocalBlobsDB();
      const btx = bdb.transaction(LOCAL_BLOBS_STORE, 'readwrite');
      btx.objectStore(LOCAL_BLOBS_STORE).delete(localId);
      await idbTxDone(btx);
    } catch (e) { /* 兜底库删除失败不阻断 */ }
  }

  async function clearAll() {
    const db = await openLocalDB();
    const tx = db.transaction([LOCAL_TRACKS_STORE, LOCAL_FOLDERS_STORE], 'readwrite');
    tx.objectStore(LOCAL_TRACKS_STORE).clear();
    tx.objectStore(LOCAL_FOLDERS_STORE).clear();
    await idbTxDone(tx);
    try {
      const bdb = await openLocalBlobsDB();
      const btx = bdb.transaction(LOCAL_BLOBS_STORE, 'readwrite');
      btx.objectStore(LOCAL_BLOBS_STORE).clear();
      await idbTxDone(btx);
    } catch (e) { /* 兜底库清空失败不阻断 */ }
  }

  async function getTrackFile(localId, { requestPermission = false } = {}) {
    const db = await openLocalDB();
    const rec = await new Promise((resolve, reject) => {
      const req = db.transaction(LOCAL_TRACKS_STORE, 'readonly').objectStore(LOCAL_TRACKS_STORE).get(localId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (!rec) return { status: 'missing' };

    if (rec.storageMode === 'native-uri' && rec.contentUri) {
      return { status: 'native-uri', record: rec };
    }

    if (rec.storageMode === 'handle' && rec.fileHandle) {
      try {
        if (typeof rec.fileHandle.queryPermission === 'function') {
          let perm = await rec.fileHandle.queryPermission({ mode: 'read' });
          if (perm !== 'granted' && requestPermission && typeof rec.fileHandle.requestPermission === 'function') {
            perm = await rec.fileHandle.requestPermission({ mode: 'read' });
          }
          if (perm !== 'granted') return { status: 'permission-needed', record: rec };
        }
        const file = await rec.fileHandle.getFile();
        return { status: 'ok', file, record: rec };
      } catch (e) {
        if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) {
          return { status: 'permission-needed', record: rec };
        }
        return { status: 'missing', record: rec, error: e };
      }
    }

    if (rec.storageMode === 'blob') {
      try {
        const bdb = await openLocalBlobsDB();
        const entry = await new Promise((resolve, reject) => {
          const req = bdb.transaction(LOCAL_BLOBS_STORE, 'readonly').objectStore(LOCAL_BLOBS_STORE).get(localId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
        if (entry && entry.blob) return { status: 'ok', file: entry.blob, record: rec };
      } catch (e) {
        return { status: 'missing', record: rec, error: e };
      }
    }

    return { status: 'missing', record: rec };
  }

  async function checkAnyPermissionNeeded() {
    try {
      const [tracks, folders] = await Promise.all([listTracks(), listFolders()]);
      for (const f of folders) {
        if (f.dirHandle && typeof f.dirHandle.queryPermission === 'function') {
          const p = await f.dirHandle.queryPermission({ mode: 'read' });
          if (p !== 'granted') return true;
        }
      }
      for (const t of tracks) {
        if (t.storageMode === 'handle' && t.fileHandle && typeof t.fileHandle.queryPermission === 'function') {
          const p = await t.fileHandle.queryPermission({ mode: 'read' });
          if (p !== 'granted') return true;
        }
      }
    } catch (e) { /* 忽略权限检测异常 */ }
    return false;
  }

  async function requestAllPermissions() {
    const [tracks, folders] = await Promise.all([listTracks(), listFolders()]);
    let stillNeeded = false;
    for (const f of folders) {
      if (f.dirHandle && typeof f.dirHandle.queryPermission === 'function') {
        let p = await f.dirHandle.queryPermission({ mode: 'read' });
        if (p !== 'granted' && typeof f.dirHandle.requestPermission === 'function') {
          try { p = await f.dirHandle.requestPermission({ mode: 'read' }); } catch (e) { p = 'denied'; }
        }
        if (p !== 'granted') stillNeeded = true;
      }
    }
    // 独立添加的文件句柄（不归属已授权目录）逐个检查
    for (const t of tracks) {
      if (t.storageMode === 'handle' && t.fileHandle && typeof t.fileHandle.queryPermission === 'function') {
        let p = await t.fileHandle.queryPermission({ mode: 'read' });
        if (p !== 'granted' && typeof t.fileHandle.requestPermission === 'function') {
          try { p = await t.fileHandle.requestPermission({ mode: 'read' }); } catch (e) { p = 'denied'; }
        }
        if (p !== 'granted') stillNeeded = true;
      }
    }
    return !stillNeeded;
  }

  // 递归扫描文件夹（限制最大深度与条目上限，防止超深目录卡死）
  async function scanDirectoryHandle(dirHandle, { maxDepth = 4, maxFiles = 500 } = {}) {
    const audioFiles = [];
    const lrcByDirAndStem = new Map();
    async function walk(handle, relDir, depth) {
      if (depth > maxDepth || audioFiles.length >= maxFiles) return;
      for await (const [name, entry] of handle.entries()) {
        if (audioFiles.length >= maxFiles) break;
        if (entry.kind === 'directory') {
          await walk(entry, relDir ? `${relDir}/${name}` : name, depth + 1);
        } else if (entry.kind === 'file') {
          if (isAudioFile(name, '')) {
            audioFiles.push({ handle: entry, name, relDir, relPath: relDir ? `${relDir}/${name}` : name });
          } else if (isLrcFile(name)) {
            lrcByDirAndStem.set(`${relDir}::${fileBaseKey(name)}`, entry);
          }
        }
      }
    }
    await walk(dirHandle, '', 0);
    return { audioFiles, lrcByDirAndStem };
  }

  function makeLocalSignature(name, size, lastModified, relPath) {
    const key = relPath || name || '';
    return `${key.toLowerCase()}::${size || 0}::${lastModified || 0}`;
  }

  function base64ToBlob(base64, mimeType = 'image/jpeg') {
    if (!base64 || typeof base64 !== 'string') return null;
    try {
      const clean = base64.replace(/\s+/g, '');
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mimeType || 'image/jpeg' });
    } catch (e) {
      return null;
    }
  }

  // 从 Android SAF content:// URI 提取稳定的 authority::documentId，让单选文件与目录扫描的同一文件映射到同一身份
  function extractNativeDocKey(uriStr) {
    if (!uriStr || typeof uriStr !== 'string' || !uriStr.startsWith('content://')) return '';
    const restStart = 'content://'.length;
    const pathStart = uriStr.indexOf('/', restStart);
    if (pathStart <= restStart) return '';
    const authority = uriStr.slice(restStart, pathStart).toLowerCase();
    let path = uriStr.slice(pathStart);
    const q = path.indexOf('?');
    if (q >= 0) path = path.slice(0, q);
    const h = path.indexOf('#');
    if (h >= 0) path = path.slice(0, h);
    const segs = path.split('/');
    for (let i = 0; i < segs.length - 1; i++) {
      if (segs[i] === 'document' && segs[i + 1]) {
        try { return `${authority}::${decodeURIComponent(segs[i + 1])}`; }
        catch (e) { return `${authority}::${segs[i + 1]}`; }
      }
    }
    return '';
  }

  const api = {
    AUDIO_EXTS,
    LOCAL_PROGRESS_KEY,
    RESUME_MIN_SEC,
    RESUME_END_MARGIN_SEC,
    fileExt,
    isAudioFile,
    isLrcFile,
    fileBaseKey,
    parseFilenameMeta,
    decodeLrcBytes,
    parseAudioTags,
    parseAudioFile,
    computeSavedResume,
    loadLocalProgressMap,
    saveLocalProgress,
    clearLocalProgress,
    clearAllLocalProgress,
    makeLocalSignature,
    base64ToBlob,
    extractNativeDocKey,
    scanDirectoryHandle,
    store: {
      listTracks,
      listFolders,
      putFolder,
      putTracks,
      updateTrackMeta,
      deleteTrack,
      clearAll,
      getTrackFile,
      checkAnyPermissionNeeded,
      requestAllPermissions,
    },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ListeningLocalAudio = api;
})(typeof window !== 'undefined' ? window : globalThis);
