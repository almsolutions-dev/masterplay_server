'use strict';
/*
 * Listas M3U/M3U8 -> catalogo (canais, filmes, series), com as mesmas regras do app Android
 * (android/.../net/M3u.kt): nome depois da primeira virgula fora de aspas, group-title,
 * #EXTVLCOPT/#KODIPROP, "url|User-Agent=..." e SxxEyy para series.
 */
const { fnv32 } = require('../util');

const ATTR = /([A-Za-z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\s,"']+))/g;
const SXE = /[Ss](\d{1,2})\s*[ _.-]?\s*[EeXx](\d{1,3})/;
const VOD_EXT = new Set(['mp4', 'mkv', 'avi', 'mov', 'm4v', 'wmv', 'flv', 'webm', 'mpg', 'mpeg']);

function attrs(s) {
  const m = {};
  for (const r of s.matchAll(ATTR)) { const k = r[1].toLowerCase(); if (!(k in m)) m[k] = r[2] ?? r[3] ?? r[4] ?? ''; }
  return m;
}
function kodiHeaders(s) {
  const out = {};
  for (const kv of s.split('&')) {
    const i = kv.indexOf('='); if (i <= 0) continue;
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    if (!k || !v) continue;
    const name = { 'user-agent': 'User-Agent', referer: 'Referer', referrer: 'Referer', origin: 'Origin', cookie: 'Cookie' }[k.toLowerCase()] || k;
    try { out[name] = decodeURIComponent(v); } catch (_) { out[name] = v; }
  }
  return out;
}
function classify(url) {
  const p = url.split('?')[0].toLowerCase();
  if (p.includes('/movie/')) return 'vod';
  if (p.includes('/series/')) return 'series';
  const ext = p.includes('.') ? p.slice(p.lastIndexOf('.') + 1) : '';
  return VOD_EXT.has(ext) ? 'vod' : 'live';
}
/** chave estavel do stream: sem a query (tokens mudam), a nao ser que o caminho seja generico */
function urlKey(url) {
  const noHash = url.split('#')[0];
  const p = noHash.split('?')[0];
  const last = p.slice(p.lastIndexOf('/') + 1);
  const generic = !last.includes('.') || /\.(php|aspx?)$/i.test(last);
  return generic ? noHash : p;
}

/** texto da lista -> { tvgUrl, entries, skipped } */
function parse(text) {
  const entries = [];
  let tvgUrl = '', skipped = 0, inf = null, grp = '', opts = {};
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTM3U/i.test(line)) { const a = attrs(line); tvgUrl = tvgUrl || a['url-tvg'] || a['x-tvg-url'] || a['tvg-url'] || ''; continue; }
    if (/^#EXTINF/i.test(line)) { if (inf) skipped++; inf = line; grp = ''; opts = {}; continue; }
    if (/^#EXTGRP:/i.test(line)) { grp = line.slice(line.indexOf(':') + 1).trim(); continue; }
    if (/^#EXTVLCOPT:/i.test(line)) {
      const kv = line.slice(line.indexOf(':') + 1), i = kv.indexOf('=');
      const k = (i < 0 ? kv : kv.slice(0, i)).trim().toLowerCase(), v = i < 0 ? '' : kv.slice(i + 1).trim();
      if (k === 'http-user-agent') opts['User-Agent'] = v;
      else if (k === 'http-referrer' || k === 'http-referer') opts.Referer = v;
      else if (k === 'http-origin') opts.Origin = v;
      continue;
    }
    if (/^#KODIPROP:/i.test(line)) {
      const kv = line.slice(line.indexOf(':') + 1);
      if (/^inputstream\.adaptive\.stream_headers=/i.test(kv)) Object.assign(opts, kodiHeaders(kv.slice(kv.indexOf('=') + 1)));
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!inf) { skipped++; continue; }
    const e = entry(inf, line, grp, opts);
    if (e) entries.push(e); else skipped++;
    inf = null; grp = ''; opts = {};
  }
  if (inf) skipped++;
  return { tvgUrl, entries, skipped };
}

function entry(inf, urlLine, extGrp, opts) {
  const bar = urlLine.indexOf('|');
  const url = (bar < 0 ? urlLine : urlLine.slice(0, bar)).trim();
  const headers = Object.assign({}, opts, bar < 0 ? {} : kodiHeaders(urlLine.slice(bar + 1)));
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) return null;
  let q = false, comma = -1;
  for (let i = 0; i < inf.length; i++) { const c = inf[i]; if (c === '"') q = !q; else if (c === ',' && !q) { comma = i; break; } }
  let name = (comma >= 0 ? inf.slice(comma + 1) : '').trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).trim();
  const a = attrs(comma >= 0 ? inf.slice(0, comma) : inf);
  const display = name || a['tvg-name'] || '';
  if (!display) return null;
  let kind = classify(url);
  const sxe = SXE.exec(display);
  if (kind === 'vod' && sxe) kind = 'series';
  const seriesName = kind === 'series' ? ((sxe ? display.slice(0, sxe.index) : display).trim().replace(/[-|:.\s]+$/, '') || display) : '';
  return {
    name: display, url, logo: a['tvg-logo'] || a.logo || '', group: (a['group-title'] || extGrp || '').trim(),
    tvgId: (a['tvg-id'] || '').trim(), chno: a['tvg-chno'] || a['channel-number'] || '', kind, headers,
    seriesName, season: sxe ? +sxe[1] : kind === 'series' ? 1 : 0, episode: sxe ? +sxe[2] : 0,
  };
}

/** entradas -> catalogo do emulador Xtream (ids numericos estaveis) */
function toCatalog(name, entries) {
  const cat = { name, live: { cats: [], items: [] }, vod: { cats: [], items: [] }, series: { cats: [], shows: [] } };
  const catIds = { live: new Map(), vod: new Map(), series: new Map() };
  const catOf = (kind, group) => {
    const g = group || 'Sem categoria';
    const m = catIds[kind];
    if (!m.has(g)) { const id = fnv32(kind + '|' + g); m.set(g, id); cat[kind].cats.push({ id, name: g }); }
    return m.get(g);
  };
  const shows = new Map();
  const ext = (u, d) => { const p = u.split('?')[0]; const e = p.includes('.') ? p.slice(p.lastIndexOf('.') + 1).toLowerCase() : ''; return /^[a-z0-9]{2,4}$/.test(e) ? e : d; };
  for (const e of entries) {
    const id = fnv32(urlKey(e.url));
    if (e.kind === 'live') {
      cat.live.items.push({ id, name: e.name, icon: e.logo, cat: catOf('live', e.group), num: e.chno || cat.live.items.length + 1, epg: e.tvgId, ext: ext(e.url, 'ts'), url: e.url, headers: e.headers });
    } else if (e.kind === 'vod') {
      const y = /\b(19|20)\d{2}\b/.exec(e.name);
      cat.vod.items.push({ id, name: e.name, icon: e.logo, cat: catOf('vod', e.group), ext: ext(e.url, 'mp4'), year: y ? y[0] : '', url: e.url, headers: e.headers });
    } else {
      const c = catOf('series', e.group);
      const key = c + '|' + e.seriesName.toLowerCase();
      let s = shows.get(key);
      if (!s) { s = { id: fnv32('s|' + key), name: e.seriesName, cover: e.logo, cat: c, episodes: [] }; shows.set(key, s); cat.series.shows.push(s); }
      s.episodes.push({ id, season: e.season, ep: e.episode, title: e.name, ext: ext(e.url, 'mp4'), url: e.url, headers: e.headers });
    }
  }
  return cat;
}

module.exports = { parse, toCatalog, attrs, classify, urlKey };
