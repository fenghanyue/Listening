// 本地音频播放（网页版全流程，不联网）：
// 1. 歌单页分为「本机」（已缓存、本地音频）和「我的歌单」（喜欢的音乐、自建歌单）
// 2. 通过文件导入（Blob 兜底存储到独立库 listening-local-blobs）+ 同名 .lrc 自动配对
// 3. 真实 <audio> 播放推进进度、显示歌词、禁用喜欢按钮、队列单点前插不冲掉在线队列
// 4. 每条本地音频独立断点续播（listening-local-progress-v1）：切走自动记住、切回自动续播、播完清零、从头播放清零
// 5. 手动导入单首 .lrc 歌词、离线模式本地音频可播放且可搜索
// 6. 边界隔离：不能加入喜欢的音乐 / 自建歌单 / 导出码；删除/清空本地音频不影响在线缓存 listening-audio-cache
// 7. 桌面句柄模式（mock showOpenFilePicker / showDirectoryPicker）：权限待重新授权提示条、一键重新授权、扫描文件夹
import { BASE, launchBrowser, logicDriver, createChecker, seedRecommendationCache } from './lib.mjs';

const { check, finish } = createChecker();
const browser = await launchBrowser(['--autoplay-policy=no-user-gesture-required']);

// 生成指定秒数的真实可播放静音 WAV（8kHz 8-bit mono，体积小且浏览器原生解码）+ LIST/INFO 元数据
function makeWavBytes(seconds, { title = '', artist = '', album = '' } = {}) {
  const enc = new TextEncoder();
  const ascii = (s) => Uint8Array.from(s, c => c.charCodeAt(0));
  const u16le = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  const u32le = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff]);
  const concat = (...arrs) => {
    const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of arrs) { out.set(a, off); off += a.length; }
    return out;
  };
  const infoItem = (id, text) => {
    if (!text) return new Uint8Array(0);
    const b = concat(enc.encode(text), new Uint8Array([0]));
    const pad = b.length & 1 ? new Uint8Array([0]) : new Uint8Array(0);
    return concat(ascii(id), u32le(b.length), b, pad);
  };
  const sr = 8000;
  const dataLen = sr * seconds;
  const pcm = new Uint8Array(dataLen).fill(128); // 8-bit unsigned silence midpoint
  const fmt = concat(u16le(1), u16le(1), u32le(sr), u32le(sr), u16le(1), u16le(8));
  const infoBody = concat(ascii('INFO'), infoItem('INAM', title), infoItem('IART', artist), infoItem('IPRD', album));
  const listChunk = infoBody.length > 4 ? concat(ascii('LIST'), u32le(infoBody.length), infoBody) : new Uint8Array(0);
  const riffSize = 4 + 8 + fmt.length + listChunk.length + 8 + dataLen;
  return concat(ascii('RIFF'), u32le(riffSize), ascii('WAVE'), ascii('fmt '), u32le(fmt.length), fmt, listChunk, ascii('data'), u32le(dataLen), pcm);
}

const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
await seedRecommendationCache(ctx);
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
await page.route('**/*', route => {
  const u = new URL(route.request().url());
  if (u.origin === new URL(BASE).origin && !/^\/(proxy|stream|sc-client-id)/.test(u.pathname)) return route.continue();
  return route.abort();
});

await page.goto(BASE, { waitUntil: 'load' });
await page.waitForSelector('.dc-topbar');
const L = logicDriver(page);

// 1. 歌单页分区：本机（已缓存、本地音频） + 我的歌单
await L(`logic.setPage('library');`);
await page.waitForTimeout(100);
const sections = await page.evaluate(() => ({
  headers: [...document.querySelectorAll('.sw-lib-sec > .sw-label')].map(el => el.textContent.trim()),
  rows: [...document.querySelectorAll('.sw-lib-row .sw-lib-name')].map(el => el.textContent.trim()),
}));
check('library page splits into On this device (Cached, Local Audio) and My playlists',
  sections.headers.length === 2 && sections.rows[0].includes('已缓存') && sections.rows[1].includes('本地音频'), sections);

