// 本地音频纯前端解析与断点规则单测（不依赖浏览器、不联网，Node 直接跑）
import { createRequire } from 'node:module';
import { createChecker } from './lib.mjs';

const require = createRequire(import.meta.url);
const LA = require('../examples/local-audio.js');
const { check, finish } = createChecker();

const enc = new TextEncoder();
const concat = (...arrs) => {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
};
const u16be = (v) => new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
const u32be = (v) => new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const u32le = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
const syncsafe = (v) => new Uint8Array([(v >>> 21) & 0x7f, (v >>> 14) & 0x7f, (v >>> 7) & 0x7f, v & 0x7f]);
const ascii = (s) => Uint8Array.from(s, c => c.charCodeAt(0));

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

// ---- 1. 文件名解析与类型判断 ----
check('recognizes supported audio and lrc extensions',
  LA.isAudioFile('track.FLAC', '') && LA.isAudioFile('voice.opus', '') && LA.isAudioFile('raw.bin', 'audio/mpeg')
  && !LA.isAudioFile('readme.txt', 'text/plain') && LA.isLrcFile('Song.LRC') && !LA.isLrcFile('song.mp3'));

check('parses Artist - Title filename fallback cleanly', (() => {
  const a = LA.parseFilenameMeta('周杰伦 - 晴天.flac');
  const b = LA.parseFilenameMeta('/music/Podcast Ep 01.mp3');
  const c = LA.parseFilenameMeta('林俊杰 — 江南.m4a');
  return a.artist === '周杰伦' && a.title === '晴天'
    && b.artist === '' && b.title === 'Podcast Ep 01'
    && c.artist === '林俊杰' && c.title === '江南';
})());

check('fileBaseKey normalizes paths, case, and extensions',
  LA.fileBaseKey('Album/Sub/Hello World.MP3') === 'hello world'
  && LA.fileBaseKey('C:\\Music\\Hello World.lrc') === 'hello world');

// ---- 2. MP3 ID3v2.3 (UTF-8 + USLT + APIC) ----
const id3Frame = (id, payload) => concat(ascii(id), u32be(payload.length), new Uint8Array([0, 0]), payload);
const id3Utf8 = (text) => concat(new Uint8Array([3]), enc.encode(text));
const id3Uslt = (text) => concat(new Uint8Array([3]), ascii('chi'), new Uint8Array([0]), enc.encode(text));
const id3Apic = (mime, img) => concat(new Uint8Array([0]), ascii(mime), new Uint8Array([0, 3, 0]), img);
const mp3Body = concat(
  id3Frame('TIT2', id3Utf8('夜行灯塔')),
  id3Frame('TPE1', id3Utf8('林间信号')),
  id3Frame('TALB', id3Utf8('灯塔笔记')),
  id3Frame('USLT', id3Uslt('[00:01.00]海雾散开之前')),
  id3Frame('APIC', id3Apic('image/png', TINY_PNG)),
);
const mp3Buf = concat(ascii('ID3'), new Uint8Array([3, 0, 0]), syncsafe(mp3Body.length), mp3Body);
const mp3Meta = LA.parseAudioTags(mp3Buf, 'fallback.mp3');
check('parses MP3 ID3v2.3 UTF-8 tags, USLT lyrics, and APIC cover blob',
  mp3Meta.title === '夜行灯塔' && mp3Meta.artist === '林间信号' && mp3Meta.album === '灯塔笔记'
  && mp3Meta.lrc === '[00:01.00]海雾散开之前'
  && mp3Meta.coverBlob && mp3Meta.coverBlob.type === 'image/png' && mp3Meta.coverBlob.size === TINY_PNG.length,
  { title: mp3Meta.title, artist: mp3Meta.artist, album: mp3Meta.album, coverType: mp3Meta.coverBlob?.type });

// MP3 ID3v2.3 UTF-16LE BOM + GB18030 legacy ISO-8859-1
const toUtf16LE = (s) => {
  const b = new Uint8Array(2 + s.length * 2);
  b[0] = 0xff; b[1] = 0xfe;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    b[2 + i * 2] = code & 0xff;
    b[3 + i * 2] = (code >> 8) & 0xff;
  }
  return b;
};
// GBK bytes for "周杰伦": D6 DC BD DC C2 D7
const gbkArtist = new Uint8Array([0xd6, 0xdc, 0xbd, 0xdc, 0xc2, 0xd7]);
const mp3LegacyBody = concat(
  id3Frame('TIT2', concat(new Uint8Array([1]), toUtf16LE('晴天'))),
  id3Frame('TPE1', concat(new Uint8Array([0]), gbkArtist)),
);
const mp3Legacy = concat(ascii('ID3'), new Uint8Array([3, 0, 0]), syncsafe(mp3LegacyBody.length), mp3LegacyBody);
const mp3LegacyMeta = LA.parseAudioTags(mp3Legacy, 'x.mp3');
check('parses MP3 ID3v2.3 UTF-16LE BOM and legacy GB18030 text',
  mp3LegacyMeta.title === '晴天' && mp3LegacyMeta.artist === '周杰伦',
  { title: mp3LegacyMeta.title, artist: mp3LegacyMeta.artist });

