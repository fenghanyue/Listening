// 真正的 <audio>、页面和 API 包。所有网络曲目都由本机静音 WAV 和受控的详情响应代替。
import { BASE, launchBrowser, logicDriver, seedRecommendationCache, createChecker } from './lib.mjs';

const { check, finish } = createChecker();
const browser = await launchBrowser(['--autoplay-policy=no-user-gesture-required']);
const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
await seedRecommendationCache(ctx);
const page = await ctx.newPage(), L = logicDriver(page);
const errors = [], unexpected = [], lyrics = [], heldDetails = [];
const headers = { 'Access-Control-Allow-Origin': '*' };
const wav = Buffer.alloc(44 + 8000 * 48, 128);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
page.on('pageerror', e => errors.push(String(e)));
await page.route('**/*', route => {
  const url = new URL(route.request().url());
  if (url.origin === new URL(BASE).origin && !/^\/(proxy|stream|sc-client-id)/.test(url.pathname)) return route.continue();
  if (url.searchParams.get('type') === 'url' || url.hostname === 'audio.example') {
    return route.fulfill({ headers, contentType: 'audio/wav', body: wav });
  }
  if (url.searchParams.get('type') === 'lrc' || url.pathname.endsWith('/lyric')) {
    if (url.hostname === 'api.injahow.cn') return route.fulfill({ headers, body: '[00:00.00]Recovered' });
    lyrics.push(route);
    return;
  }
  if (url.pathname === '/v2/music/tencent') {
    const mid = url.searchParams.get('mid');
    const reply = () => route.fulfill({ headers, json: { code: 200, data: { mid, url: 'https://audio.example/' + mid + '.wav' } } });
    if (mid === '4') { heldDetails.push(reply); return; }
    return reply();
  }
  if (url.hostname === 'cover.example') return route.fulfill({ headers, status: 204 });
  unexpected.push(url.href);
  return route.abort();
});
const waitForAudio = () => page.waitForFunction(() => {
  const a = document.getElementById('player-audio');
  return !a.paused && a.currentTime > 0.35;
}, null, { timeout: 4000 });
const snapshot = () => L('return { current: logic.state.currentId, loading: logic.state.loadingTrackId, watching: logic._loadWatchdogTrackId, playing: logic.state.playing, lyrics: logic.state.lyrics[0]?.text, plays: window.__plays };');
try {
  await page.goto(BASE);
  await page.waitForSelector('.dc-topbar');
  await L(`
    window.__plays = 0; logic._audio.addEventListener("play", () => window.__plays++);
    const queue = [1,2,3,4,5].map(id => ({ id, source: id === 3 || id === 4 ? "qq" : "netease", songid: String(id),
      title: "Test " + id, artist: "Test", album: "Album", cover: "https://cover.example/p.png", duration: 48, lrc: id === 4 ? "[00:00.00]Fourth" : null }));
    logic.patch({ queue, playOrder: queue.map(t => t.id), currentId: 1, playMode: 0, playing: false });
    logic.handleTrackEnd();
  `);
  await waitForAudio();
  let s = await snapshot();
  check('automatic advance starts NetEase audio while lyrics are still pending',
    s.current === 2 && s.playing && s.plays === 1 && !s.lyrics && s.loading == null && s.watching == null && lyrics.length === 1, s);
  // 保留两次真实的 6 秒歌词超时，跨过原有的 12 秒加载限制。
  await page.waitForFunction(() => document.getElementById('player-audio').currentTime > 12.4, null, { timeout: 18000 });
  s = await snapshot();
  check('slow fallback lyrics do not skip or restart the playing song',
    s.current === 2 && s.playing && s.plays === 1 && lyrics.length === 2 && s.lyrics === 'Recovered', s);
  for (const route of lyrics.splice(0)) await route.abort().catch(() => {});

  await L('return logic.prefetchTrack(logic.state.queue[2]);');
  await L('logic.stepTrack(1);');
  await waitForAudio();
  s = await snapshot();
  check('QQ prefetch shares one pending lyrics request with playback', s.current === 3 && s.plays === 2 && !s.lyrics && lyrics.length === 1, s);
  const pending = page.waitForRequest(r => r.url().endsWith('mid=4'), { timeout: 3000 });
  await L('logic.stepTrack(1);');
  await pending;
  const cancelled = await L('const stopped = logic._audio.paused && !logic._audio.getAttribute("src"); logic.togglePlay(); return stopped;');
  await lyrics.pop().fulfill({ headers, json: { data: { lrc: '[00:00.00]Late QQ' } } });
  await heldDetails.pop()();
  await page.waitForFunction(() => window.__plays === 2);
  await page.waitForTimeout(100);
  s = await snapshot();
  check('switching unloads old audio and pause cancels the delayed new source',
    cancelled && s.current === 4 && !s.playing && s.plays === 2 && !s.watching && s.lyrics === 'Fourth', s);

  const paused = await L(`
    const t = logic.state.queue[4]; t.audioUrl = "https://audio.example/pre-progress.wav";
    logic._audio.addEventListener("play", () => logic.togglePlay(), { once: true }); logic.startTrack(t);
    return new Promise(resolve => setTimeout(() => { logic.handleLoadTimeout(t.id);
    resolve(!logic.state.playing && logic.state.currentId === 5 && logic._audio.paused && logic._loadWatchdogTrackId == null); }, 400));
  `);
  check('pause before the first timeupdate cancels delayed timeouts', paused, await snapshot());

  const shuffle = await L(`
    logic.unloadAudio(); logic.loadAndPlay = () => {}; logic.resetShuffle();
    logic.patch({ playOrder: [1, 2, 3, 4, 5], playMode: 1, currentId: 1 });
    const originalRandom = Math.random; Math.random = () => 0.99;
    try {
     const cur = () => logic.state.currentId; const expected = logic._shufflePrefetchedNextId = logic.pickShuffleNextId();
     Math.random = () => 0; logic.stepTrack(1); const next = cur();
     logic.stepTrack(-1); const prev = cur(); logic.handleTrackEnd(); const forward = cur();
     const ids = [1, next];
     for (let i=0; i<13; i++) {
       if (i%2) logic.stepTrack(1); else logic.handleTrackEnd();
       ids.push(cur());
       // 刚进入下一轮时回退再前进，不应该把上一轮末尾的歌从本轮跳过。
       if (i===3) { logic.stepTrack(-1); logic.stepTrack(1); }
     }
     logic._shufflePrefetchedNextId = 5; logic.removeFromQueue(5); logic.stepTrack(1); const removed = cur();
     logic._cachedKeys = new Set(["netease:2", "qq:3"]); logic.patch({ online:false, currentId:2 });
     logic._shufflePrefetchedNextId = 4; logic.stepTrack(1); const offline = cur();
     logic.stepTrack(-1); const offlinePrev = cur(); logic._cachedKeys = new Set(["netease:2"]);
     const only = logic.pickShuffleNextId(); logic._cachedKeys.clear(); const none = logic.pickShuffleNextId();
     logic.cycleMode(); logic.cycleMode(); logic.cycleMode();
     const reset = !logic._shuffle;
     logic.patch({ currentId: 1, online: true, playing: false });
     logic._shufflePrefetchedNextId = 4;
     logic.removeFromQueue(1);
     return { expected, next, prev, forward, ids, removed, offline, offlinePrev, only, none, reset, replacement: cur(), paused: !logic.state.playing };
    } finally { Math.random = originalRandom; logic.unloadAudio(); }
  `);
  check('manual and automatic shuffle follow prefetch and real back/forward history',
    shuffle.expected === 5 && shuffle.next === 5 && shuffle.prev === 1 && shuffle.forward === 5, shuffle);
  check('three complete shuffle rounds have no repeats inside a round or at boundaries',
    [0,5,10].every(i => new Set(shuffle.ids.slice(i, i+5)).size === 5)
    && shuffle.ids.every((id, i, ids) => i === 0 || id !== ids[i-1]), shuffle.ids);
  check('shuffle discards removed and unavailable songs, handles one/zero choices, resets on mode change',
    shuffle.removed !== 5 && shuffle.offline === 3 && shuffle.offlinePrev === 2 && shuffle.only === 2 && shuffle.none === null && shuffle.reset, shuffle);
  check('removing a paused current song preserves the shuffled next choice and stays paused',
    shuffle.replacement === 4 && shuffle.paused, shuffle);
  check('no page errors or unexpected outside requests', !errors.length && !unexpected.length, { errors, unexpected });
} finally {
  await browser.close();
}
process.exit(finish());
