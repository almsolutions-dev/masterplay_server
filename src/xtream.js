'use strict';
/*
 * Emulacao da API Xtream Codes (player_api.php, get.php e caminhos de stream) a partir de um
 * catalogo simples. E o que permite o PWA (e qualquer app Xtream) usar listas M3U, portais
 * Stalker e a biblioteca local de filmes/series do servidor.
 *
 * catalogo = {
 *   name,
 *   live:   { cats: [{ id, name }], items: [{ id, name, icon, cat, num, epg, ext, url }] },
 *   vod:    { cats, items: [{ id, name, icon, cat, ext, added, year, plot, url | file }] },
 *   series: { cats, shows: [{ id, name, cover, cat, year, plot, added, episodes: [{ id, season, ep, title, ext, added, url | file }] }] },
 * }
 * Um item com "file" e servido do disco (Range); com "url", o cliente e redirecionado; com
 * "resolve" (funcao async), o link e gerado na hora (Stalker).
 */
const fs = require('fs');
const path = require('path');
const { json, sendCors, sendFile, MIME } = require('./util');

const empty = () => ({ cats: [], items: [] });

function userInfo(user, pass, maxConn) {
  return {
    username: user || 'local', password: pass || 'local', message: '', auth: 1, status: 'Active', exp_date: null,
    is_trial: '0', active_cons: '0', created_at: String(Math.floor(Date.now() / 1000)), max_connections: String(maxConn || 10),
    allowed_output_formats: ['m3u8', 'ts', 'rtmp'],
  };
}

function serverInfo(req) {
  const host = String(req.headers.host || 'localhost');
  const [h, p] = host.split(':');
  return { url: h, port: p || '80', https_port: '', server_protocol: 'http', rtmp_port: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    timestamp_now: Math.floor(Date.now() / 1000), time_now: new Date().toISOString().replace('T', ' ').slice(0, 19) };
}

const cats = (list) => (list || []).map((c) => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 }));
const byCat = (list, catId) => (catId ? list.filter((i) => String(i.cat) === String(catId)) : list);

