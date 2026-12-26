// 用真实按钮操作导入弹窗，模拟公开歌单、存储配额耗尽和网络中断。
import { deflateRawSync } from 'node:zlib';
import { BASE, launchBrowser, logicDriver, seedRecommendationCache, createChecker } from './lib.mjs';

const { check, finish } = createChecker();
const browser = await launchBrowser();
const ctx = await browser.newContext({ viewport: { width: 360, height: 760 }, serviceWorkers: 'block' });
await seedRecommendationCache(ctx);
const key = 'listening-player-library-v1';
const old = { source: 'qq', songid: '700', title: 'Song 700', artist: 'A', cover: 'https://cover.example/700.jpg' };
const seed = {
  queue: [{ ...old, id: 41 }, { ...old, id: 42, songMid: '700', album: 'Record' }, { ...old, id: 44, source: 'netease' }],
  playOrder: [44,42,41], currentId: 42, currentTime: 21, liked: { 42: true }, likedOrder: [42],
  playlists: [{ id: 'liked', name: '喜欢的音乐', builtin: true }, { id: 'mix', name: '通勤', trackIds: [42,44,41] }],
};
await ctx.addInitScript(({ key, seed }) => {
  if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  const save = Storage.prototype.setItem;
  Storage.prototype.setItem = function(k, v) {
    if (window.__quota && k === key) throw new DOMException('full', 'QuotaExceededError');
    return save.call(this, k, v);
  };
}, { key, seed });

const page = await ctx.newPage(), L = logicDriver(page);
const errors = [], unexpected = [], confirmations = [];
const urlFor = id => 'https://y.qq.com/n/ryqq/playlist/' + id;
const qqSong = mid => ({ songmid: mid, songname: 'Song ' + mid, albumname: 'Album', albummid: 'abc', singer: [{ name: 'A' }] });
let accept = false, held;
page.setDefaultTimeout(5000);
page.on('pageerror', e => errors.push(String(e)));
page.on('dialog', d => { confirmations.push(d.message()); return accept ? d.accept() : d.dismiss(); });
await page.route('**/*', route => {
  const url = new URL(route.request().url());
  if (url.pathname === '/proxy') {
    const target = new URL(url.searchParams.get('url'));
    if (target.pathname === '/base/fcgi-bin/u') return route.fulfill({ status: 302, headers: { 'X-Proxy-Location': urlFor(1001) }, body: '' });
    if (target.hostname === 'c.y.qq.com') {
      const id = target.searchParams.get('disstid');
      if (id === '1003') {
        if (target.searchParams.get('song_begin') === '0') return route.fulfill({ json: { code: 0, cdlist: [{ songnum: 2, songlist: [qqSong('partial')] }] } });
        held = route;
        return;
      }
      if (id === '1004') return route.fulfill({ json: { code: 0, cdlist: [{ songnum: 2, songlist: [] }] } });
      const mids = id === '1001' ? ['700','B','B','C'] : ['C','D'];
      return route.fulfill({ json: { code: 0, cdlist: [{ disstid: id, songnum: mids.length, songlist: mids.map(qqSong) }] } });
    }
    if (target.hostname === 'u.y.qq.com') return route.fulfill({ json: { code: 0, req_0: { code: 0, data: { total_song_num: 3, songlist: [] } } } });
  } else if (url.origin === new URL(BASE).origin && !/^\/(stream|sc-client-id)/.test(url.pathname)) return route.continue();
  if (url.searchParams.get('type') === 'playlist' && url.searchParams.get('id') === '123') {
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: [{ name: 'N', artist: 'A', url: 'https://example.org/?id=700' }] });
  }
  if (['cover.example','y.gtimg.cn'].includes(url.hostname)) return route.fulfill({ status: 204 });
  unexpected.push(url.href);
  return route.abort();
});

