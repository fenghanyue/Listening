import { proxyBase, withTimeoutSignal } from './utils.js';

// 分享文本里经常还有用户 ID、歌曲链接等。只接受 QQ 音乐的歌单路径和官方短链。
const QQ_HOST = /^(?:(?:i|c\d*|m)\.)?y\.qq\.com$/i;
const PAGE_SIZE = 100;

function isPlaylistId(id) {
  return /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id));
}

function readLink(url) {
  if (!/^https?:$/.test(url.protocol) || !QQ_HOST.test(url.hostname) || url.port || url.username || url.password) return null;
  const path = url.pathname;
  const direct = path.match(/\/(?:playlist|playsquare|taoge)\/(\d+)(?:\.html?)?\/?$/i);
  if (direct && isPlaylistId(direct[1])) return { id: direct[1] };
  if (/\/(?:playlist|taoge|diss)(?:\/(?:index|detail))?(?:\.html?)?\/?$/i.test(path)) {
    for (const key of ['id', 'disstid', 'dissid', 'playlistId']) {
      const id = url.searchParams.get(key);
      if (isPlaylistId(id)) return { id };
    }
  }
  if (path === '/base/fcgi-bin/u' && url.searchParams.get('__')) {
    url.protocol = 'https:';
    url.hash = '';
    return { shortUrl: url.href };
  }
  return null;
}

export function parseQQPlaylistLink(text) {
  const links = String(text).replace(/&amp;/gi, '&').match(/(?:https?:\/\/|(?:^|\s)(?=[\w.]*y\.qq\.com\/))[^\s<>"'，。；！？【】（）]+/gi) || [];
  for (const link of links) {
    const value = link.trim().replace(/[),.;!?\]]+$/, '');
    try {
      const parsed = readLink(new URL(/^https?:/i.test(value) ? value : 'https://' + value));
      if (parsed) return parsed;
    } catch { /* 忽略分享文本里损坏的链接 */ }
  }
  return null;
}

function viaProxy(target, signal) {
  return fetch(proxyBase() + '/proxy?url=' + encodeURIComponent(target), { signal });
}

// 服务端通过 X-Proxy-Location 返回跳转目标。每一跳都重新校验域名和路径。
export async function resolveQQPlaylistLink(text, { signal, timeout = 8000 } = {}) {
  let link = parseQQPlaylistLink(text);
  if (!link) return null;
  for (let i = 0; i < 3 && link?.shortUrl; i++) {
    const target = link.shortUrl;
    const location = await withTimeoutSignal(signal, timeout, async s => {
      const response = await viaProxy(target, s);
      return response.headers.get('X-Proxy-Location');
    });
    if (!location) return null;
    try { link = readLink(new URL(location, target)); }
    catch { return null; }
  }
  return link?.id || null;
}

function label(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/&(amp|quot|apos|lt|gt|#39);/g, (_, entity) =>
    ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'" })[entity]);
}

function mapSong(song) {
  const mid = String(song?.songmid || song?.mid || '').trim();
  const title = label(song?.songname || song?.name || song?.title);
  if (!/^[\w-]+$/.test(mid) || !title) throw new Error('QQ_PLAYLIST_INCOMPLETE');
  const albumMid = song.albummid || song.album?.mid;
  const singers = Array.isArray(song.singer) ? song.singer : [song.singer];
  return {
    uid: 'qq-' + mid, source: 'qq', songid: mid, songMid: mid, qqId: mid, title,
    artist: singers.map(s => label(typeof s === 'string' ? s : s?.name)).filter(Boolean).join('/'),
    album: label(song.albumname || song.album?.name || song.album?.title),
    cover: albumMid && /^\w+$/.test(albumMid) ? 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + albumMid + '.jpg' : null,
    duration: Math.max(0, Number(song.interval) || 0), audioUrl: null, lrc: null, detailsLoaded: false,
  };
}

function pageURL(id, offset, useMusicU) {
  if (useMusicU) {
    const data = {
      comm: { ct: 24, cv: 0, format: 'json', uin: 0 },
      req_0: {
        module: 'music.srfDissInfo.aiDissInfo', method: 'uniform_get_Dissinfo',
        param: { disstid: Number(id), enc_host_uin: '', tag: 1, userinfo: 1, song_begin: offset, song_num: PAGE_SIZE, onlysonglist: 0, orderlist: 1, from: 1 },
      },
    };
    return 'https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=' + encodeURIComponent(JSON.stringify(data));
  }
  const params = new URLSearchParams({
    type: 1, json: 1, utf8: 1, onlysong: 0, disstid: id, format: 'json', inCharset: 'utf8',
    outCharset: 'utf-8', platform: 'yqq.json', needNewCode: 0, song_begin: offset, song_num: PAGE_SIZE,
  });
  return 'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?' + params;
}

async function readPlaylist(id, useMusicU, { signal, timeout, onProgress }) {
  const tracks = [];
  const pages = new Set();
  let total;
  do {
    const offset = tracks.length;
    const json = await withTimeoutSignal(signal, timeout, async s => {
      const response = await viaProxy(pageURL(id, offset, useMusicU), s);
      if (!response.ok) throw new Error('QQ_PLAYLIST_UNAVAILABLE');
      return response.json();
    });
    const data = useMusicU ? json?.req_0?.data : json?.cdlist?.[0];
    const returnedId = useMusicU ? data?.dirinfo?.id : data?.disstid;
    if (json?.code !== 0 || (useMusicU && json.req_0?.code !== 0) || !Array.isArray(data?.songlist)
        || (data.code != null && data.code !== 0)
        || (returnedId != null && String(returnedId) !== id)) throw new Error('QQ_PLAYLIST_UNAVAILABLE');
    const count = Number(data.total_song_num ?? data.songnum ?? data.dirinfo?.songnum ?? (data.hasmore ? NaN : data.songlist.length));
    if (total === undefined) total = count;
    if (count !== total || !Number.isSafeInteger(total) || total < 0
        || (data.song_begin != null && Number(data.song_begin) !== offset)
        || offset + data.songlist.length > total || (!data.songlist.length && offset < total)) throw new Error('QQ_PLAYLIST_INCOMPLETE');
    const page = data.songlist.map(mapSong);
    const signature = page.map(t => t.songid).join(',');
    if (pages.has(signature)) throw new Error('QQ_PLAYLIST_INCOMPLETE');
    pages.add(signature);
    tracks.push(...page);
    onProgress?.({ loaded: tracks.length, total });
  } while (tracks.length < total);
  return tracks;
}

// 翻页过程中出错时，备用接口从第一页重新读取，避免拼接来自两个版本的歌单。
export async function fetchQQPlaylist(playlistId, { signal, timeout = 8000, onProgress } = {}) {
  const id = String(playlistId || '').trim();
  if (!isPlaylistId(id)) return [];
  const options = { signal, timeout, onProgress };
  try {
    return await readPlaylist(id, false, options);
  } catch (error) {
    if (signal?.aborted) throw error;
    return readPlaylist(id, true, options);
  }
}
