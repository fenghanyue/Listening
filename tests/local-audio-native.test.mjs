// 模拟安卓 APK 原生 SAF 零复制本地音频播放全流程（零联网）：
// 覆盖文件/文件夹选择、零复制验证（listening-local-blobs 为空）、同源 /__local_audio__/<id> HTTP 206 Range 流式播放、
// 独立断点续播、离线锁屏内嵌封面 MediaSession、文件夹刷新、手动补导 .lrc、权限失效与重新授权、移出与清空释放流
import { BASE, CURRENT_RELEASE_ID, launchBrowser, logicDriver, createChecker, seedRecommendationCache } from './lib.mjs';

const { check, finish } = createChecker();

function makeWavBuffer(seconds = 25, sampleRate = 8000, freq = 330) {
  const numSamples = Math.floor(seconds * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 2800);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const WAV_BYTES = makeWavBuffer(25, 8000, 330);

const browser = await launchBrowser(['--autoplay-policy=no-user-gesture-required', '--mute-audio']);
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

await ctx.addInitScript(({ PNG_B64, CURRENT_RELEASE_ID }) => {
  localStorage.setItem('listening-seen-release-v1', CURRENT_RELEASE_ID);
  window.__nativeCalls = [];
  window.__nativeState = {
    pickFilesResult: {
      canceled: false,
      tracks: [
        {
          contentUri: 'content://com.android.externalstorage.documents/document/primary%3AMusic%2FSongA.wav',
          fileName: '林俊杰 - 江南.wav',
          relPath: '林俊杰 - 江南.wav',
          fileSize: 400044,
          lastModified: 1700000001000,
          mimeType: 'audio/wav',
          title: '江南',
          artist: '林俊杰',
          album: '第二天堂',
          duration: 25,
          lrc: '[00:00.50]风到这里就是粘\n[00:12.00]粘住过客的思念',
          coverBase64: PNG_B64,
          coverMime: 'image/png',
        },
      ],
      lrcFiles: [],
    },
    pickFolderResult: {
      canceled: false,
      folder: {
        treeUri: 'content://com.android.externalstorage.documents/tree/primary%3AMusic',
        name: 'Music',
      },
      tracks: [
        {
          contentUri: 'content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FSongA.wav',
          docKey: 'com.android.externalstorage.documents::primary:Music/SongA.wav',
          fileName: '林俊杰 - 江南.wav',
          relPath: '林俊杰 - 江南.wav',
          fileSize: 400044,
          lastModified: 1700000001000,
          mimeType: 'audio/wav',
          title: '江南',
          artist: '林俊杰',
          album: '第二天堂',
          duration: 25,
          lrc: '[00:00.50]风到这里就是粘\n[00:12.00]粘住过客的思念',
          coverBase64: PNG_B64,
          coverMime: 'image/png',
        },
        {
          contentUri: 'content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FFolder1.wav',
          docKey: 'com.android.externalstorage.documents::primary:Music/Folder1.wav',
          fileName: '周杰伦 - 稻香.wav',
          relPath: '周杰伦 - 稻香.wav',
          fileSize: 400044,
          lastModified: 1700000002000,
          mimeType: 'audio/wav',
          title: '稻香',
          artist: '周杰伦',
          album: '魔杰座',
          duration: 25,
        },
        {
          contentUri: 'content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FFolder2.wav',
          docKey: 'com.android.externalstorage.documents::primary:Music/Folder2.wav',
          fileName: '播客 第一期.wav',
          relPath: 'Sub/播客 第一期.wav',
          fileSize: 400044,
          lastModified: 1700000003000,
          mimeType: 'audio/wav',
          title: '播客 第一期',
          artist: '',
          album: '',
          duration: 25,
        },
      ],
    },
    scanFolderResult: null,
    pickLrcResult: {
      canceled: false,
      name: '稻香.lrc',
      lrc: '[00:01.00]对这个世界如果你有太多的抱怨\n[00:10.00]跌倒了就不敢继续往前走',
    },
    permResult: { needsPermission: false, needsTreePermission: false, needsFilePermission: false },
    prepareOverride: null,
  };
  const headers = ['App', 'AppShell', 'MediaSession', 'SystemBars', 'CapacitorHttp', 'Filesystem', 'Share'].map(name => ({ name, methods: [] }));
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    PluginHeaders: headers,
    nativePromise(plugin, method, options) {
      window.__nativeCalls.push({ plugin, method, options: JSON.parse(JSON.stringify(options || {})) });
      const st = window.__nativeState;
      if (plugin === 'App' && method === 'getInfo') return Promise.resolve({ version: '1.0.20', build: '20', name: '听音乐', id: 'io.github.fenghanyue.listening' });
      if (plugin === 'AppShell' && method === 'getBatteryOptimization') return Promise.resolve({ ignoring: true });
      if (plugin === 'AppShell' && method === 'pickLocalFiles') return Promise.resolve(st.pickFilesResult);
      if (plugin === 'AppShell' && method === 'pickLocalFolder') {
        st.permResult = { needsPermission: false, needsTreePermission: false, needsFilePermission: false };
        return Promise.resolve(st.pickFolderResult);
      }
      if (plugin === 'AppShell' && method === 'scanLocalFolder') return Promise.resolve(st.scanFolderResult || { permissionDenied: false, folderName: 'Music', tracks: st.pickFolderResult.tracks });
      if (plugin === 'AppShell' && method === 'pickLocalLrc') return Promise.resolve(st.pickLrcResult);
      if (plugin === 'AppShell' && method === 'checkLocalPermissions') return Promise.resolve(st.permResult);
      if (plugin === 'AppShell' && method === 'prepareLocalStream') {
        if (st.prepareOverride) return Promise.resolve(st.prepareOverride);
        return Promise.resolve({ status: 'ok', streamUrl: '/__local_audio__/' + encodeURIComponent(options.localId) });
      }
      if (plugin === 'AppShell' && method === 'releaseLocalStreams') return Promise.resolve({});
      return Promise.resolve({});
    },
    nativeCallback() { return 'cb-mock'; },
  };
}, { PNG_B64, CURRENT_RELEASE_ID });

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('dialog', d => d.accept());

