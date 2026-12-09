// 迷你播放器（不联网）：电脑上的 Chrome / Edge 点音量那一排的按钮，播放器单独弹成一个浮在所有窗口最上面的小窗
// （Document Picture-in-Picture）。默认进入 420×148 歌词态（上面保持 420×100 播放器 + 底部缩进 20px 可拖动进度条，
// 下面展开 48px 全宽两行连续滚词）；点「词 / LYR」可收起回 420×100 普通态，再点重新展开；播放队列（420×420）与歌词态互斥，
// 弹在播放器下面，每行能上移 / 下移 / 移出；跟着主题换黑白、跟着界面语言换中英文；「回到网页」关掉小窗。startTrack 换成只记一笔的假函数。
// 注意两点：
// - 不能用 page.route / ctx.route 拦请求：Playwright 一拦，搬到小窗里的样式表就加载不出来（图标变成一串英文）。
//   这里只监听、不拦，最后检查没有请求出本机。
// - 没界面的 Chromium 不管小窗要多大，开出来跟主窗口一样大：用 setViewportSize 当作窗口被改了大小
import { OUT, BASE, launchBrowser, logicDriver, createChecker, seedRecommendationCache } from './lib.mjs';

const { check, finish } = createChecker();
const browser = await launchBrowser();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
await seedRecommendationCache(ctx);
const external = [];
ctx.on('request', req => {
  const u = new URL(req.url());
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  if (u.origin !== new URL(BASE).origin || /^\/(proxy|stream|sc-client-id)/.test(u.pathname)) external.push(u.href);
});
const errors = [];
const page = await ctx.newPage();
page.on('pageerror', e => errors.push('page: ' + String(e)));
await page.goto(BASE, { waitUntil: 'load' });
await page.waitForSelector('.dc-topbar');
await page.waitForTimeout(800); // 等启动时那次已缓存索引读完
const L = logicDriver(page);

const T = (id, title, artist, album) => ({ id, songid: String(7000 + id), title, artist, album, source: 'netease', duration: 200, cover: null });
const TRACKS = [T(1, '第一首', '歌手甲', '专辑一'), T(2, '第二首', '歌手乙', '专辑二'), T(3, '第三首', '歌手丙', ''), T(4, '第四首', '歌手丁', ''),
  ...[5, 6, 7, 8, 9, 10, 11, 12].map(i => T(i, `第${i}首`, '歌手', ''))];
const SAMPLE_LYRICS = [
  { time: 0, text: '午后的风轻轻吹过窗台' },
  { time: 5, text: '屏幕上跳动着熟悉的节拍' },
  { time: 10, text: '这句故意写得非常非常长用来测试全宽单行歌词放不下时末尾省略号截断效果' },
  { time: 15, text: '下一句浅灰跟在下面顺滑往上滚' },
  { time: 20, text: '切去别的软件也一直置顶' },
];

// 每一段从同一份数据开始：曲库 12 首，播放队列前 4 首，暂停在第二首的第 10 秒。去补歌词的只记个数
const seed = (opt = {}) => L(`
  logic.__started = [];
  logic.startTrack = function (t, at) { logic.__started.push(t.id); logic.patch({ currentId: t.id, currentTime: at || 0, playing: true }); };
  logic.__lyricsAsked = 0;
  logic._lyricsShownFor = null;
  logic.ensureLyricsForCurrent = function () { logic.__lyricsAsked++; };
  logic.prefetchTrack = async function () {}; // 真放起来时会预取下一首（要联网）
  logic.patch({
    page: 'search', openMenu: null, rightPanel: 'browse', mediaView: 'cover', toast: null, theme: 'light',
    queue: arg.tracks, playOrder: arg.order || [1, 2, 3, 4], currentId: arg.current ?? 2, currentTime: arg.currentTime ?? 10, playing: false, playMode: 0,
    online: true, offlineOnly: false,
    lyrics: arg.lyrics ?? [], lyricsTrackId: arg.lyricsTrackId ?? null, lyricsLoading: !!arg.lyricsLoading, loadingTrackId: null,
  });
`, { tracks: TRACKS, ...opt });
const wait = (ms) => page.waitForTimeout(ms);

