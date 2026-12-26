// 只请求模拟的歌单元数据。短链、分页、备用接口、超时和取消都不需要 QQ 账号。
import assert from 'node:assert/strict';
import { fetchQQPlaylist, parseQQPlaylistLink, resolveQQPlaylistLink } from '../src/api/qq-playlist.js';
import { createChecker } from './lib.mjs';

const { check, finish } = createChecker();
const id = '7711234567';
const direct = 'https://y.qq.com/n/ryqq/playlist/' + id;
const short = 'https://c6.y.qq.com/base/fcgi-bin/u?__=Abc_D-1';
check('recognizes desktop, mobile, legacy and pasted share messages', [
  direct, '分享歌单【示例】' + direct + '?uin=12345，来自 QQ 音乐',
  'y.qq.com/n/yqq/playlist/' + id + '.html', 'https://y.qq.com/n/ryqq_v2/playlist/' + id + '/',
  'https://y.qq.com/n/yqq/playsquare/' + id + '.html',
  'https://i.y.qq.com/n2/m/share/details/taoge.html?hostuin=33&amp;id=' + id,
  'https://y.qq.com/m/client/taoge/detail.html?disstid=' + id, 'https://y.qq.com/w/taoge/index.html?id=' + id,
].every(link => parseQQPlaylistLink(link)?.id === id));
check('rejects a song, album, unsupported hosts and invalid IDs', [
  id, 'https://y.qq.com/n/ryqq/songDetail/12?id=' + id, 'https://y.qq.com/album/2345',
  'https://noty.qq.com/playlist/123', 'https://y.qq.com.example.org/playlist/123',
  'https://y.qq.com@other.example/playlist/123', 'https://y.qq.com/playlist/0',
  'https://y.qq.com/playlist/9007199254740992',
].every(link => !parseQQPlaylistLink(link)));

const originalFetch = globalThis.fetch;
const base = globalThis.LISTENING_PROXY_BASE;
const calls = [];
const mock = handler => {
  calls.length = 0;
  globalThis.fetch = async (url, { signal }) => {
    const proxy = new URL(url);
    assert.equal(proxy.origin + proxy.pathname, 'https://proxy.example/proxy');
    const target = new URL(proxy.searchParams.get('url'));
    calls.push(target);
    return handler(target, signal);
  };
};
const redirect = target => new Response('', { status: 302, headers: { 'X-Proxy-Location': target } });
const song = n => ({ songmid: 'mid' + n, songname: 'Track &amp; ' + n, singer: [{ name: 'A' }, { name: 'B' }], albumname: 'Album', albummid: 'album1', interval: 222 });
const legacy = (begin, total, songs) => Response.json({
  code: 0, cdlist: [{ disstid: id, song_begin: begin, total_song_num: total, songlist: songs }],
});
const modern = (total, songs) => Response.json({
  code: 0, req_0: { code: 0, data: { dirinfo: { id: Number(id) }, total_song_num: total, songlist: songs } },
});
try {
  globalThis.LISTENING_PROXY_BASE = 'https://proxy.example';
  mock(() => redirect(calls.length === 1 ? '/base/fcgi-bin/u?__=second' : direct));
  const found = await resolveQQPlaylistLink('打开 QQ 音乐 ' + short + '。');
  check('resolves official short links via the configured mobile proxy', found === id && calls.length === 2 && calls[0].href === short);
  mock(() => redirect('https://example.org/playlist/' + id));
  check('never follows a redirect outside the supported playlist hosts', !await resolveQQPlaylistLink(short) && calls.length === 1);
  mock(() => redirect(short));
  check('stops a short link loop', !await resolveQQPlaylistLink(short) && calls.length === 3);
  mock(() => { throw new Error('unexpected request'); });
  check('direct links and invalid IDs need no redirect or fetch',
    await resolveQQPlaylistLink(direct) === id && !(await fetchQQPlaylist('12#34')).length && calls.length === 0);

  mock(url => {
    assert.equal(url.hostname, 'c.y.qq.com');
    assert.equal(url.searchParams.get('disstid'), id);
    const offset = Number(url.searchParams.get('song_begin'));
    return legacy(offset, 203, Array.from({ length: Math.min(100, 203 - offset) }, (_, i) => song(offset + i)));
  });
  const progress = [];
  const all = await fetchQQPlaylist(id, { onProgress: ({ loaded, total }) => progress.push(loaded + '/' + total) });
  check('reports progress as each complete page arrives', progress.join() === '100/203,200/203,203/203');
  check('loads every page in source order, including the short last page',
    calls.map(url => url.searchParams.get('song_begin')).join(',') === '0,100,200'
    && all.length === 203 && all.every((t, i) => t.songid === 'mid' + i && t.qqId === t.songid && t.source === 'qq'));
  check('maps artists, covers, duration and titles without fetching or accepting audio',
    all[0].artist === 'A/B' && all[0].cover.startsWith('https://y.gtimg.cn/') && all[0].duration === 222
    && all[0].title === 'Track & 0' && all.every(t => !t.audioUrl && !t.detailsLoaded));

  mock(url => {
    if (url.hostname === 'c.y.qq.com') return legacy(0, 2, [song(0)]); // 第二页异常
    assert.equal(url.hostname, 'u.y.qq.com');
    const param = JSON.parse(url.searchParams.get('data')).req_0.param;
    assert.equal(param.disstid, Number(id));
    const n = param.song_begin;
    return modern(2, [{ mid: 'fallback' + n, name: 'Title', singer: [{ name: 'Artist' }], album: { name: 'Alternative' } }]);
  });
  const fallback = await fetchQQPlaylist(id);
  check('restarts at page one on fallback instead of mixing two versions',
    calls.length === 4 && fallback.map(t => t.songid).join(',') === 'fallback0,fallback1' && fallback[0].album === 'Alternative');

  for (const [description, respond, error] of [
    ['repeated pages', url => url.hostname === 'c.y.qq.com' ? legacy(calls.length - 1, 3, [song(0)]) : modern(3, [song(0)]), /INCOMPLETE/],
    ['incomplete songs', url => url.hostname === 'c.y.qq.com' ? legacy(0, 1, [{}]) : modern(1, [{}]), /INCOMPLETE/],
    ['short page followed by an empty one', url => url.hostname === 'c.y.qq.com' ? legacy(0, 2, []) : modern(2, []), /INCOMPLETE/],
    ['unavailable playlists', () => Response.json({ code: 1 }), /UNAVAILABLE/],
    ['another playlist returned by the provider', () => Response.json({ code: 0, req_0: { code: 0, data: { dirinfo: { id: 1 }, songlist: [] } } }), /UNAVAILABLE/],
  ]) {
    mock(respond);
    await assert.rejects(fetchQQPlaylist(id), error);
    check('no partial import for ' + description, calls.length <= 4);
  }
  mock(() => new Promise(() => {}));
  const controller = new AbortController();
  const pending = fetchQQPlaylist(id, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  check('cancel stops immediately without retrying on another provider', calls.length === 1);
  await assert.rejects(fetchQQPlaylist(id, { timeout: 15 }), { name: 'TimeoutError' });
  check('both providers are bounded by a timeout', calls.length === 3);
} finally {
  globalThis.fetch = originalFetch;
  if (base === undefined) delete globalThis.LISTENING_PROXY_BASE;
  else globalThis.LISTENING_PROXY_BASE = base;
}
process.exit(finish());