// 写入一条模拟在线缓存记录到 listening-audio-cache，用于验证清理本地库时绝不动它
await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('listening-audio-cache', 1);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('tracks')) req.result.createObjectStore('tracks', { keyPath: 'id' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction('tracks', 'readwrite');
  tx.objectStore('tracks').put({ id: 'netease:online-keep', blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' }), size: 3, lastAccessed: Date.now() });
  await new Promise((r, j) => { tx.oncomplete = r; tx.onerror = () => j(tx.error); });
  db.close();
});

// 2. 通过 importLocalBlobFiles 导入两首真实 30 秒 WAV + 一份同名 .lrc（验证元数据、排序、配对）
const wavA = Array.from(makeWavBytes(30, { title: '第一讲 声学基础', artist: '音频课', album: '声音笔记' }));
const wavB = Array.from(makeWavBytes(30, { title: '第二讲 空间混响', artist: '音频课', album: '声音笔记' }));
const lrcA = '[00:00.50]欢迎来到声学第一讲\n[00:12.00]今天聊共振频率';

await L(`return (async () => {
  const fA = new File([new Uint8Array(arg.wavA)], 'ep01.wav', { type: 'audio/wav', lastModified: 1000 });
  const fLrc = new File([arg.lrcA], 'ep01.lrc', { type: 'text/plain', lastModified: 1000 });
  await logic.importLocalBlobFiles([fA, fLrc], { notifyCopy: false });
  await new Promise(r => setTimeout(r, 20));
  const fB = new File([new Uint8Array(arg.wavB)], 'ep02.wav', { type: 'audio/wav', lastModified: 2000 });
  await logic.importLocalBlobFiles([fB], { notifyCopy: false });
  logic.selectPlaylist('__local');
})();`, { wavA, wavB, lrcA });
await page.waitForTimeout(150);

const listInfo = await L(`
  const ctx = logic.playlistContext('__local');
  return ctx.tracks.map(t => ({ id: t.id, songid: t.songid, title: t.title, artist: t.artist, album: t.album, dur: Math.round(t.duration), hasLrc: !!t.lrc }));
`);
check('imports local audio newest-first with tags, duration, and matched .lrc',
  listInfo.length === 2
  && listInfo[0].title === '第二讲 空间混响' && !listInfo[0].hasLrc
  && listInfo[1].title === '第一讲 声学基础' && listInfo[1].artist === '音频课' && listInfo[1].dur === 30 && listInfo[1].hasLrc,
  listInfo);

// 3. 播放本地音频 A：队列前插不清空原队列、真实 <audio> 推进、歌词解析、喜欢禁用、隔离保护
await L(`
  const online = [
    { id: 901, uid: 'netease-901', source: 'netease', songid: '901', title: 'Online One', artist: 'A', album: '', duration: 200 },
    { id: 902, uid: 'qq-902', source: 'qq', songid: '902', title: 'Online Two', artist: 'B', album: '', duration: 210 },
  ];
  logic.patch(s => ({ queue: [...s.queue, ...online], playOrder: [901, 902] }));
`);
const initialQueueLen = await L(`return logic.state.playOrder.length;`);
await L(`logic.playTrackAt(arg);`, listInfo[1].id);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.currentTime > 0.05;
}, { timeout: 10000 });

const playState = await L(`
  const s = logic.state;
  const cur = s.queue.find(t => t.id === s.currentId);
  const rv = logic.renderVals(s);
  return {
    playOrder: s.playOrder,
    isLocal: cur && cur.source === 'local',
    lyricsCount: s.lyrics.length,
    likeDisabled: rv.v.likeDisabled,
    currentIsLocal: rv.v.currentIsLocal,
  };
`);
check('local playback prepends to queue without wiping existing tracks, parses lyrics, and disables Like',
  initialQueueLen === 2 && playState.playOrder[0] === listInfo[1].id && playState.playOrder[1] === 901 && playState.playOrder[2] === 902
  && playState.isLocal && playState.lyricsCount === 2 && playState.likeDisabled && playState.currentIsLocal,
  playState);