const btn = page.locator('button[aria-label="迷你播放器"]');
const openMini = async () => {
  const [mp] = await Promise.all([ctx.waitForEvent('page'), btn.click()]);
  mp.on('pageerror', e => errors.push('mini: ' + String(e)));
  await mp.waitForFunction(() => document.body.classList.contains('sw-mp'));
  await mp.waitForFunction(() => [...document.fonts].some(f => /Material/.test(f.family) && f.status === 'loaded'), null, { timeout: 15000 });
  return mp;
};
// 小窗里看到的样子
const view = (mp) => mp.evaluate(() => {
  const $ = (s) => document.querySelector(s);
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
  // 下面那一排键：按顺序记下是哪个键、在哪儿、字色
  const ctrls = [...document.querySelectorAll('.sw-mp-ctrls > button')].map(b => ({
    act: b.getAttribute('data-act'), color: getComputedStyle(b).color, ...r(b),
  }));
  const listIcon = $('[data-act="list"] .ms');
  const lyBtn = $('[data-act="lyrics"]');
  const lyKey = $('.sw-mp-lykey');
  const lyPanel = $('.sw-mp-lypanel');
  const lyView = $('.sw-mp-lyview');
  const lyEmpty = $('.sw-mp-lyempty');
  const barHit = $('.sw-mp-bar-hit');
  const bar = $('.sw-mp-bar');
  const thumb = $('.sw-mp-thumb');
  const tip = $('.sw-mp-timetip');
  const lyRows = [...document.querySelectorAll('.sw-mp-ly')].map(row => {
    const span = row.querySelector('span');
    return {
      text: row.textContent, cur: row.classList.contains('is-cur'), ...r(row),
      ellipsis: span ? (span.scrollWidth > span.clientWidth && getComputedStyle(span).textOverflow === 'ellipsis') : false,
    };
  });
  return {
    theme: document.documentElement.getAttribute('data-app-theme'), bg: getComputedStyle(document.body).backgroundColor,
    ink: getComputedStyle(document.body).color,
    title: $('.sw-mp-t').textContent, artist: $('.sw-mp-a').textContent, cover: $('.sw-mp-cover').textContent, coverBox: r($('.sw-mp-cover')),
    metaButtons: document.querySelectorAll('.sw-mp-meta button').length,
    ctrls, row: r($('.sw-mp-ctrls')), listIcon: [listIcon.textContent, getComputedStyle(listIcon).transform],
    lyKeyFontSize: parseFloat(getComputedStyle(lyKey).fontSize),
    play: [$('[data-act="play"] .ms').textContent, $('[data-act="play"]').getAttribute('aria-label'), $('[data-act="play"]').disabled],
    mode: [$('[data-act="mode"] .ms').textContent, $('[data-act="mode"]').getAttribute('aria-label'), $('[data-act="mode"]').className],
    lyricsBtn: [lyBtn.textContent, lyBtn.getAttribute('aria-label'), lyBtn.classList.contains('is-on'), lyBtn.getAttribute('aria-pressed')],
    stepDisabled: [$('[data-act="prev"]').disabled, $('[data-act="next"]').disabled],
    barHit: r(barHit), barBox: r(bar), thumbBox: r(thumb),
    thumbVisible: Number(getComputedStyle(thumb).opacity) === 1,
    seekingUI: barHit.classList.contains('is-seeking'),
    timeTip: { show: tip.classList.contains('is-show'), text: tip.textContent, box: r(tip) },
    lyricsOpen: document.body.classList.contains('is-lyrics'),
    list: document.body.classList.contains('is-list'), listBtnOn: $('[data-act="list"]').classList.contains('is-on'),
    lyPanelBox: r(lyPanel), lyPanelVisible: getComputedStyle(lyPanel).display !== 'none',
    lyViewBox: r(lyView), lyEmpty: lyPanel.classList.contains('is-empty'), lyEmptyText: lyEmpty.textContent,
    lyEmptyPulsing: lyEmpty.classList.contains('is-pulsing'), lyRows,
    rows: [...document.querySelectorAll('.sw-mp-row')].map(row => ({
      id: Number(row.getAttribute('data-id')), cur: row.classList.contains('is-current'),
      up: row.querySelector('[data-act="up"]').disabled, down: row.querySelector('[data-act="down"]').disabled,
    })),
    count: $('.sw-mp-count').textContent,
    body: r(document.body), player: r($('.sw-mp-player')), listBox: r($('.sw-mp-list')), H: document.documentElement.clientHeight,
    // 图标字体没加载出来时，.ms 里的连字会显示成 skip_next 这样一长串字母
    wideIcons: [...document.querySelectorAll('.ms')].filter(el => el.getClientRects().length && el.getBoundingClientRect().width > 32).map(el => el.textContent),
    // 主页面的 html 上 ms-loading 会把图标藏起来（图标字体还没到的时候）；小窗的 html 上没有它，图标不能跟着藏
    hiddenIcons: [...document.querySelectorAll('.ms')].filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'hidden'
      && getComputedStyle(el.parentElement).visibility !== 'hidden').map(el => el.textContent),
    unlabeled: [...document.querySelectorAll('button')].filter(b => !(b.getAttribute('aria-label') || '').trim()).map(b => b.outerHTML.slice(0, 80)),
  };
});
const shot = async (mp, name) => { await mp.mouse.move(-50, -50); await mp.waitForTimeout(150); await mp.screenshot({ path: `${OUT}/miniplayer-${name}.png` }); };
const closed = (mp) => new Promise(resolve => { if (mp.isClosed()) resolve(true); mp.once('close', () => resolve(true)); setTimeout(() => resolve(mp.isClosed()), 3000); });