// 模拟安卓 LocalAudioBridge.interceptRequest：对同源 /__local_audio__/<id> 提供标准 HTTP 206 Range 音频流
const streamReqs = [];
await page.route('**/__local_audio__/**', async route => {
  const req = route.request();
  const rangeHdr = req.headers()['range'] || '';
  streamReqs.push({ url: req.url(), range: rangeHdr });
  const total = WAV_BYTES.length;
  if (rangeHdr.startsWith('bytes=')) {
    const [sPart, ePart] = rangeHdr.slice(6).split('-');
    const start = Math.max(0, Number(sPart) || 0);
    const end = ePart ? Math.min(total - 1, Number(ePart)) : total - 1;
    const chunk = WAV_BYTES.subarray(start, end + 1);
    await route.fulfill({
      status: 206,
      headers: {
        'Content-Type': 'audio/wav',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(chunk.length),
        'Cache-Control': 'no-store',
      },
      body: chunk,
    });
    return;
  }
  await route.fulfill({
    status: 200,
    headers: {
      'Content-Type': 'audio/wav',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
      'Cache-Control': 'no-store',
    },
    body: WAV_BYTES,
  });
});

await seedRecommendationCache(page);
await page.goto(BASE, { waitUntil: 'load' });
await page.waitForSelector('.dc-topbar');
await page.waitForTimeout(400);

const L = logicDriver(page);
const calls = (plugin, method) => page.evaluate(([p, m]) => window.__nativeCalls.filter(c => c.plugin === p && (!m || c.method === m)), [plugin, method]);
const waitFor = async (fn, timeout = 8000, arg) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await L(fn, arg)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};