// ---- 3. FLAC (STREAMINFO + VORBIS_COMMENT + PICTURE) ----
const flacBlock = (type, payload, isLast = false) => concat(
  new Uint8Array([(isLast ? 0x80 : 0) | type, (payload.length >> 16) & 0xff, (payload.length >> 8) & 0xff, payload.length & 0xff]),
  payload,
);
// STREAMINFO: 34 bytes, sampleRate = 44100 (0x0AC44), totalSamples = 44100 * 185 = 8158500
const streamInfo = new Uint8Array(34);
const sr = 44100;
const samples = 44100 * 185;
streamInfo[10] = (sr >> 12) & 0xff;
streamInfo[11] = (sr >> 4) & 0xff;
streamInfo[12] = ((sr & 0x0f) << 4);
streamInfo[13] = Math.floor(samples / 4294967296) & 0x0f;
const rem = samples >>> 0;
streamInfo.set(u32be(rem), 14);

const vcEntry = (s) => { const b = enc.encode(s); return concat(u32le(b.length), b); };
const vorbisComments = concat(
  vcEntry('ListeningTest'),
  u32le(4),
  vcEntry('TITLE=高山流水'),
  vcEntry('ARTIST=古琴社'),
  vcEntry('ALBUM=静夜录'),
  vcEntry('LYRICS=[00:05.00]山水相逢'),
);
const flacPic = concat(
  u32be(3), u32be(9), ascii('image/png'), u32be(0), u32be(1), u32be(1), u32be(24), u32be(0), u32be(TINY_PNG.length), TINY_PNG,
);
const flacBuf = concat(
  ascii('fLaC'),
  flacBlock(0, streamInfo, false),
  flacBlock(4, vorbisComments, false),
  flacBlock(6, flacPic, true),
);
const flacMeta = LA.parseAudioTags(flacBuf, 'test.flac');
check('parses FLAC STREAMINFO duration, Vorbis comments, and embedded PICTURE',
  flacMeta.title === '高山流水' && flacMeta.artist === '古琴社' && flacMeta.album === '静夜录'
  && flacMeta.lrc === '[00:05.00]山水相逢' && Math.round(flacMeta.duration) === 185
  && flacMeta.coverBlob && flacMeta.coverBlob.type === 'image/png' && flacMeta.coverBlob.size === TINY_PNG.length,
  { title: flacMeta.title, dur: flacMeta.duration, coverSize: flacMeta.coverBlob?.size });

// ---- 4. OGG (OpusTags + Vorbis) ----
const oggPage = (body) => {
  const segs = [];
  let left = body.length;
  while (left >= 255) { segs.push(255); left -= 255; }
  segs.push(left);
  const hdr = new Uint8Array(27 + segs.length);
  hdr.set(ascii('OggS'), 0);
  hdr[26] = segs.length;
  hdr.set(segs, 27);
  return concat(hdr, body);
};
const picB64 = Buffer.from(flacPic).toString('base64');
const opusPayload = concat(
  ascii('OpusTags'),
  vcEntry('libopus'),
  u32le(3),
  vcEntry('TITLE=凌晨电台'),
  vcEntry('ARTIST=磁带机'),
  vcEntry('METADATA_BLOCK_PICTURE=' + picB64),
);
const oggBuf = concat(oggPage(ascii('OpusHead00000000')), oggPage(opusPayload));
const oggMeta = LA.parseAudioTags(oggBuf, 'radio.opus');
check('parses OGG OpusTags and METADATA_BLOCK_PICTURE cover',
  oggMeta.title === '凌晨电台' && oggMeta.artist === '磁带机'
  && oggMeta.coverBlob && oggMeta.coverBlob.size === TINY_PNG.length,
  { title: oggMeta.title, artist: oggMeta.artist, coverSize: oggMeta.coverBlob?.size });