// 30 秒的静音 WAV（8kHz、8 位、单声道）：给 audio 元素装上"正在放的那首"，才有真的播放 / 暂停 / 跳转
const WAV = (() => {
  const n = 8000 * 30;
  const b = Buffer.alloc(44 + n, 0x80);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(n, 40);
  return 'data:audio/wav;base64,' + b.toString('base64');
})();
const loadAudio = () => page.evaluate(src => new Promise(resolve => {
  const a = document.getElementById('player-audio');
  const timer = setTimeout(() => resolve(false), 5000);
  a.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(true); }, { once: true });
  a.src = src;
}), WAV);

// ---- 按钮：只在电脑浏览器里出（APK 里没有，见 native 测试） ----
await seed();
await wait(150);
check('mini player button sits in the volume row', await btn.isVisible() && (await btn.getAttribute('title')).startsWith('迷你播放器'));

// ---- 打开：没界面的 Chromium 开出来的小窗跟主窗口一样高，就像上回开着播放队列关掉的窗口 → 队列直接展开 ----
let mp = await openMini();
let st = await L(`return { open: logic.state.miniPlayerOpen, list: logic._mpListOpen, lyrics: logic._mpLyricsOpen };`);
check('a tall window (closed last time with the queue open) reopens with the queue showing (not lyrics)',
  st.open && st.list && !st.lyrics && (await view(mp)).list && (await btn.getAttribute('class')).includes('is-on'), st);
await btn.click();
const gone = await closed(mp);
await wait(100);
st = { gone, open: await L(`return logic.state.miniPlayerOpen;`), cls: await btn.getAttribute('class') };
check('the button closes it again', st.gone && !st.open && st.cls.includes('is-dim'), st);

// ---- 默认打开：420×148 上下歌词态（上 100 播放器 + 底部缩进 20px 可拖进度条 + 下 48 两行滚词），自动补拉歌词 ----
await seed({ currentTime: 60 });
await page.evaluate(() => {
  const orig = documentPictureInPicture.requestWindow.bind(documentPictureInPicture);
  documentPictureInPicture.requestWindow = async (o) => { window.__mpOpts = o; const w = await orig(o); w.innerHeight = 148; return w; };
});
mp = await openMini();
await mp.setViewportSize({ width: 420, height: 148 });
await wait(150);
const opts = await page.evaluate(() => window.__mpOpts);
check('asks for 420×148, hides Chrome\'s own back-to-tab button, lets Chrome reopen it where the user left it',
  opts.width === 420 && opts.height === 148 && opts.disallowReturnToOpener === true && !('preferInitialWindowPlacement' in opts), opts);
let v = await view(mp);
check('opens directly in 420×148 stacked lyrics mode with 420×100 player on top, 420×48 lyrics below, and auto-fetches lyrics',
  v.lyricsOpen && !v.list && v.body.w === 420 && v.body.h === 148
  && v.player.y === 0 && v.player.h === 100 && v.lyPanelVisible
  && v.lyPanelBox.x === 0 && v.lyPanelBox.y === 100 && v.lyPanelBox.w === 420 && v.lyPanelBox.h === 48
  && (await L(`return logic.__lyricsAsked;`)) === 1,
  { body: v.body, player: v.player, panel: v.lyPanelBox, asked: await L(`return logic.__lyricsAsked;`) });
const openActs = v.ctrls.map(c => c.act).join();
const openOneRow = v.ctrls.every(c => Math.abs((c.y + c.h / 2) - (v.ctrls[0].y + v.ctrls[0].h / 2)) <= 0.5)
  && v.ctrls.every((c, i) => i === 0 || c.x > v.ctrls[i - 1].r);