const dialog = page.locator('.dc-modal[role="dialog"]');
const submit = dialog.locator('.sw-btn-primary');
const cancel = dialog.locator('.sw-btn-outline');
const undo = page.locator('.sw-import-undo button');
async function open(raw, name = '') {
  await page.locator('.sw-head-acts .sw-btn-outline').click();
  await dialog.locator('input').first().fill(raw);
  if (name) await dialog.locator('input').last().fill(name);
}
async function complete() {
  await submit.click();
  await dialog.waitFor({ state: 'hidden' });
}
const members = name => L(`
  const p = logic.state.playlists.find(p => p.name === arg || p.id === arg);
  return p ? logic.playlistContext(p.id).tracks.map(t => t.source + ':' + t.songid).join(',') : null;
`, name);
const saved = () => page.evaluate(key => localStorage.getItem(key), key);
const toast = () => L('return logic.state.toast;');
try {
  await page.goto(BASE);
  await page.waitForSelector('.dc-topbar');
  const migrated = await L(`
    const s = logic.state;
    return [s.queue.length, s.queue[0].album, s.likedOrder.join(), s.playlists[1].trackIds.join(), s.playOrder.join(), s.currentId, s.currentTime];
  `);
  check('old duplicates merge without losing the current position, likes, order, album or the other platform',
    migrated.join('|') === '2|Record|41|41,44|44,41|41|21', migrated);

  await L(`
    window.ListeningAPI = { ...window.ListeningAPI, searchAll: async ({ onPartial }) => {
      const tracks = [arg, { ...arg, qqId: arg.songid }, { ...arg, source: 'netease' }];
      onPartial({ tracks, pendingSources: ['qq'] });
      return tracks.map(t => ({ ...t }));
    } };
    logic.patch({ searchQuery: 'Song' }); logic.doSearch();
  `, old);
  await page.locator('.dc-result-row .is-liked').first().waitFor();
  const results = await L(`
    const ids = logic.state.searchResults.map(t => t.id);
    logic.openAddModal(ids[0]); logic.confirmAdd('mix','通勤');
    logic.toggleLike(ids[0]); logic.toggleLike(ids[0]);
    logic.patch({ searchQuery: 'Song again' }); logic.doSearch(); return ids;
  `);
  check('repeated search preserves the red heart, deduplicates additions and keeps sources separate',
    results.join() === '41,44' && await members('mix') === 'qq:700,netease:700' && await members('liked') === 'qq:700'
    && await page.locator('.dc-result-row .is-liked').count() === 1 && await L('return logic.state.queue.length === 2;'));

  await page.locator('.dc-topbar [aria-label="歌单"]').click();
  await open('分享歌单 https://c6.y.qq.com/base/fcgi-bin/u?__=Example 复制后打开 QQ 音乐');
  check('blank name defaults to merge and identifies the target', await dialog.locator('.sw-seg .is-on').innerText() === '合并去重'
    && (await dialog.locator('.sw-import-hint').innerText()).includes('喜欢的音乐'));
  await complete();
  check('QQ short link merges only new songs into likes in source order',
    await members('liked') === 'qq:700,qq:B,qq:C' && await L('return logic.state.queue.length === 4;') && !confirmations.length);
  await undo.click();
  check('undo restores the old likes, removes unreferenced imports and preserves the playback queue',
    await members('liked') === 'qq:700' && await L('return logic.state.queue.length === 2 && logic.state.playOrder.join() === "44,41" && logic.state.currentId === 41;'));

  await open(urlFor(1001), '通勤');
  await complete();
  check('an existing named playlist merges in place', await members('mix') === 'qq:700,netease:700,qq:B,qq:C');
  await open(urlFor(1002), '通勤');
  await dialog.locator('.sw-seg button').last().click();
  const before = await saved();
  await submit.click();
  await submit.waitFor();
  await page.waitForFunction(() => !document.querySelector('.dc-modal .sw-btn-primary').disabled);
  check('declining replace keeps the original list, storage and dialog', confirmations.length === 1
    && /通勤.*4.*2/.test(confirmations[0]) && await saved() === before && await dialog.isVisible(), confirmations);
  accept = true;
  await complete();
  check('confirmed replace changes only the target', await members('mix') === 'qq:C,qq:D' && await members('liked') === 'qq:700');
  await L('logic.toggleLike(44);');
  await undo.click();
  check('undo is scoped to the import and preserves later edits elsewhere',
    await members('mix') === 'qq:700,netease:700,qq:B,qq:C' && await members('liked') === 'netease:700,qq:700');

  await open(urlFor(1002), '另存');
  check('a new name creates a separate playlist without a replace option', !await dialog.locator('.sw-seg').count());
  await complete();
  await L('const d = logic.state.queue.find(t => t.songid === "D"); logic.patch({ playOrder: [...logic.state.playOrder, d.id] });');
  await undo.click();
  check('undoing a new playlist keeps a song that has since been queued',
    await members('另存') === null && await L('return logic.state.queue.find(t => t.id === logic.state.playOrder.at(-1))?.songid === "D";'));
  await open(urlFor(1002));
  await dialog.locator('.sw-seg button').last().click();
  await complete();
  check('replacing likes also requires explicit confirmation', confirmations.length === 3
    && confirmations[2].includes('喜欢的音乐') && await members('liked') === 'qq:C,qq:D');
  await L('logic.toggleLike(41); logic.undoImport();');
  check('editing the target invalidates undo', await members('liked') === 'qq:700,qq:C,qq:D' && !await undo.count());

  const safe = await saved();
  await page.evaluate(() => { window.__quota = true; });
  await L('logic.toggleLike(44);');
  check('a quota failure rolls back likes and reports failure', /保存失败/.test(await toast()) && await members('liked') === 'qq:700,qq:C,qq:D');
  await L('logic.openAddModal(logic.state.likedOrder.at(-1)); logic.confirmAdd("mix","通勤");');
  check('a quota failure preserves the add dialog and old playlist', /保存失败/.test(await toast())
    && await members('mix') === 'qq:700,netease:700,qq:B,qq:C' && await L('return logic.state.addModalId != null;'));
  await L('logic.closeAddModal();');
  await open(urlFor(1001), '重试');
  await submit.click();
  await page.waitForFunction(() => !document.querySelector('.dc-modal .sw-btn-primary').disabled);
  check('failed import retains input, can retry and leaves saved data intact',
    await dialog.locator('input').last().inputValue() === '重试' && await members('重试') === null && await saved() === safe && /保存失败/.test(await toast()));
  await page.evaluate(() => { window.__quota = false; });
  await complete();
  check('retry succeeds after storage recovers', await members('重试') === 'qq:700,qq:B,qq:C');

  const preserved = await saved();
  await open(urlFor(1003), '通勤');
  const pending = page.waitForRequest(r => r.url().includes('1003') && r.url().includes('song_begin%3D1'));
  await submit.click();
  await pending;
  check('multi-page imports show progress without modifying the library', (await dialog.locator('.sw-import-hint').innerText()).includes('1 / 2') && await saved() === preserved);
  await cancel.click();
  await held.fulfill({ json: { code: 0, cdlist: [{ songlist: [qqSong('late')] }] } }).catch(() => {});
  await open(urlFor(1004), '通勤');
  await submit.click();
  await page.waitForFunction(() => !document.querySelector('.dc-modal .sw-btn-primary').disabled);
  check('closing a pending request and incomplete pages cannot overwrite the library',
    await saved() === preserved && /完整歌单/.test(await toast()) && !await L('return logic.state.queue.some(t => ["late","partial"].includes(t.songid));'));
  await cancel.click();
  const legacy = tracks => 'LSNPL1:' + Buffer.from(JSON.stringify({ v: 1, tracks })).toString('base64');
  const compressed = 'LSNPL2:' + deflateRawSync(JSON.stringify({ v: 2, tracks: [['qq','B','Title','Artist','Album',null]] })).toString('base64');
  await open(legacy([{ ...old, id: 44, audioUrl: 'https://audio.example/ignore' }]), '兼容');
  await complete();
  await open(compressed, '兼容');
  await complete();
  await open('https://music.163.com/song?id=456 分享 https://music.163.com/#/playlist?id=123', '兼容');
  await complete();
  check('NetEase and both export formats share song IDs and ignore foreign internal fields',
    await members('兼容') === 'qq:700,qq:B,netease:700' && await L('return !logic.state.queue.some(t => t.audioUrl);'));
  await open(legacy([{ ...old, title: {} }]), '坏数据');
  await submit.click();
  check('malformed exports are rejected', await members('坏数据') === null && /解析失败/.test(await toast()));
  await cancel.click();
  await page.reload();
  await page.waitForSelector('.dc-topbar');
  check('merges, replacement and retries survive reload without duplicate library entries',
    await members('liked') === 'qq:700,qq:C,qq:D' && await members('重试') === 'qq:700,qq:B,qq:C'
    && await members('兼容') === 'qq:700,qq:B,netease:700' && await L('return logic.state.queue.length === 5 && !logic.undoableImport();'));
  check('no page errors, unexpected providers or audio downloads', !errors.length && !unexpected.length, { errors, unexpected });
} finally {
  await browser.close();
}
process.exit(finish());