// ---- 5. M4A/MP4 atoms (both head moov and >4MB tail moov with decoy bytes) ----
const mp4Box = (type, payload) => concat(u32be(8 + payload.length), ascii(type), payload);
const mp4ItunesText = (type, text) => {
  const val = enc.encode(text);
  const data = concat(u32be(16 + val.length), ascii('data'), u32be(1), u32be(0), val);
  return mp4Box(type, data);
};
const mp4Covr = (img, isPng) => {
  const data = concat(u32be(16 + img.length), ascii('data'), u32be(isPng ? 14 : 13), u32be(0), img);
  return mp4Box('covr', data);
};
const mvhdPayload = new Uint8Array(24);
mvhdPayload.set(u32be(1000), 12); // timescale = 1000
mvhdPayload.set(u32be(245000), 16); // duration = 245s
const moovBox = mp4Box('moov', concat(
  mp4Box('mvhd', mvhdPayload),
  mp4Box('udta', mp4Box('meta', concat(new Uint8Array(4), mp4Box('ilst', concat(
    mp4ItunesText('\xa9nam', '秋日来信'),
    mp4ItunesText('\xa9ART', '慢速列车'),
    mp4ItunesText('\xa9alb', '十月手记'),
    mp4ItunesText('\xa9lyr', '[00:02.00]窗外飘着微雨'),
    mp4Covr(TINY_PNG, true),
  ))))),
));
const ftypBox = mp4Box('ftyp', ascii('M4A \x00\x00\x00\x00M4A isom'));
const m4aHeadMeta = LA.parseAudioTags(concat(ftypBox, moovBox), 'fallback.m4a');
check('parses M4A/MP4 head moov tags, duration, lyrics, and cover',
  m4aHeadMeta.title === '秋日来信' && m4aHeadMeta.artist === '慢速列车'
  && m4aHeadMeta.album === '十月手记' && m4aHeadMeta.lrc === '[00:02.00]窗外飘着微雨'
  && Math.round(m4aHeadMeta.duration) === 245
  && m4aHeadMeta.coverBlob && m4aHeadMeta.coverBlob.type === 'image/png',
  { title: m4aHeadMeta.title, dur: m4aHeadMeta.duration });

// Tail moov test (> 4MB mdat containing decoy 'moov' bytes before real moov)
const bigMdatPayload = new Uint8Array(4 * 1024 * 1024 + 8192);
// Plant decoy bytes 'moov' near the tail with bogus huge box size so naive scanner would fail
const decoyPos = bigMdatPayload.length - 1024;
bigMdatPayload.set(u32be(0x7fffffff), decoyPos - 4);
bigMdatPayload.set(ascii('moov'), decoyPos);
const bigM4aBlob = new Blob([ftypBox, mp4Box('mdat', bigMdatPayload), moovBox], { type: 'audio/mp4' });
const tailMeta = await LA.parseAudioFile(bigM4aBlob, 'Unknown - Track.m4a');
check('parses M4A/MP4 tail moov (>4MB) while ignoring decoy moov bytes inside mdat',
  tailMeta.title === '秋日来信' && tailMeta.album === '十月手记' && Math.round(tailMeta.duration) === 245 && !!tailMeta.coverBlob,
  { title: tailMeta.title, album: tailMeta.album, dur: tailMeta.duration, hasCover: !!tailMeta.coverBlob });

// ---- 6. WAV RIFF/fmt/data + LIST/INFO ----
const wavInfoChunk = (id, text) => {
  const b = concat(enc.encode(text), new Uint8Array([0]));
  const pad = b.length & 1 ? new Uint8Array([0]) : new Uint8Array(0);
  return concat(ascii(id), u32le(b.length), b, pad);
};
const wavFmt = concat(u16le_bytes(1), u16le_bytes(1), u32le(8000), u32le(16000), u16le_bytes(2), u16le_bytes(16));
function u16le_bytes(v) { return new Uint8Array([v & 0xff, (v >> 8) & 0xff]); }
const wavDataLen = 16000 * 30; // 30 seconds at 16000 bytes/sec
const listBody = concat(ascii('INFO'), wavInfoChunk('INAM', '雨夜白噪音'), wavInfoChunk('IART', '窗边录音'), wavInfoChunk('IPRD', '自然采样'));
const wavBuf = concat(
  ascii('RIFF'), u32le(4 + 8 + wavFmt.length + 8 + listBody.length + 8 + 16), ascii('WAVE'),
  ascii('fmt '), u32le(wavFmt.length), wavFmt,
  ascii('LIST'), u32le(listBody.length), listBody,
  ascii('data'), u32le(wavDataLen), new Uint8Array(16),
);
const wavMeta = LA.parseAudioTags(wavBuf, 'rain.wav');
check('parses WAV duration (from header even when truncated) and LIST/INFO tags',
  wavMeta.title === '雨夜白噪音' && wavMeta.artist === '窗边录音' && wavMeta.album === '自然采样'
  && Math.round(wavMeta.duration) === 30,
  { title: wavMeta.title, artist: wavMeta.artist, dur: wavMeta.duration });