const byAct = Object.fromEntries(v.ctrls.map(c => [c.act, c]));
check('top player keeps 68×68 cover, 38×38 play, 17px 词 key, and unified ink-black non-active buttons',
  openActs === 'mode,prev,play,next,lyrics,list,back' && openOneRow && v.coverBox.w === 68 && v.coverBox.h === 68
  && v.coverBox.y === 12 && v.row.r <= 420 && byAct.play.w === 38 && byAct.play.h === 38
  && v.lyricsBtn[0] === '词' && v.lyricsBtn[2] === true && v.lyricsBtn[3] === 'true' && v.lyKeyFontSize === 17
  && ['mode', 'prev', 'next', 'list', 'back'].every(a => byAct[a].color === v.ink),
  { openActs, openOneRow, cover: v.coverBox, play: byAct.play, lyKeyFontSize: v.lyKeyFontSize, ink: v.ink, colors: Object.fromEntries(v.ctrls.map(c => [c.act, c.color])) });
check('inset progress bar aligns at 20px margins with always-visible centered red thumb inside 100px',
  v.barHit.x === 20 && v.barHit.w === 380 && v.thumbVisible && v.thumbBox.w === 8 && v.thumbBox.h === 8
  && Math.abs((v.thumbBox.y + v.thumbBox.h / 2) - (v.barBox.y + v.barBox.h / 2)) <= 1
  && v.thumbBox.y >= v.coverBox.b && v.thumbBox.b <= 100 && !v.timeTip.show,
  { barHit: v.barHit, barBox: v.barBox, thumbBox: v.thumbBox, coverB: v.coverBox.b });
check('icons draw as icons (the icon font loaded in the small window) and none is hidden', v.wideIcons.length === 0 && v.hiddenIcons.length === 0, [...v.wideIcons, ...v.hiddenIcons]);
check('every button has a screen-reader label', v.unlabeled.length === 0, v.unlabeled);

// 歌词区加载中与暂无歌词状态：窗口保持 420×148 不变
await L(`logic.patch({ lyrics: [], lyricsTrackId: null, lyricsLoading: true });`);
await wait(120);
v = await view(mp);
check('shows pulsing 歌词加载中… in lyrics drawer while loading',
  v.lyEmpty && v.lyEmptyText === '歌词加载中…' && v.lyEmptyPulsing && v.body.h === 148, v.lyEmptyText);
await L(`logic.patch({ lyrics: [], lyricsTrackId: 2, lyricsLoading: false });`);
await wait(120);
v = await view(mp);
check('shows steady 暂无歌词 in lyrics drawer when unavailable',
  v.lyEmpty && v.lyEmptyText === '暂无歌词' && !v.lyEmptyPulsing && v.body.h === 148, v.lyEmptyText);

// 全宽两行连续向上滚动歌词（当前句在顶槽 + 下一句紧跟其下）+ 超长句末尾省略号 + 纯展示不跳进度
await L(`logic.patch({ lyrics: arg, lyricsTrackId: 2, lyricsLoading: false, currentTime: 10 });`, SAMPLE_LYRICS);
await wait(500);
v = await view(mp);
const curRow = v.lyRows[2];
const nextRow = v.lyRows[3];
check('renders full-width 2-line rolling lyrics (current red on top + next line below) with long line truncated by ellipsis',
  !v.lyEmpty && v.lyRows.length === 5 && curRow.cur && !nextRow.cur
  && Math.abs(curRow.y - v.lyViewBox.y) <= 1.5 && Math.abs(curRow.h - 20) <= 0.5
  && Math.abs(nextRow.y - curRow.b) <= 1.5 && nextRow.b <= v.lyViewBox.b + 1 && curRow.ellipsis,
  { lyViewBox: v.lyViewBox, curRow, nextRow });
// 给进度条设个显眼进度再截白底/黑底/英文图，方便直观看居中红方块与按钮协调度
await L(`logic.patch({ currentTime: 10 });`);
await wait(150);
await shot(mp, 'lyrics');
// 点击歌词行不改变播放时间
await mp.click('.sw-mp-ly:nth-child(4)');
await wait(80);
check('clicking a lyric line does not seek playback', (await L(`return logic.state.currentTime;`)) === 10);
// 播放进度推进到下一句时，下一句顺滑上滚到第一行并高亮
await L(`logic.patch({ currentTime: 16 });`);
await wait(500);
v = await view(mp);
check('advancing currentTime scrolls the next lyric line into the top slot and highlights it',
  v.lyRows[3].cur && !v.lyRows[2].cur && Math.abs(v.lyRows[3].y - v.lyViewBox.y) <= 1.5,
  v.lyRows[3]);