// 边界隔离：不能喜欢、不能加入自建歌单、不能进入导出码
const isolation = await L(`
  const id = arg;
  const beforeLiked = Object.keys(logic.state.liked).length;
  logic.toggleLike(id);
  logic.openAddModal(id);
  return {
    likedCount: Object.keys(logic.state.liked).length,
    beforeLiked,
    addModalId: logic.state.addModalId,
  };
`, listInfo[1].id);
check('local tracks are blocked from Liked Songs and Add-to-Playlist modal',
  isolation.likedCount === isolation.beforeLiked && isolation.addModalId === null, isolation);

// 4. 每条音频独立断点续播：A 播到 12s -> 切到 B 播到 16s -> 切回 A 自动续播 ~12s -> A 播完清零但 B 保留 -> 从头播放清零 B
await L(`
  const a = logic._audio;
  a.currentTime = 12;
  logic.saveCurrentLocalProgress(12);
`);
await L(`logic.playTrackAt(arg);`, listInfo[0].id);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.readyState >= 1;
}, { timeout: 10000 });
await L(`
  const a = logic._audio;
  a.currentTime = 16;
  logic.saveCurrentLocalProgress(16);
`);

const savedMap = await page.evaluate(() => JSON.parse(localStorage.getItem('listening-local-progress-v1') || '{}'));
check('saves independent bookmarks per local track in listening-local-progress-v1',
  savedMap[listInfo[1].songid] === 12 && savedMap[listInfo[0].songid] === 16, savedMap);

// 切回 A，应自动续播到 12s
await L(`logic.playTrackAt(arg);`, listInfo[1].id);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && a.currentTime >= 11.5;
}, { timeout: 10000 });
const resumedA = await page.evaluate(() => document.getElementById('player-audio').currentTime);
check('switching back to Track A auto-resumes from its 12s bookmark', resumedA >= 11.5 && resumedA < 20, resumedA);

// 模拟 A 播完（clearCurrentLocalProgress）：A 的断点清零，B 的 16s 断点不受影响
await L(`logic.clearCurrentLocalProgress();`);
const afterEndA = await page.evaluate(() => JSON.parse(localStorage.getItem('listening-local-progress-v1') || '{}'));
check('finishing Track A clears only Track A bookmark while preserving Track B',
  afterEndA[listInfo[1].songid] === undefined && afterEndA[listInfo[0].songid] === 16, afterEndA);

// 对 B 点「从头播放」：清除 B 断点并从 0 秒开始
await L(`logic.playLocalFromStart(arg);`, listInfo[0].id);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.currentTime < 3;
}, { timeout: 10000 });
const afterRestartB = await page.evaluate(() => JSON.parse(localStorage.getItem('listening-local-progress-v1') || '{}'));
check('Play from start clears Track B bookmark and starts near 0s',
  afterRestartB[listInfo[0].songid] === undefined, afterRestartB);

// 5. 离线模式下本地音频保持可播放、可搜索
const offlineCheck = await L(`
  logic.patch({ online: false });
  const t = logic.state.queue.find(x => x.id === arg);
  const hits = logic.searchLocalLibrary('声学');
  logic.patch({ page: 'search', hasSearched: true, searchResults: hits });
  const row = logic.renderVals().v.tracksRender[0];
  row.onAdd({ stopPropagation() {} });
  const localMenu = !row.showLikeBtn && row.primaryActionIcon === 'more_vert' && logic.state.localTrackMenuId === t.id;
  logic.closeLocalTrackModal();
  logic.selectPlaylist('__local');
  return { playable: logic.isPlayable(t), hits: hits.map(x => x.title), localMenu };
`, listInfo[1].id);
check('local tracks stay playable and searchable offline',
  offlineCheck.playable && offlineCheck.hits.includes('第一讲 声学基础'), offlineCheck);
check('offline search opens local actions for a local file', offlineCheck.localMenu);