// 1. 进入本地音频页，校验 APK 能力标记
await L(`logic.selectPlaylist('__local');`);
await page.waitForTimeout(150);
const caps = await L(`const v = logic.renderVals().v; return { canFolder: v.canPickLocalFolder, dropHint: v.showLocalDropHint };`);
check('APK exposes Add Folder button and hides desktop drag-drop hint', caps.canFolder === true && caps.dropHint === false, caps);

// 2. 通过原生 SAF 选择单曲并验证零复制（listening-local-blobs 为空）
await L(`return logic.pickLocalFiles();`);
await page.waitForTimeout(200);
const afterFile = await L(`
  return (async () => {
    const recs = await window.ListeningLocalAudio.store.listTracks();
    const blobCount = await new Promise((resolve) => {
      const req = indexedDB.open('listening-local-blobs', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('blobs')) req.result.createObjectStore('blobs', { keyPath: 'localId' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const r = db.transaction('blobs', 'readonly').objectStore('blobs').count();
        r.onsuccess = () => { db.close(); resolve(r.result); };
        r.onerror = () => { db.close(); resolve(-1); };
      };
      req.onerror = () => resolve(-1);
    });
    const t = logic.state.queue.find(x => x.source === 'local');
    return {
      count: recs.length,
      mode: recs[0]?.storageMode,
      uri: recs[0]?.contentUri,
      blobCount,
      coverIsBlob: !!(t && typeof t.cover === 'string' && t.cover.startsWith('blob:')),
      trackId: t?.id,
      songid: t?.songid,
    };
  })();
`);
check('pickLocalFiles stores native-uri metadata with zero audio copy into listening-local-blobs',
  afterFile.count === 1 && afterFile.mode === 'native-uri' && afterFile.blobCount === 0 && afterFile.coverIsBlob,
  afterFile);

// 3. 播放原生音频：走 prepareLocalStream + /__local_audio__/<id> + 离线锁屏内嵌封面 MediaSession
await L(`logic.playTrackAt(arg);`, afterFile.trackId);
const playingA = await waitFor(`const a = document.getElementById('player-audio'); return !a.paused && a.currentTime > 0.2;`, 6000);
const prepCalls = await calls('AppShell', 'prepareLocalStream');
const audioSrc = await page.evaluate(() => document.getElementById('player-audio').getAttribute('src') || '');
await page.waitForTimeout(300);
const metaCalls = await calls('MediaSession', 'setMetadata');
const hasEmbeddedPngCover = metaCalls.some(c =>
  c.options && c.options.title === '江南'
  && Array.isArray(c.options.artwork)
  && c.options.artwork.length === 1
  && /^data:image\/png;base64,/.test(c.options.artwork[0].src)
);
check('native local playback calls prepareLocalStream and streams via same-origin /__local_audio__/',
  playingA && prepCalls.length >= 1 && audioSrc.startsWith('/__local_audio__/') && streamReqs.length >= 1,
  { playingA, audioSrc, prepCount: prepCalls.length, streamReqs: streamReqs.slice(0, 3) });
check('offline Android lockscreen MediaSession receives embedded local cover as data:image/png',
  hasEmbeddedPngCover,
  metaCalls.map(m => ({ t: m.options?.title, art: m.options?.artwork?.[0]?.src?.slice(0, 30) })));

// 4. 拖动到 12 秒并暂停，记录独立断点
await L(`const a = document.getElementById('player-audio'); a.currentTime = 12.2; a.pause(); logic.saveCurrentLocalProgress(12.2);`);
await page.waitForTimeout(200);