// 暗色主题与英文下的 420×148 歌词态截图
await L(`logic.patch({ theme: 'dark', currentTime: 10 });`);
await wait(500);
const darkLyrics = await view(mp);
await shot(mp, 'lyrics-dark');
await L(`logic.setLang('en');`);
await wait(150);
const enLyrics = await view(mp);
await shot(mp, 'lyrics-en');
check('lyrics mode switches to dark theme and English 13px LYR badge',
  darkLyrics.theme === 'dark' && enLyrics.lyricsBtn[0] === 'LYR' && enLyrics.lyricsBtn[1] === 'Lyrics' && enLyrics.lyKeyFontSize === 13,
  { darkTheme: darkLyrics.theme, enBtn: enLyrics.lyricsBtn, enSize: enLyrics.lyKeyFontSize });
await L(`logic.setLang('zh'); logic.patch({ theme: 'light' });`);
await wait(150);

// 真实按住拖动进度条（2A）：拖动中放大滑块、浮出实时时间、实时联动歌词，松手才真正提交音频跳转
await seed({ lyrics: SAMPLE_LYRICS, lyricsTrackId: 2, currentTime: 2 });
check('test audio loaded for drag seek', await loadAudio());
await wait(150);
const hitBox = (await view(mp)).barHit;
const midY = hitBox.y + hitBox.h / 2;
await mp.mouse.move(hitBox.x + hitBox.w * 0.1, midY);
await mp.mouse.down();
await mp.mouse.move(hitBox.x + hitBox.w * 0.5, midY, { steps: 6 });
await wait(250);
const midDrag = await view(mp);
const midAudioTime = await L(`return { audio: document.getElementById('player-audio').currentTime, state: logic.state.currentTime, seeking: logic.state.seeking };`);
await mp.screenshot({ path: `${OUT}/miniplayer-lyrics-seeking.png` });
check('dragging previews progress, enlarges thumb to 12px, shows floating time tip and rolls lyrics without seeking audio yet',
  midDrag.seekingUI && midDrag.thumbBox.w === 12 && midDrag.thumbBox.h === 12
  && midDrag.timeTip.show && midDrag.timeTip.text === '0:15 / 0:30'
  && midDrag.lyRows[3].cur && midAudioTime.seeking === true && Math.abs(midAudioTime.state - 15) < 0.5
  && midAudioTime.audio < 1,
  { thumb: midDrag.thumbBox, tip: midDrag.timeTip, audio: midAudioTime, curRow3: midDrag.lyRows[3] });
await mp.mouse.up();
await wait(150);
const afterDrag = await view(mp);
const afterAudioTime = await L(`return { audio: document.getElementById('player-audio').currentTime, state: logic.state.currentTime, seeking: logic.state.seeking };`);
check('releasing drag commits audio seek, hides time tip and restores 8px thumb',
  !afterDrag.seekingUI && !afterDrag.timeTip.show && afterDrag.thumbBox.w === 8
  && afterAudioTime.seeking === false && Math.abs(afterAudioTime.audio - 15) < 0.4 && Math.abs(afterAudioTime.state - 15) < 0.4,
  { tip: afterDrag.timeTip, thumb: afterDrag.thumbBox, audio: afterAudioTime });

// 开着歌词态且暂停着换曲目时，后台自动补拉歌词
const askedBeforeLyricsSwitch = await L(`return logic.__lyricsAsked;`);
await L(`logic.patch({ currentId: 3, playing: false });`);
await wait(120);
check('with lyrics open, changing songs while paused auto-fetches lyrics',
  (await L(`return logic.__lyricsAsked;`)) === askedBeforeLyricsSwitch + 1);

// 拖大歌词小窗：内容固定 420×148 贴在左上角
await mp.setViewportSize({ width: 640, height: 300 });
await wait(120);
v = await view(mp);
check('dragging the lyrics window bigger does not stretch it',
  v.body.x === 0 && v.body.y === 0 && v.body.w === 420 && v.body.h === 148, v.body);