// 6. 桌面文件句柄权限态：权限回到 prompt 时显示重新授权横幅，点击重新授权后清除横幅
const permFlow = await L(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origCheck = LA.store.checkAnyPermissionNeeded;
  const origReq = LA.store.requestAllPermissions;
  let perm = 'prompt';
  LA.store.checkAnyPermissionNeeded = async () => perm !== 'granted';
  LA.store.requestAllPermissions = async () => { perm = 'granted'; return true; };
  try {
    await logic.loadLocalLibrary();
    const beforeReauth = logic.state.localNeedsPermission;
    await logic.reauthorizeLocal();
    const afterReauth = logic.state.localNeedsPermission;
    return { beforeReauth, afterReauth };
  } finally {
    LA.store.checkAnyPermissionNeeded = origCheck;
    LA.store.requestAllPermissions = origReq;
  }
})();`);
check('handle permission prompt triggers reauth state and reauthorizeLocal clears it',
  permFlow.beforeReauth && !permFlow.afterReauth, permFlow);

// 7. Codex 回归：重开页面未加载 audio 时从列表点同一条本地音频，保留已有书签并从该位置续播
await L(`
  const a = logic._audio;
  a.currentTime = 14;
  logic.saveCurrentLocalProgress(14);
  logic.persist();
`);
await page.reload({ waitUntil: 'load' });
await page.waitForSelector('.dc-topbar');
await page.waitForFunction(() => {
  const el = document.querySelector('.dc-app-shell');
  const k = Object.keys(el).find(x => x.startsWith('__reactFiber$'));
  let f = el[k];
  while (f && !(f.stateNode && f.stateNode.logic)) f = f.return;
  return (f.stateNode.logic.state.localTrackIds || []).length === 2;
}, { timeout: 5000 });
const L2 = logicDriver(page);
const reloadedCurId = await L2(`return logic.state.currentId;`);
await L2(`logic.playTrackAt(arg);`, reloadedCurId);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.currentTime >= 13.5;
}, { timeout: 10000 });
const resumedAfterReloadClick = await page.evaluate(() => document.getElementById('player-audio').currentTime);
check('clicking persisted local track from list after reload preserves bookmark instead of overwriting with 0',
  resumedAfterReloadClick >= 13.5 && resumedAfterReloadClick < 25, resumedAfterReloadClick);

// 8. Codex 回归：本地音频播放排除出推荐收听采样
const telemetryCheck = await L2(`
  const recCalls = [];
  const eng = logic._recommendationEngine;
  const origRec = eng && eng.recordListening;
  if (eng) eng.recordListening = (track, secs, opts) => { recCalls.push({ source: track && track.source, secs, opts }); };
  try {
    logic.observeListening(logic._audio);
    logic.flushListening({ play: true });
    logic.finishListening({ skip: true });
    return { recCalls, session: logic._listenSession ?? null };
  } finally {
    if (eng && origRec) eng.recordListening = origRec;
  }
`);
check('local audio playback never records into recommendation listening history',
  telemetryCheck.recCalls.length === 0 && telemetryCheck.session === null, telemetryCheck);

// 8b. Codex 三轮回归：距结尾 <=10s 暂停清零书签后，togglePlay 不回落到旧的 s.currentTime，直接从头播
await L2(`
  logic.saveCurrentLocalProgress(25);
  // 固定在首次 timeupdate 前卸载的条件，避免用例结果依赖事件到达顺序。
  logic.patch({ loadingTrackId: logic.state.currentId });
  logic.unloadAudio();
  logic.patch({ currentTime: 25, playing: false });
  logic.togglePlay();