// extensao do endereco original (o PWA escolhe o player por ela; o servidor so redireciona)
const urlExt = (u) => { const m = /\.(m3u8|ts|mp4|mkv|flv|mpd)$/i.exec(String(u || '').split(/[?#|]/)[0]); return m ? m[1].toLowerCase() : ''; };
function liveRow(i, n) {
  return { num: +i.num || n + 1, container_extension: urlExt(i.url), name: i.name, stream_type: 'live', stream_id: i.id, stream_icon: i.icon || '', epg_channel_id: i.epg || null,
    added: String(i.added || 0), category_id: String(i.cat), custom_sid: '', tv_archive: 0, direct_source: '', tv_archive_duration: 0 };
}
function vodRow(i, n) {
  return { num: n + 1, name: i.name, stream_type: 'movie', stream_id: i.id, stream_icon: i.icon || '', rating: i.rating || '', rating_5based: 0,
    added: String(i.added || 0), category_id: String(i.cat), container_extension: i.ext || 'mp4', custom_sid: '', direct_source: '', year: i.year || '' };
}
function seriesRow(s, n) {
  return { num: n + 1, name: s.name, series_id: s.id, cover: s.cover || '', plot: s.plot || '', cast: '', director: '', genre: '', releaseDate: s.year || '',
    last_modified: String(s.added || 0), rating: '', rating_5based: 0, backdrop_path: [], youtube_trailer: '', episode_run_time: '', category_id: String(s.cat), year: s.year || '' };
}

/** responde player_api.php */
function playerApi(req, res, urlObj, cat, opts = {}) {
  sendCors(res);
  const sp = urlObj.searchParams;
  const action = sp.get('action') || '';
  const live = cat.live || empty(), vod = cat.vod || empty(), series = cat.series || { cats: [], shows: [] };
  switch (action) {
    case '': return json(res, 200, { user_info: userInfo(sp.get('username'), sp.get('password'), opts.maxConnections), server_info: serverInfo(req) });
    case 'get_live_categories': return json(res, 200, cats(live.cats));
    case 'get_vod_categories': return json(res, 200, cats(vod.cats));
    case 'get_series_categories': return json(res, 200, cats(series.cats));
    case 'get_live_streams': return json(res, 200, byCat(live.items, sp.get('category_id')).map(liveRow));
    case 'get_vod_streams': return json(res, 200, byCat(vod.items, sp.get('category_id')).map(vodRow));
    case 'get_series': return json(res, 200, byCat(series.shows, sp.get('category_id')).map(seriesRow));
    case 'get_vod_info': {
      const v = vod.items.find((i) => String(i.id) === String(sp.get('vod_id')));
      if (!v) return json(res, 200, { info: [], movie_data: [] });
      return json(res, 200, {
        info: { name: v.name, o_name: v.name, movie_image: v.icon || '', cover_big: v.icon || '', plot: v.plot || '', releasedate: v.year || '',
          duration_secs: v.duration || 0, duration: '', genre: '', cast: '', director: '', rating: '', youtube_trailer: '', backdrop_path: [] },
        movie_data: { stream_id: v.id, name: v.name, added: String(v.added || 0), category_id: String(v.cat), container_extension: v.ext || 'mp4', custom_sid: '', direct_source: '' },
      });
    }
    case 'get_series_info': {
      const s = series.shows.find((i) => String(i.id) === String(sp.get('series_id')));
      if (!s) return json(res, 200, { seasons: [], info: {}, episodes: {} });
      const episodes = {};
      for (const e of s.episodes || []) {
        (episodes[e.season] = episodes[e.season] || []).push({
          id: String(e.id), episode_num: e.ep, title: e.title || s.name + ' S' + String(e.season).padStart(2, '0') + 'E' + String(e.ep).padStart(2, '0'),
          container_extension: e.ext || 'mp4', info: { duration_secs: e.duration || 0, plot: '', movie_image: e.icon || '' }, custom_sid: '', added: String(e.added || 0), season: e.season, direct_source: '',
        });
      }
      for (const k of Object.keys(episodes)) episodes[k].sort((a, b) => a.episode_num - b.episode_num);
      const seasons = Object.keys(episodes).map((n) => ({ season_number: +n, name: 'Temporada ' + n, episode_count: episodes[n].length, cover: s.cover || '', air_date: '', overview: '', id: +n }));
      return json(res, 200, { seasons, info: Object.assign(seriesRow(s, 0), { name: s.name }), episodes });
    }
    case 'get_short_epg': case 'get_simple_data_table':
      return json(res, 200, { epg_listings: opts.shortEpg ? opts.shortEpg(sp.get('stream_id')) : [] });
    default: return json(res, 200, []);
  }
}

/** get.php: a lista inteira em M3U (para apps que so leem M3U) */
function getPhp(req, res, urlObj, cat, base) {
  const sp = urlObj.searchParams;
  const u = encodeURIComponent(sp.get('username') || 'local'), p = encodeURIComponent(sp.get('password') || 'local');
  const out = ['#EXTM3U'];
  const q = (s) => String(s || '').replace(/"/g, "'");
  const catName = (list, id) => ((list || []).find((c) => String(c.id) === String(id)) || {}).name || '';
  for (const i of (cat.live || empty()).items) {
    out.push(`#EXTINF:-1 tvg-id="${q(i.epg)}" tvg-name="${q(i.name)}" tvg-logo="${q(i.icon)}" group-title="${q(catName(cat.live.cats, i.cat))}",${i.name}`, `${base}/live/${u}/${p}/${i.id}.${i.ext || 'ts'}`);
  }
  for (const i of (cat.vod || empty()).items) {
    out.push(`#EXTINF:-1 tvg-name="${q(i.name)}" tvg-logo="${q(i.icon)}" group-title="${q(catName(cat.vod.cats, i.cat))}",${i.name}`, `${base}/movie/${u}/${p}/${i.id}.${i.ext || 'mp4'}`);
  }
  for (const s of (cat.series || { shows: [] }).shows) {
    for (const e of s.episodes || []) {
      const t = `${s.name} S${String(e.season).padStart(2, '0')}E${String(e.ep).padStart(2, '0')}`;
      out.push(`#EXTINF:-1 tvg-name="${q(t)}" tvg-logo="${q(s.cover)}" group-title="${q(catName(cat.series.cats, s.cat))}",${t}`, `${base}/series/${u}/${p}/${e.id}.${e.ext || 'mp4'}`);
    }
  }
  sendCors(res);
  res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Content-Disposition': 'inline; filename="masterplay.m3u"', 'Cache-Control': 'no-store' });
  res.end(out.join('\n') + '\n');
}

/** /live|movie|series/<u>/<p>/<id>.<ext> -> arquivo do disco, redirecionamento ou link gerado */
async function stream(req, res, rest, cat, onFile) {
  const m = /^\/(live|movie|series)\/[^/]+\/[^/]+\/([^/.]+)(?:\.[A-Za-z0-9]+)?$/.exec(rest) || /^\/[^/]+\/[^/]+\/([^/.]+)(?:\.[A-Za-z0-9]+)?$/.exec(rest);
  if (!m) return false;
  const kind = m.length === 3 ? m[1] : 'live';
  const id = m.length === 3 ? m[2] : m[1];
  let item = null;
  if (kind === 'live') item = (cat.live || empty()).items.find((i) => String(i.id) === id);
  else if (kind === 'movie') item = (cat.vod || empty()).items.find((i) => String(i.id) === id);
  else for (const s of (cat.series || { shows: [] }).shows) { item = (s.episodes || []).find((e) => String(e.id) === id); if (item) break; }
  sendCors(res);
  if (!item) { res.writeHead(404); res.end('não encontrado'); return true; }
  if (item.file) {
    let st;
    try { st = fs.statSync(item.file); } catch (_) { res.writeHead(404); res.end('arquivo não encontrado'); return true; }
    if (onFile && await onFile(item, st, kind)) return true;
    sendFile(req, res, fs, item.file, st, MIME[path.extname(item.file).toLowerCase()] || 'application/octet-stream');
    return true;
  }
  let url = item.url;
  if (item.resolve) { try { url = await item.resolve(); } catch (e) { res.writeHead(502); res.end('falha ao gerar o link: ' + e.message); return true; } }
  if (!url) { res.writeHead(404); res.end(); return true; }
  res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
  res.end();
  return true;
}

module.exports = { playerApi, getPhp, stream, userInfo };