// ---- 点「词」收起歌词：切回 420×100 普通迷你播放器，进度条位置纹丝不动且滑块不裁边，收起态「词」也统一主墨色 ----
await seed({ currentTime: 70 });
await page.evaluate(() => { const a = document.getElementById('player-audio'); a.removeAttribute('src'); a.load(); });
await wait(100);
await mp.click('[data-act="lyrics"]');
await mp.setViewportSize({ width: 420, height: 100 });
await wait(150);
v = await view(mp);
const foldedByAct = Object.fromEntries(v.ctrls.map(c => [c.act, c]));
check('clicking 词 folds lyrics away into the 420×100 normal mini player with unclipped centered thumb and ink-black 词 key',
  !v.lyricsOpen && !v.list && !v.lyPanelVisible && v.body.w === 420 && v.body.h === 100 && v.player.y === 0 && v.player.h === 100
  && v.lyricsBtn[2] === false && v.lyricsBtn[3] === 'false'
  && ['mode', 'prev', 'next', 'lyrics', 'list', 'back'].every(a => foldedByAct[a].color === v.ink)
  && v.barHit.x === 20 && v.barHit.w === 380 && v.thumbVisible && v.thumbBox.b <= 100,
  { body: v.body, lyricsBtn: v.lyricsBtn, thumbBox: v.thumbBox, ink: v.ink, colors: Object.fromEntries(v.ctrls.map(c => [c.act, c.color])) });
check('shows the current song: title, artist — album, cover letter',
  v.title === '第二首' && v.artist === '歌手乙 — 专辑二' && v.cover === '第', v);
const acts = v.ctrls.map(c => c.act).join();
const oneRow = v.ctrls.every(c => Math.abs((c.y + c.h / 2) - (v.ctrls[0].y + v.ctrls[0].h / 2)) <= 0.5)
  && v.ctrls.every((c, i) => i === 0 || c.x > v.ctrls[i - 1].r);
check('normal mode has one row of seven buttons: mode, previous, play, next, lyrics, queue, back at the far right',
  acts === 'mode,prev,play,next,lyrics,list,back' && oneRow && v.metaButtons === 0 && Math.abs(v.ctrls[6].r - v.row.r) <= 0.5,
  { acts, oneRow, meta: v.metaButtons });
check('cover and buttons sit cleanly above the bottom inset progress bar inside 100px', v.coverBox.w === 68 && v.coverBox.h === 68
  && v.coverBox.y === 12 && v.ctrls.every(c => c.b <= v.thumbBox.y + 1) && v.row.r <= 420,
  { cover: v.coverBox, row: v.row, thumb: v.thumbBox });
check('the queue button is a list with a downward arrow (list_arrow without flipping)',
  v.listIcon[0] === 'list_arrow' && v.listIcon[1] === 'none', v.listIcon);
await shot(mp, 'default');

// 普通态拖大窗口：照旧贴在左上角 420×100
await mp.setViewportSize({ width: 640, height: 300 });
await wait(150);
v = await view(mp);
check('dragging the normal window bigger does not stretch the player', v.body.x === 0 && v.body.y === 0 && v.body.w === 420 && v.body.h === 100, v.body);
await mp.setViewportSize({ width: 420, height: 100 });

// ---- 跟着主页面：主题、语言、没歌、普通态不补词 ----
await L(`logic.patch({ theme: 'dark' });`);
await wait(150);
const dark = await view(mp);
await shot(mp, 'dark');
await L(`logic.patch({ theme: 'light' });`);
await wait(150);
const light = await view(mp);
check('follows the light / dark theme', dark.theme === 'dark' && light.theme === 'light' && dark.bg !== light.bg, [dark.bg, light.bg]);

const mpText = (mp) => mp.evaluate(() => {
  const $ = (s) => document.querySelector(s);
  const label = (el) => el.getAttribute('aria-label');
  const row = $('.sw-mp-row');
  return {
    lang: document.documentElement.lang, title: document.title,
    lyricsKey: $('.sw-mp-lykey').textContent,
    buttons: ['back', 'mode', 'prev', 'play', 'next', 'lyrics', 'list'].map(a => label($(`[data-act="${a}"]`))),
    row: row ? [...row.querySelectorAll('button')].map(label) : [],
    head: $('.sw-mp-list-t').textContent, count: $('.sw-mp-count').textContent,
  };
});
await L(`logic.setLang('en'); logic.toggleMiniPlayerList();`);
await wait(150);
const enText = await mpText(mp);
await shot(mp, 'english');
await L(`logic.toggleMiniPlayerList(); logic.setLang('zh');`);
await wait(150);
const zhText = await mpText(mp);
check('switching the page to English switches the small window too (title, button labels, LYR, queue)',
  JSON.stringify(enText) === JSON.stringify({ lang: 'en', title: 'Listening', lyricsKey: 'LYR',
    buttons: ['Back to page', 'Repeat all', 'Previous', 'Play', 'Next', 'Lyrics', 'Queue'],
    row: ['Move up', 'Move down', 'Remove from queue'], head: 'Queue', count: '4 songs' }), enText);