`);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.readyState >= 1;
}, { timeout: 10000 });
const clearedToggleTime = await page.evaluate(() => document.getElementById('player-audio').currentTime);
check('togglePlay respects cleared local bookmark (0) instead of falling back to stale s.currentTime',
  clearedToggleTime < 3, clearedToggleTime);

// 8c. Codex 三轮回归：getTrackFile 尚未返回时点暂停，读取完成后不会自行开始播放
const reloadedTracks = await L2(`return logic.playlistContext('__local').tracks.map(t => ({ id: t.id, songid: t.songid }));`);
const otherTrack = reloadedTracks.find(t => t.id !== reloadedCurId) || reloadedTracks[0];
const pauseDuringLoad = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origGet = LA.store.getTrackFile;
  let resolveFile;
  LA.store.getTrackFile = () => new Promise(r => { resolveFile = r; });
  try {
    logic.playTrackAt(arg.id);
    await new Promise(r => setTimeout(r, 20));
    logic.togglePlay();
    resolveFile({ status: 'ok', file: new File([new Uint8Array(arg.wav)], 'late-pause.wav', { type: 'audio/wav' }) });
    await new Promise(r => setTimeout(r, 120));
    const a = logic._audio;
    return { paused: a.paused, hasSrc: !!a.getAttribute('src'), playing: logic.state.playing, loading: logic.state.loadingTrackId };
  } finally {
    LA.store.getTrackFile = origGet;
  }
})();`, { id: otherTrack.id, wav: wavA });
check('pausing while local getTrackFile is pending cancels autoplay when the file finishes loading',
  pauseDuringLoad.paused && !pauseDuringLoad.hasSrc && !pauseDuringLoad.playing && pauseDuringLoad.loading === null, pauseDuringLoad);

// 9. Codex 回归：正在播音频时切到丢失/未授权的本地文件，旧音源立刻停播并卸载
await L2(`logic.playTrackAt(arg);`, reloadedCurId);
await page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return a && !a.paused && a.readyState >= 1;
}, { timeout: 10000 });
const failedSwitch = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origGet = LA.store.getTrackFile;
  LA.store.getTrackFile = async () => ({ status: 'missing' });
  try {
    logic.playTrackAt(arg);
    await new Promise(r => setTimeout(r, 80));
    const a = logic._audio;
    return { paused: a.paused, hasSrc: !!a.getAttribute('src'), playing: logic.state.playing, loading: logic.state.loadingTrackId };
  } finally {
    LA.store.getTrackFile = origGet;
  }
})();`, otherTrack.id);
check('switching to an unreadable local file immediately stops and unloads the previous audio source',
  failedSwitch.paused && !failedSwitch.hasSrc && !failedSwitch.playing && failedSwitch.loading === null, failedSwitch);

// 10. Codex 回归：删除单条 + 清空本地库作废在途 getTrackFile，且不碰在线缓存 listening-audio-cache
await L2(`return logic.removeLocalTrack(arg);`, otherTrack.id);
const afterRemoveOne = await L2(`return logic.state.localTrackIds.length;`);
const inflightClear = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origGet = LA.store.getTrackFile;
  const remainingId = logic.state.localTrackIds[0];
  let resolveFile;
  LA.store.getTrackFile = () => new Promise(r => { resolveFile = r; });
  try {
    logic.playTrackAt(remainingId);
    await new Promise(r => setTimeout(r, 20));
    window.confirm = () => true;
    await logic.clearLocalLibrary();
    resolveFile({ status: 'ok', file: new File([new Uint8Array(arg)], 'late.wav', { type: 'audio/wav' }) });
    await new Promise(r => setTimeout(r, 120));
    const a = logic._audio;
    return { paused: a.paused, hasSrc: !!a.getAttribute('src'), currentId: logic.state.currentId, order: logic.state.playOrder, playing: logic.state.playing };
  } finally {
    LA.store.getTrackFile = origGet;
  }
})();`, wavA);
// 前面加入的 901、902 是在线曲目，清空本地音频后仍保留，停在队首。
check('clearing local library cancels pending audio and preserves the paused online queue',
  inflightClear.paused && !inflightClear.hasSrc && !inflightClear.playing
  && inflightClear.currentId === 901 && inflightClear.order.join(',') === '901,902', inflightClear);