// ---- 7. .lrc 编码解码 (UTF-8, UTF-8 BOM, UTF-16LE, UTF-16BE, GB18030) ----
const lrcSample = '[00:01.20]第一句歌词\n[00:05.50]第二句歌词';
const utf8Bom = concat(new Uint8Array([0xef, 0xbb, 0xbf]), enc.encode(lrcSample));
const utf16Be = (() => {
  const b = new Uint8Array(2 + lrcSample.length * 2);
  b[0] = 0xfe; b[1] = 0xff;
  for (let i = 0; i < lrcSample.length; i++) {
    const code = lrcSample.charCodeAt(i);
    b[2 + i * 2] = (code >> 8) & 0xff;
    b[3 + i * 2] = code & 0xff;
  }
  return b;
})();
// GB18030 for "[00:01.00]周杰伦"
const gbkLrc = concat(ascii('[00:01.00]'), gbkArtist);
check('decodes .lrc in UTF-8, UTF-8 BOM, UTF-16LE, UTF-16BE, and GB18030',
  LA.decodeLrcBytes(enc.encode(lrcSample)) === lrcSample
  && LA.decodeLrcBytes(utf8Bom) === lrcSample
  && LA.decodeLrcBytes(toUtf16LE(lrcSample)) === lrcSample
  && LA.decodeLrcBytes(utf16Be) === lrcSample
  && LA.decodeLrcBytes(gbkLrc) === '[00:01.00]周杰伦',
  { gbk: LA.decodeLrcBytes(gbkLrc) });

// ---- 8. 独立断点边界规则 ----
check('computeSavedResume enforces >=5s start and >10s tail margin',
  LA.computeSavedResume(0, 200) === 0
  && LA.computeSavedResume(4.9, 200) === 0
  && LA.computeSavedResume(5.0, 200) === 5
  && LA.computeSavedResume(189.8, 200) === 189
  && LA.computeSavedResume(190.0, 200) === 0
  && LA.computeSavedResume(195, 200) === 0
  && LA.computeSavedResume(42.7, 0) === 42);

// ---- 9. 目录递归扫描 + 同目录同名 .lrc 配对 ----
const mockFile = (name) => ({ kind: 'file', name });
const mockDir = (name, entries) => ({
  kind: 'directory',
  name,
  async *entries() { for (const e of entries) yield [e.name, e]; },
});
const tree = mockDir('Music', [
  mockFile('SongA.mp3'),
  mockFile('songa.lrc'),
  mockFile('notes.txt'),
  mockDir('Sub', [
    mockFile('SongA.flac'),
    mockFile('SongA.LRC'),
    mockFile('Pod.m4a'),
  ]),
]);
const scanned = await LA.scanDirectoryHandle(tree);
check('scanDirectoryHandle recursively finds audio files and scopes .lrc matching per directory',
  scanned.audioFiles.length === 3
  && scanned.lrcByDirAndStem.has('::songa')
  && scanned.lrcByDirAndStem.has('Sub::songa')
  && !scanned.lrcByDirAndStem.has('Sub::pod'),
  { count: scanned.audioFiles.length, lrcKeys: [...scanned.lrcByDirAndStem.keys()] });

// ---- 10. base64ToBlob（安卓原生封面缩略图解码） ----
const pngB64 = Buffer.from(TINY_PNG).toString('base64');
const decodedBlob = LA.base64ToBlob(pngB64, 'image/png');
const decodedBytes = decodedBlob ? new Uint8Array(await decodedBlob.arrayBuffer()) : null;
check('base64ToBlob decodes valid base64 into Blob with exact bytes and MIME, and returns null on invalid input',
  !!decodedBlob && decodedBlob.type === 'image/png'
  && decodedBytes && decodedBytes.length === TINY_PNG.length
  && decodedBytes.every((b, idx) => b === TINY_PNG[idx])
  && LA.base64ToBlob('', 'image/png') === null
  && LA.base64ToBlob('!!!not-base64!!!', 'image/png') === null,
  { size: decodedBlob?.size, type: decodedBlob?.type });

// ---- 11. extractNativeDocKey（安卓 SAF 单选文件与目录扫描同源身份去重） ----
const sfUri = 'content://com.android.externalstorage.documents/document/primary%3AMusic%2FC%2B%2B%20%E6%99%B4%E5%A4%A9.mp3';
const stUri = 'content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FC%2B%2B%20%E6%99%B4%E5%A4%A9.mp3';
check('extractNativeDocKey normalizes standalone and tree SAF URIs to the same authority::docId key',
  LA.extractNativeDocKey(sfUri) === 'com.android.externalstorage.documents::primary:Music/C++ 晴天.mp3'
  && LA.extractNativeDocKey(sfUri) === LA.extractNativeDocKey(stUri)
  && LA.extractNativeDocKey('content://media/external/audio/media/42') === '',
  { file: LA.extractNativeDocKey(sfUri), tree: LA.extractNativeDocKey(stUri) });

process.exit(finish());