check('…and back to Chinese', zhText.lang === 'zh-CN' && zhText.title === '听音乐' && zhText.lyricsKey === '词'
  && zhText.buttons.join() === '回到网页,列表循环,上一首,播放,下一首,歌词,播放队列', zhText);

// 普通态（歌词收起）下暂停换歌：保持安静不去补歌词
const askedBeforeNormalSwitch = await L(`return logic.__lyricsAsked;`);
await L(`logic.patch({ currentId: 3, playing: false });`);
await wait(100);
check('with lyrics folded away, changing songs while paused does not fetch lyrics',
  (await L(`return logic.__lyricsAsked;`)) === askedBeforeNormalSwitch);

await L(`logic.patch({ currentId: null, playOrder: [] });`);
await wait(100);
v = await view(mp);
check('with nothing to play: 暂无播放, play / prev / next disabled', v.title === '暂无播放' && v.play[2] && v.stepDisabled.every(Boolean), v);

// ---- 键：播放模式、播放、上一首 / 下一首 ----
await seed();
await wait(100);
const modes = [];
for (let i = 0; i < 3; i++) {
  await mp.click('[data-act="mode"]');
  await wait(80);
  modes.push([await L(`return logic.state.playMode;`), ...(await view(mp)).mode]);
}
check('mode button cycles 随机播放 → 单曲循环 → 列表循环 and shows it',
  JSON.stringify(modes) === JSON.stringify([[1, 'shuffle', '随机播放', 'is-on'], [2, 'repeat_one', '单曲循环', 'is-on'], [0, 'repeat', '列表循环', 'is-dim']]), modes);
await mp.click('[data-act="play"]');
await wait(80);
await mp.click('[data-act="next"]');
await wait(80);
await mp.click('[data-act="prev"]');
await wait(80);
st = await L(`return { started: logic.__started, playing: logic.state.playing };`);
v = await view(mp);
check('play, next and previous drive the player', JSON.stringify(st.started) === '[2,3,2]' && st.playing && v.play[0] === 'pause' && v.play[1] === '暂停', { ...st, play: v.play });

// 真的音频：播放 / 暂停、空格键、点进度条跳转
await seed();
check('test audio loaded into the player', await loadAudio());
await mp.click('[data-act="play"]');
await page.waitForFunction(() => !document.getElementById('player-audio').paused, null, { timeout: 5000 }).catch(() => {});
await wait(200);
const playing1 = await L(`return logic.state.playing;`);
await mp.click('[data-act="play"]');
await wait(200);
const playing2 = await L(`return logic.state.playing;`);
check('play / pause toggles the real audio', playing1 === true && playing2 === false, [playing1, playing2]);
await mp.keyboard.press('Space');
await wait(300);
const spacePlay = await L(`return logic.state.playing;`);
await mp.keyboard.press('Space');
await wait(300);
check('space bar plays and pauses', spacePlay === true && (await L(`return logic.state.playing;`)) === false, spacePlay);
await mp.click('[data-act="seek"]', { position: { x: 95, y: 8 } });
await wait(150);
st = await L(`return { audio: document.getElementById('player-audio').currentTime, state: logic.state.currentTime };`);
check('clicking the progress bar seeks (a quarter of 380px → 7.5s of 30s)', Math.abs(st.audio - 7.5) < 0.3 && Math.abs(st.state - 7.5) < 0.3, st);

// ---- 歌词态与播放队列互斥切换 ----
await seed({ lyrics: SAMPLE_LYRICS, lyricsTrackId: 2 });
await wait(100);
await mp.click('[data-act="lyrics"]');
await mp.setViewportSize({ width: 420, height: 148 });
await wait(100);
v = await view(mp);
check('clicking 词 from normal mode re-enters 420×148 lyrics mode', v.lyricsOpen && !v.list && v.body.h === 148);
// 从歌词态点队列 → 自动收起歌词并展开播放队列
await mp.click('[data-act="list"]');
await wait(120);
v = await view(mp);
check('opening the queue from lyrics mode closes lyrics and keeps the 100px player at top while window resizes',
  !v.lyricsOpen && v.list && v.listBtnOn && v.player.y === 0 && v.player.h === 100,
  { lyricsOpen: v.lyricsOpen, list: v.listBox, player: v.player });