const afterClear = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('listening-audio-cache', 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const keep = await new Promise((resolve, reject) => {
    const req = db.transaction('tracks', 'readonly').objectStore('tracks').get('netease:online-keep');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return {
    onlineKeepIntact: !!(keep && keep.size === 3),
    localTracks: (await window.ListeningLocalAudio.store.listTracks()).length,
    progressMap: JSON.parse(localStorage.getItem('listening-local-progress-v1') || '{}'),
  };
});
check('removing and clearing local audio preserves online cache listening-audio-cache',
  afterRemoveOne === 1 && afterClear.onlineKeepIntact && afterClear.localTracks === 0
  && Object.keys(afterClear.progressMap).length === 0 && errors.length === 0,
  { afterRemoveOne, ...afterClear, errors });

// 11. Codex 二轮回归：拖拽多个音频 + 同名 .lrc 时在首个 await 前同步取完所有句柄 Promise
const multiDrop = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origList = LA.store.listTracks;
  const origPut = LA.store.putTracks;
  const origListF = LA.store.listFolders;
  const origCheck = LA.store.checkAnyPermissionNeeded;
  const mem = new Map();
  LA.store.listTracks = async () => [...mem.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  LA.store.putTracks = async (items) => { for (const it of items) mem.set(it.localId, it); };
  LA.store.listFolders = async () => [];
  LA.store.checkAnyPermissionNeeded = async () => false;
  try {
    logic.selectPlaylist('__local');
    const wavBytes = new Uint8Array(arg);
    const makeHandle = (id, name, file) => ({
      kind: 'file', name, _id: id,
      async getFile() { return file; },
      async isSameEntry(other) { return !!other && other._id === id; },
    });
    const h1 = makeHandle('d1', 'drop1.wav', new File([wavBytes], 'drop1.wav', { type: 'audio/wav', lastModified: 100 }));
    const h2 = makeHandle('d2', 'drop2.wav', new File([wavBytes], 'drop2.wav', { type: 'audio/wav', lastModified: 200 }));
    const hLrc = makeHandle('d3', 'drop1.lrc', new File(['[00:01.00]拖拽匹配歌词'], 'drop1.lrc', { type: 'text/plain', lastModified: 100 }));
    let readable = true;
    const makeItem = (h) => ({
      kind: 'file',
      getAsFileSystemHandle() {
        const ok = readable;
        Promise.resolve().then(() => { readable = false; });
        return Promise.resolve(ok ? h : null);
      },
    });
    await logic.onLocalDrop({
      preventDefault() {},
      dataTransfer: { items: [makeItem(h1), makeItem(h2), makeItem(hLrc)], files: [] },
    });
    const list = [...mem.values()];
    return { count: list.length, hasLrcOnDrop1: !!list.find(r => r.fileName === 'drop1.wav' && r.lrc && r.lrc.includes('拖拽匹配歌词')) };
  } finally {
    LA.store.listTracks = origList;
    LA.store.putTracks = origPut;
    LA.store.listFolders = origListF;
    LA.store.checkAnyPermissionNeeded = origCheck;
  }
})();`, wavA);
check('onLocalDrop collects all getAsFileSystemHandle() promises before first await so multi-file + .lrc drop imports every item',
  multiDrop.count === 2 && multiDrop.hasLrcOnDrop1, multiDrop);

// 12. Codex 二轮回归：两个不同文件夹下相同相对路径/大小/时间的音频不互相覆盖，同文件夹同句柄刷新正常去重
const crossFolder = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origList = LA.store.listTracks;
  const origPut = LA.store.putTracks;
  const origListF = LA.store.listFolders;
  const origCheck = LA.store.checkAnyPermissionNeeded;
  const mem = new Map();
  LA.store.listTracks = async () => [...mem.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  LA.store.putTracks = async (items) => { for (const it of items) mem.set(it.localId, it); };
  LA.store.listFolders = async () => [];
  LA.store.checkAnyPermissionNeeded = async () => false;
  try {
    const wavBytes = new Uint8Array(arg);
    const makeHandle = (id) => ({
      kind: 'file', name: '01.wav', _id: id,
      async getFile() { return new File([wavBytes], '01.wav', { type: 'audio/wav', lastModified: 9999 }); },
      async isSameEntry(other) { return !!other && other._id === id; },
    });
    const hA = makeHandle('folderA/01.wav');
    const hB = makeHandle('folderB/01.wav');
    const r1 = await logic.importLocalHandles([{ handle: hA, name: '01.wav', relDir: '', relPath: '01.wav' }], new Map(), { folderId: 'fld_A', silent: true });
    const r2 = await logic.importLocalHandles([{ handle: hB, name: '01.wav', relDir: '', relPath: '01.wav' }], new Map(), { folderId: 'fld_B', silent: true });
    const r3 = await logic.importLocalHandles([{ handle: hA, name: '01.wav', relDir: '', relPath: '01.wav' }], new Map(), { folderId: 'fld_A', silent: true });
    return { r1, r2, r3, total: mem.size, folders: [...mem.values()].map(x => x.folderId).sort() };
  } finally {
    LA.store.listTracks = origList;
    LA.store.putTracks = origPut;
    LA.store.listFolders = origListF;
    LA.store.checkAnyPermissionNeeded = origCheck;
  }
})();`, wavA);
check('identically named/sized files in different folders remain separate while refreshing the same handle deduplicates',
  crossFolder.r1.added === 1 && crossFolder.r2.added === 1 && crossFolder.r2.updated === 0
  && crossFolder.r3.added === 0 && crossFolder.r3.updated === 1 && crossFolder.total === 2
  && crossFolder.folders.join(',') === 'fld_A,fld_B', crossFolder);