// 5. 添加 SAF 文件夹 + 重复添加同一文件夹去重 + 切歌再切回验证独立续播
await L(`return logic.pickLocalFolder();`);
await L(`return logic.pickLocalFolder();`);
await page.waitForTimeout(200);
const afterFolder = await L(`
  const locals = (logic.state.localTrackIds || []).map(id => logic.state.queue.find(t => t.id === id)).filter(Boolean);
  return { count: locals.length, folderCount: logic.state.localFolderCount, titles: locals.map(t => t.title), ids: locals.map(t => ({ id: t.id, title: t.title, songid: t.songid })) };
`);
check('pickLocalFolder imports folder tracks and deduplicates repeated folder selection',
  afterFolder.count === 3 && afterFolder.folderCount === 1 && afterFolder.titles.includes('稻香') && afterFolder.titles.includes('播客 第一期'),
  afterFolder);

const trackB = afterFolder.ids.find(t => t.title === '稻香');
await L(`logic.playTrackAt(arg);`, trackB.id);
await waitFor(`const a = document.getElementById('player-audio'); return !a.paused && a.currentTime > 0.1;`, 5000);
// 切回第一首，应从 12 秒自动续播
await L(`logic.playTrackAt(arg);`, afterFile.trackId);
const resumedA = await waitFor(`const a = document.getElementById('player-audio'); return a.currentTime >= 11.5;`, 5000);
check('switching back to native local track resumes from independent 12s bookmark', resumedA);

// 6. 刷新文件夹：检测 1 首新增 + 1 首缺失（同时保留通过 docKey 合并进来的江南）
await page.evaluate(() => {
  window.__nativeState.scanFolderResult = {
    permissionDenied: false,
    folderName: 'Music',
    tracks: [
      window.__nativeState.pickFolderResult.tracks[0],
      window.__nativeState.pickFolderResult.tracks[1],
      {
        contentUri: 'content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FNewTrack.wav',
        docKey: 'com.android.externalstorage.documents::primary:Music/NewTrack.wav',
        fileName: '陈奕迅 - 十年.wav',
        relPath: '陈奕迅 - 十年.wav',
        fileSize: 400044,
        lastModified: 1700000004000,
        mimeType: 'audio/wav',
        title: '十年',
        artist: '陈奕迅',
        album: '黑白灰',
        duration: 25,
      },
    ],
  };
});
await L(`return logic.refreshLocalFolders();`);
await page.waitForTimeout(200);
const afterRefresh = await L(`return { count: logic.state.localTrackIds.length, toast: logic.state.toast, hasNew: logic.state.queue.some(t => t.title === '十年') };`);
check('refreshLocalFolders scans SAF tree, imports new tracks, and reports missing count',
  afterRefresh.count === 4 && afterRefresh.hasNew && /1/.test(afterRefresh.toast || ''),
  afterRefresh);

// 7. 为单曲手动导入 .lrc 歌词（走 AppShell.pickLocalLrc），且刷新文件夹带回旧内嵌歌词时不覆盖手导歌词
await L(`return logic.importLrcForTrack(arg);`, trackB.id);
await page.waitForTimeout(200);
await page.evaluate(() => {
  window.__nativeState.scanFolderResult.tracks[1] = {
    ...window.__nativeState.scanFolderResult.tracks[1],
    lrc: '[00:00.00]旧内嵌歌词不应覆盖手导版本',
  };
});
await L(`return logic.refreshLocalFolders();`);
await page.waitForTimeout(200);
const lrcPreserved = await L(`const t = logic.state.queue.find(x => x.id === arg); return !!(t && t.lrc && t.lrc.includes('对这个世界') && !t.lrc.includes('旧内嵌'));`, trackB.id);
check('importLrcForTrack persists manual lyrics and folder refresh preserves them over embedded lyrics', lrcPreserved);