await mp.setViewportSize({ width: 420, height: 420 }); // 真窗口里 fitMiniPlayer 会把窗口加高到 420
await wait(150);
v = await view(mp);
await shot(mp, 'queue');
check('once the window is 420 tall: player stays at the top, queue opens below it (320px)',
  v.player.y === 0 && v.player.h === 100 && v.listBox.y === v.player.b && v.listBox.h === 320 && v.listBox.b === 420,
  { list: v.listBox, player: v.player });
check('queue lists the play order with the current song marked',
  v.count === '4 首' && JSON.stringify(v.rows.map(r => r.id)) === '[1,2,3,4]' && v.rows.filter(r => r.cur).map(r => r.id).join() === '2'
  && v.rows[0].up && !v.rows[0].down && v.rows[3].down && !v.rows[3].up, v.rows);
const rowBtn = (id, act) => mp.click(`.sw-mp-row[data-id="${id}"] [data-act="${act}"]`);
await rowBtn(1, 'down');
await wait(80);
await rowBtn(4, 'up');
await wait(80);
const moved = await L(`return logic.state.playOrder;`);
await rowBtn(3, 'remove');
await wait(80);
st = await L(`return { order: logic.state.playOrder, library: logic.state.queue.length };`);
check('↓ / ↑ move songs, × only takes them out of the queue',
  JSON.stringify(moved) === '[2,1,4,3]' && JSON.stringify(st.order) === '[2,1,4]' && st.library === 12, { moved, ...st });
await mp.click('.sw-mp-row[data-id="4"]');
await wait(120);
v = await view(mp);
check('clicking a row plays that song', JSON.stringify(await L(`return logic.__started;`)) === '[4]' && v.rows.find(r => r.cur).id === 4 && v.title === '第四首', v.rows);
// 从播放队列点「词」→ 自动收起队列直接切回 420×148 歌词态
await mp.click('[data-act="lyrics"]');
await mp.setViewportSize({ width: 420, height: 148 });
await wait(120);
v = await view(mp);
check('clicking 词 while queue is open closes queue and switches straight to 420×148 lyrics mode',
  v.lyricsOpen && !v.list && v.body.h === 148);
// 再切回普通态、测长队列居中
await mp.click('[data-act="lyrics"]');
await mp.setViewportSize({ width: 420, height: 100 });
await wait(100);
check('clicking 词 again folds back to normal mode', !(await view(mp)).lyricsOpen && !(await L(`return logic._mpLyricsOpen;`)));

// 长队列：窗口加高以后把正在放的那首滚到队列中间
await seed({ order: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], current: 7 });
await wait(100);
await mp.click('[data-act="list"]');
await mp.setViewportSize({ width: 420, height: 420 });
await wait(200);
const centred = await mp.evaluate(() => {
  const lr = document.querySelector('.sw-mp-list').getBoundingClientRect();
  const r = document.querySelector('.sw-mp-row.is-current').getBoundingClientRect();
  return { row: r.y + r.height / 2, list: lr.y + lr.height / 2, scrolled: document.querySelector('.sw-mp-list').scrollTop, bodyScroll: document.scrollingElement.scrollTop };
});
check('in a long queue the current song is scrolled to the middle (only the queue scrolls)',
  Math.abs(centred.row - centred.list) <= 24 && centred.scrolled > 0 && centred.bodyScroll === 0, centred);
await mp.click('[data-act="list"]');
await mp.setViewportSize({ width: 420, height: 100 });

// ---- 回到网页：关掉小窗 ----
// Closing its own page can finish before Playwright receives the click acknowledgement.
// Accept only that expected closure; the checks below still require the parent player to update.
await mp.click('[data-act="back"]').catch(error => {
  if (!mp.isClosed() || !error.message.includes('Target page, context or browser has been closed')) throw error;
});
const backGone = await closed(mp);
await wait(100);
st = { gone: backGone, open: await L(`return logic.state.miniPlayerOpen;`), cls: await btn.getAttribute('class') };
check('回到网页 closes the small window', st.gone && !st.open && st.cls.includes('is-dim'), st);

check('no page errors', errors.length === 0, errors);
check('no network requests left the machine', external.length === 0, external.slice(0, 5));

await browser.close();
process.exit(finish());