// 13. Codex 回归：手动导入歌词后刷新文件夹，保留手导歌词不被内嵌或同目录自动歌词覆盖
const manualLrcKeep = await L2(`return (async () => {
  const LA = window.ListeningLocalAudio;
  const origList = LA.store.listTracks;
  const origPut = LA.store.putTracks;
  const origListF = LA.store.listFolders;
  const origCheck = LA.store.checkAnyPermissionNeeded;
  const mem = new Map();
  LA.store.listTracks = async () => [...mem.values()];
  LA.store.putTracks = async (items) => { for (const it of items) mem.set(it.localId, it); };
  LA.store.listFolders = async () => [];
  LA.store.checkAnyPermissionNeeded = async () => false;
  try {
    const wavBytes = new Uint8Array(arg);
    const h = {
      kind: 'file', name: '01.wav', _id: 'manual-lrc-file',
      async getFile() { return new File([wavBytes], '01.wav', { type: 'audio/wav', lastModified: 1234 }); },
      async isSameEntry(other) { return !!other && other._id === 'manual-lrc-file'; },
    };
    const sidecarLrc = {
      kind: 'file', name: '01.lrc',
      async getFile() { return new File(['[00:00.00]自动扫描旧歌词'], '01.lrc', { type: 'text/plain' }); },
    };
    const lrcMap = new Map([['::01', sidecarLrc]]);
    await logic.importLocalHandles([{ handle: h, name: '01.wav', relDir: '', relPath: '01.wav' }], lrcMap, { folderId: 'fld_M', silent: true });
    const rec = [...mem.values()][0];
    rec.lrc = '[00:01.00]用户手导修正歌词';
    rec.lrcSource = 'manual';
    await logic.importLocalHandles([{ handle: h, name: '01.wav', relDir: '', relPath: '01.wav' }], lrcMap, { folderId: 'fld_M', silent: true });
    const after = [...mem.values()][0];
    return { lrc: after.lrc, lrcSource: after.lrcSource };
  } finally {
    LA.store.listTracks = origList;
    LA.store.putTracks = origPut;
    LA.store.listFolders = origListF;
    LA.store.checkAnyPermissionNeeded = origCheck;
  }
})();`, wavA);
check('importLocalHandles preserves manually imported lyrics across folder refresh',
  manualLrcKeep.lrc === '[00:01.00]用户手导修正歌词' && manualLrcKeep.lrcSource === 'manual', manualLrcKeep);

await browser.close();
process.exit(finish());