// 8. 权限失效横幅 + 重新授权 + 播放时权限失效/缺失保护
await page.evaluate(() => {
  window.__nativeState.permResult = { needsPermission: true, needsTreePermission: true, needsFilePermission: false };
});
await L(`logic.selectPlaylist('__local');`);
await waitFor(`return logic.state.localNeedsPermission === true;`, 3000);
const permBannerShown = await L(`return logic.renderVals().v.showLocalPermissionNotice;`);
const pickFolderBefore = (await calls('AppShell', 'pickLocalFolder')).length;
await L(`return logic.reauthorizeLocal();`);
await page.waitForTimeout(200);
const pickFolderAfter = (await calls('AppShell', 'pickLocalFolder')).length;
const permBannerCleared = await L(`return logic.renderVals().v.showLocalPermissionNotice === false;`);
check('SAF permission revocation shows notice and reauthorizeLocal re-opens folder picker to restore access',
  permBannerShown && pickFolderAfter > pickFolderBefore && permBannerCleared,
  { permBannerShown, pickFolderBefore, pickFolderAfter, permBannerCleared });

await page.evaluate(() => {
  window.__nativeState.prepareOverride = { status: 'missing' };
});
await L(`logic.playTrackAt(arg);`, trackB.id);
await waitFor(`return !logic.state.playing && logic.state.loadingTrackId === null && /移动|删除/.test(logic.state.toast || '');`, 4000);
const missingState = await L(`const a = document.getElementById('player-audio'); return { playing: logic.state.playing, paused: a.paused, toast: logic.state.toast };`);
check('missing native SAF URI stops previous audio and reports localFileMissing',
  missingState.playing === false && missingState.paused === true && /移动|删除/.test(missingState.toast || ''),
  missingState);

// 9. 移出单曲 + 清空列表（验证清空等待期间切到在线曲目不被误重置）并释放原生流句柄
await page.evaluate(() => { window.__nativeState.prepareOverride = null; });
await L(`return logic.removeLocalTrack(arg);`, trackB.id);
const relSingle = (await calls('AppShell', 'releaseLocalStreams')).slice(-1)[0];
const clearSwitchRes = await L(`
  return (async () => {
    const LA = window.ListeningLocalAudio;
    const online1 = { id: 9101, uid: 'netease-9101', source: 'netease', songid: '9101', title: 'Online One', artist: 'A', duration: 120 };
    const online2 = { id: 9102, uid: 'netease-9102', source: 'netease', songid: '9102', title: 'Online Two', artist: 'B', duration: 120 };
    logic.patch(s => ({ queue: [...s.queue, online1, online2], playOrder: [online1.id, online2.id, ...s.playOrder], currentId: arg, playing: true }));
    await new Promise(r => setTimeout(r, 30));
    const origClear = LA.store.clearAll;
    let releaseClear;
    LA.store.clearAll = () => new Promise(resolve => { releaseClear = () => origClear().then(resolve); });
    const p = logic.clearLocalLibrary();
    await new Promise(r => setTimeout(r, 30));
    // 清空进行中切换到队列里的在线曲目 online2
    logic.patch({ currentId: online2.id, playing: true });
    await new Promise(r => setTimeout(r, 30));
    releaseClear();
    await p;
    LA.store.clearAll = origClear;
    return { currentId: logic.state.currentId, playing: logic.state.playing, localCount: logic.state.localTrackIds.length };
  })();
`, afterFile.trackId);
const relAll = (await calls('AppShell', 'releaseLocalStreams')).slice(-1)[0];
check('removeLocalTrack and clearLocalLibrary release native streams and preserve online track switched mid-clear',
  relSingle && Array.isArray(relSingle.options.localIds) && relSingle.options.localIds.includes(trackB.songid)
  && relAll && relAll.options.clearAll === true
  && clearSwitchRes.localCount === 0
  && clearSwitchRes.currentId === 9102
  && clearSwitchRes.playing === true,
  { relSingle: relSingle?.options, relAll: relAll?.options, clearSwitchRes });

check('zero page errors during Android native local audio suite', errors.length === 0, errors);

await browser.close();
process.exit(finish());
