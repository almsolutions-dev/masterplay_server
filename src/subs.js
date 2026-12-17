'use strict';
// Legendas externas: busca em servicos gratuitos (Wyzie, OpenSubtitles, SubDL), baixa, descompacta,
// corrige a acentuacao (legendas brasileiras antigas vem em Windows-1252), converte para WebVTT e
// guarda em data/subs/ (o mesmo arquivo serve todos os aparelhos e perfis sem gastar cota de novo).
// Chaves em data/config.json (ou env): wyzieApiKey, opensubtitlesApiKey (+ opensubtitlesUsername /
// opensubtitlesPassword opcionais, sobem a cota diaria), subdlApiKey. Servico sem chave fica de fora.
//
// GET /api/subs/search?kind=movie|tv&q=&year=&tmdb=&season=&episode=
//   -> { configured: [...], results: [{ key, provider, lang, release, downloads, hi, ai }], errors: {...} }
// GET /api/subs/file?key=&offset=<segundos>  -> text/vtt (offset > 0 = legenda aparece mais tarde)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

module.exports = function createSubs({ dataDir, resolveIds, sendCors }) {
  const SUBS_DIR = path.join(dataDir, 'subs');
  const UA = 'MasterPlay v1.0';
  const WYZIE = process.env.WYZIE_BASE || 'https://sub.wyzie.io';
  const OS = process.env.OPENSUBTITLES_BASE || 'https://api.opensubtitles.com/api/v1';
  const SUBDL = process.env.SUBDL_BASE || 'https://api.subdl.com/api/v1';
  const SUBDL_DL = process.env.SUBDL_DL_BASE || 'https://dl.subdl.com';
  const MAX_FILE = 5 * 1024 * 1024;

  function cfg() {
    let c = {};
    try { c = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) || {}; } catch (_) {}
    const s = (v) => String(v || '').trim();
    return {
      wz: s(process.env.WYZIE_API_KEY || c.wyzieApiKey),
      os: s(process.env.OPENSUBTITLES_API_KEY || c.opensubtitlesApiKey),
      osUser: s(c.opensubtitlesUsername), osPass: s(c.opensubtitlesPassword),
      sd: s(process.env.SUBDL_API_KEY || c.subdlApiKey),
    };
  }
  const PROVIDERS = { wz: 'Wyzie', os: 'OpenSubtitles', sd: 'SubDL' };

  // ---------- utilidades ----------
  const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');
  const unb64u = (s) => Buffer.from(String(s || ''), 'base64url').toString('utf8');
  function normLang(...vals) {
    const v = vals.filter(Boolean).map((x) => String(x).toLowerCase()).join(' ');
    if (/pt[-_]?br|\bpb\b|\bpob\b|br[-_]pt|braz/.test(v)) return 'pt-BR';
    if (/\bpt\b|\bpor\b|pt[-_]pt|portug/.test(v)) return 'pt';
    if (/\ben\b|\beng\b|english/.test(v)) return 'en';
    return (vals.find(Boolean) || '?').toString().slice(0, 8);
  }
  async function get(url, opts = {}) {
    const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(15000), redirect: 'follow' }, opts));
    return r;
  }
  async function readCapped(r) {
    const len = +(r.headers.get('content-length') || 0);
    if (len > MAX_FILE) throw new Error('arquivo de legenda grande demais');
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > MAX_FILE) throw new Error('arquivo de legenda grande demais');
    return b;
  }

  // ---------- servicos ----------
  async function searchWyzie(key, ids, ep) {
    const u = new URL(WYZIE + '/search');
    u.searchParams.set('id', ids.tmdbId ? String(ids.tmdbId) : ids.imdbId);
    if (ep) { u.searchParams.set('season', ep.season); u.searchParams.set('episode', ep.episode); }
    u.searchParams.set('language', 'pt-BR,pt,en');
    u.searchParams.set('format', 'srt');
    u.searchParams.set('key', key);
    const r = await get(u.toString(), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (r.status === 404) return [];
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error((j && j.message) || 'HTTP ' + r.status);
    const list = Array.isArray(j) ? j : (j && (j.subtitles || j.results || j.data)) || [];
    return list.filter((s) => s && s.url).map((s) => ({
      key: 'wz.' + b64u(s.url), provider: PROVIDERS.wz, lang: normLang(s.language, s.display),
      release: s.release || s.fileName || s.media || '', downloads: +s.downloadCount || 0,
      hi: !!s.isHearingImpaired, ai: !!(s.ai || s.machine),
    }));
  }
  async function searchOS(key, ids, ep) {
    const p = {};
    if (ep) {
      if (ids.tmdbId) p.parent_tmdb_id = ids.tmdbId; else p.parent_imdb_id = String(ids.imdbId).replace(/^tt/, '');
      p.season_number = ep.season; p.episode_number = ep.episode; p.type = 'episode';
    } else {
      if (ids.tmdbId) p.tmdb_id = ids.tmdbId; else p.imdb_id = String(ids.imdbId).replace(/^tt/, '');
      p.type = 'movie';
    }
    p.languages = 'en,pt-br,pt-pt';
    // a API pede parametros em ordem alfabetica (senao redireciona)
    const qs = Object.keys(p).sort().map((k) => k + '=' + encodeURIComponent(String(p[k]).toLowerCase())).join('&');
    const r = await get(OS + '/subtitles?' + qs, { headers: { 'Api-Key': key, 'User-Agent': UA, Accept: 'application/json' } });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error((j && (j.message || j.errors && j.errors[0])) || 'HTTP ' + r.status);
    return ((j && j.data) || []).map((d) => {
      const a = d.attributes || {}; const f = (a.files || [])[0];
      if (!f || !f.file_id) return null;
      return { key: 'os.' + b64u(String(f.file_id)), provider: PROVIDERS.os, lang: normLang(a.language),
        release: a.release || f.file_name || '', downloads: +a.download_count || 0, hi: !!a.hearing_impaired,
        ai: !!(a.ai_translated || a.machine_translated) };
    }).filter(Boolean);
  }
  async function searchSubdl(key, ids, ep) {
    const u = new URL(SUBDL + '/subtitles');
    u.searchParams.set('api_key', key);
    if (ids.tmdbId) u.searchParams.set('tmdb_id', ids.tmdbId); else u.searchParams.set('imdb_id', ids.imdbId);
    u.searchParams.set('type', ep ? 'tv' : 'movie');
    if (ep) { u.searchParams.set('season_number', ep.season); u.searchParams.set('episode_number', ep.episode); }
    u.searchParams.set('languages', 'BR_PT,PT,EN');
    u.searchParams.set('subs_per_page', '30');
    const r = await get(u.toString(), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    const j = await r.json().catch(() => null);
    if (!r.ok || (j && j.status === false && !/not found|no subtitles/i.test(j.error || ''))) throw new Error((j && j.error) || 'HTTP ' + r.status);
    const tag = ep ? '#S' + ep.season + 'E' + ep.episode : '';
    return ((j && j.subtitles) || []).filter((s) => s && /^\/subtitle\/[\w.\-]+$/.test(s.url || '')).map((s) => ({
      key: 'sd.' + b64u(s.url + tag), provider: PROVIDERS.sd, lang: normLang(s.language, s.lang),
      release: s.release_name || s.name || '', downloads: +s.downloads || 0, hi: !!s.hi, ai: false,
    }));
  }

  let osToken = null; // { token, base, until }
  async function osAuth(c) {
    if (!c.osUser || !c.osPass) return null;
    if (osToken && osToken.until > Date.now()) return osToken;
    const r = await get(OS + '/login', { method: 'POST', headers: { 'Api-Key': c.os, 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: c.osUser, password: c.osPass }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.token) return null; // login errado: segue anonimo (cota menor)
    osToken = { token: j.token, base: j.base_url ? 'https://' + String(j.base_url).replace(/^https?:\/\//, '').replace(/\/+$/, '') + '/api/v1' : OS, until: Date.now() + 12 * 3600e3 };
    return osToken;
  }
  async function downloadRaw(prov, handle) {
    const c = cfg();
    if (prov === 'os') {
      if (!c.os) throw new Error('OpenSubtitles sem chave');
      if (!/^\d+$/.test(handle)) throw new Error('legenda inválida');
      const auth = await osAuth(c).catch(() => null);
      const h = { 'Api-Key': c.os, 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' };
      if (auth) h.Authorization = 'Bearer ' + auth.token;
      const r = await get((auth ? auth.base : OS) + '/download', { method: 'POST', headers: h, body: JSON.stringify({ file_id: +handle }) });
      const j = await r.json().catch(() => null);
      if (r.status === 406 || r.status === 429) throw Object.assign(new Error('cota diária de downloads do OpenSubtitles esgotada'), { code: 429 });
      if (!r.ok || !j || !j.link) throw new Error((j && j.message) || 'HTTP ' + r.status);
      const f = await get(j.link, { headers: { 'User-Agent': UA } });
      if (!f.ok) throw new Error('HTTP ' + f.status);
      return { buf: await readCapped(f) };
    }
    if (prov === 'wz') {
      if (!c.wz) throw new Error('Wyzie sem chave');
      let u;
      try { u = new URL(handle); } catch (_) { throw new Error('legenda inválida'); }
      if (u.origin !== new URL(WYZIE).origin) throw new Error('legenda inválida');
      if (!u.searchParams.has('key')) u.searchParams.set('key', c.wz);
      const f = await get(u.toString(), { headers: { 'User-Agent': UA } });
      if (f.status === 429) throw Object.assign(new Error('limite diário do Wyzie atingido'), { code: 429 });
      if (!f.ok) throw new Error('HTTP ' + f.status);
      return { buf: await readCapped(f) };
    }
    if (prov === 'sd') {
      const [p, tag] = handle.split('#');
      if (!/^\/subtitle\/[\w.\-]+$/.test(p)) throw new Error('legenda inválida');
      const f = await get(SUBDL_DL + p, { headers: { 'User-Agent': UA } });
      if (!f.ok) throw new Error('HTTP ' + f.status);
      return { buf: await readCapped(f), hint: tag || '' };
    }
    throw new Error('serviço desconhecido');
  }

  // ---------- arquivo: zip/gzip -> texto -> WebVTT ----------
  function unzip(buf, hint) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('zip inválido');
    const n = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
    const files = [];
    for (let k = 0; k < n && p + 46 <= buf.length; k++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) break;
      const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
      const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
      const name = buf.toString('utf8', p + 46, p + 46 + nl);
      files.push({ name, method, csize, lo });
      p += 46 + nl + xl + cl;
    }
    const subs = files.filter((f) => /\.(srt|vtt|ass|ssa)$/i.test(f.name) && !/^__MACOSX\//.test(f.name));
    if (!subs.length) throw new Error('o pacote não tem legenda');
    let pick = null;
    const m = /^#?S(\d+)E(\d+)$/i.exec(hint || '');
    if (m) {
      const re = new RegExp('s0*' + +m[1] + '\\s*[ex]0*' + +m[2] + '(?!\\d)|\\b0*' + +m[1] + 'x0*' + +m[2] + '(?!\\d)', 'i');
      pick = subs.find((f) => re.test(f.name));
    }
    pick = pick || subs.find((f) => /\.srt$/i.test(f.name)) || subs[0];
    const lh = pick.lo, start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
    const data = buf.subarray(start, start + pick.csize);
    if (pick.method === 0) return data;
    if (pick.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_FILE * 4 });
    throw new Error('compressão do zip não suportada');
  }
  function decodeText(b) {
    if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString('utf8');
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (_) { return new TextDecoder('windows-1252').decode(b); }
  }
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function fmtTime(s) {
    s = Math.max(0, s);
    const ms = Math.round(s * 1000);
    return pad(Math.floor(ms / 3600000)) + ':' + pad(Math.floor(ms / 60000) % 60) + ':' + pad(Math.floor(ms / 1000) % 60) + '.' + pad(ms % 1000, 3);
  }
  function parseTime(t) {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(t.trim());
    if (!m) return NaN;
    return (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3] + (m[4] ? +m[4].padEnd(3, '0') / 1000 : 0);
  }
  function cleanCue(t) {
    return t
      .replace(/\{\\[^}]*\}/g, '')                       // {\an8} e afins (ASS)
      .replace(/\\N/gi, '\n')
      .replace(/<(\/?)(i|b|u)>/gi, '\u0001$1$2\u0002')     // preserva <i> <b> <u>
      .replace(/<[^>]*>/g, '')                             // <font ...> e demais tags
      .replace(/&(?!(?:amp|lt|gt|nbsp|lrm|rlm);)/g, '&amp;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\u0001(\/?)(i|b|u)\u0002/gi, (_, s, t2) => '<' + s + t2.toLowerCase() + '>')
      .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  }
  function assToVtt(text) {
    const out = ['WEBVTT', ''];
    let fmt = null;
    for (const line of text.split('\n')) {
      if (/^Format:/i.test(line) && !fmt) { fmt = line.slice(7).split(',').map((s) => s.trim().toLowerCase()); continue; }
      if (!/^Dialogue:/i.test(line) || !fmt) continue;
      const parts = line.slice(9).split(',');
      const f = (name) => parts[fmt.indexOf(name)];
      const txt = parts.slice(fmt.indexOf('text')).join(',');
      const a = parseTime(f('start') || ''), b = parseTime(f('end') || '');
      const cue = cleanCue(txt);
      if (isNaN(a) || isNaN(b) || !cue) continue;
      out.push(fmtTime(a) + ' --> ' + fmtTime(b), cue, '');
    }
    return out.join('\n');
  }
  function toVtt(text) {
    text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
    if (/^\[Script Info\]/i.test(text)) return assToVtt(text);
    const body = /^WEBVTT/.test(text) ? text.replace(/^WEBVTT[^\n]*\n/, '') : text;
    const out = ['WEBVTT', ''];
    for (const block of body.split(/\n\s*\n/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const m = /([\d:.,]+)\s*-->\s*([\d:.,]+)/.exec(lines[i]);
      if (!m) continue;
      const a = parseTime(m[1]), b = parseTime(m[2]);
      const cue = cleanCue(lines.slice(i + 1).join('\n'));
      if (isNaN(a) || isNaN(b) || !cue) continue;
      out.push(fmtTime(a) + ' --> ' + fmtTime(b), cue, '');
    }
    if (out.length < 3) throw new Error('arquivo de legenda vazio ou em formato desconhecido');
    return out.join('\n');
  }
  function shift(vtt, off) {
    if (!off) return vtt;
    return vtt.replace(/^(\S+) --> (\S+)/gm, (_, a, b) => fmtTime(parseTime(a) + off) + ' --> ' + fmtTime(parseTime(b) + off));
  }

  // ---------- cache em disco ----------
  const fileOf = (key) => path.join(SUBS_DIR, crypto.createHash('sha1').update(key).digest('hex') + '.vtt');
  function prune() {
    try {
      const all = fs.readdirSync(SUBS_DIR).map((f) => ({ f, t: fs.statSync(path.join(SUBS_DIR, f)).mtimeMs })).sort((a, b) => a.t - b.t);
      if (all.length > 1500) all.slice(0, all.length - 1200).forEach((x) => fs.unlinkSync(path.join(SUBS_DIR, x.f)));
    } catch (_) {}
  }
  const inflight = new Map();
  async function getVtt(key) {
    const file = fileOf(key);
    if (fs.existsSync(file)) { try { const now = new Date(); fs.utimesSync(file, now, now); } catch (_) {} return fs.readFileSync(file, 'utf8'); }
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      const dot = key.indexOf('.');
      const prov = key.slice(0, dot), handle = unb64u(key.slice(dot + 1));
      let { buf, hint } = await downloadRaw(prov, handle);
      if (buf[0] === 0x50 && buf[1] === 0x4b) buf = unzip(buf, hint);
      else if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_FILE * 4 });
      const vtt = toVtt(decodeText(buf));
      fs.mkdirSync(SUBS_DIR, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, vtt); fs.renameSync(tmp, file);
      prune();
      return vtt;
    })();
    inflight.set(key, job);
    try { return await job; } finally { inflight.delete(key); }
  }

  // ---------- endpoints ----------
  const SEARCH_CACHE = new Map(); // chave -> { t, v }
  const SEARCH_TTL = 6 * 3600e3;
  const send = (res, code, obj, cache) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': cache || 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const langRank = (l) => ({ 'pt-BR': 0, pt: 1, en: 2 }[l] ?? 3);

  async function handleSearch(req, res, sp) {
    const c = cfg();
    const configured = Object.keys(PROVIDERS).filter((k) => c[k] && (k !== 'sd' || c.sd)).map((k) => PROVIDERS[k]);
    if (!configured.length) return send(res, 200, { configured, results: [], reason: 'nenhum serviço de legendas configurado no servidor' });
    const kind = sp.get('kind') === 'tv' ? 'tv' : 'movie';
    const q = String(sp.get('q') || '').slice(0, 200).trim();
    const year = /^\d{4}$/.test(sp.get('year') || '') ? sp.get('year') : '';
    const tmdb = /^\d+$/.test(sp.get('tmdb') || '') ? sp.get('tmdb') : '';
    const season = sp.get('season'), episode = sp.get('episode');
    const ep = kind === 'tv' ? (/^\d+$/.test(season || '') && /^\d+$/.test(episode || '') ? { season: String(+season), episode: String(+episode) } : null) : null;
    if (kind === 'tv' && !ep) return send(res, 400, { error: 'temporada e episódio obrigatórios' });
    if (!q && !tmdb) return send(res, 400, { error: 'q obrigatório' });
    const ck = [kind, tmdb || q.toLowerCase(), year, ep ? ep.season + 'x' + ep.episode : '', configured.join()].join('|');
    const hit = SEARCH_CACHE.get(ck);
    if (hit && Date.now() - hit.t < SEARCH_TTL) return send(res, 200, hit.v);
    let ids = null;
    try { ids = await resolveIds(kind, q, year, tmdb); } catch (_) {}
    if (!ids || (!ids.tmdbId && !ids.imdbId)) return send(res, 200, { configured, results: [], reason: 'não encontrei este título no TMDB' });
    const jobs = [];
    if (c.wz) jobs.push(['Wyzie', searchWyzie(c.wz, ids, ep)]);
    if (c.os) jobs.push(['OpenSubtitles', searchOS(c.os, ids, ep)]);
    if (c.sd) jobs.push(['SubDL', searchSubdl(c.sd, ids, ep)]);
    const settled = await Promise.allSettled(jobs.map((j) => j[1]));
    const errors = {}; let results = [];
    settled.forEach((s, i) => { if (s.status === 'fulfilled') results = results.concat(s.value); else errors[jobs[i][0]] = String(s.reason && s.reason.message || s.reason); });
    results = results.filter((r) => langRank(r.lang) < 3);
    results.sort((a, b) => langRank(a.lang) - langRank(b.lang) || (a.ai - b.ai) || (a.hi - b.hi) || b.downloads - a.downloads);
    const v = { configured, results: results.slice(0, 40), errors, ids: { tmdb: ids.tmdbId || '', imdb: ids.imdbId || '' } };
    if (!Object.keys(errors).length) {
      SEARCH_CACHE.set(ck, { t: Date.now(), v });
      if (SEARCH_CACHE.size > 2000) SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value);
    }
    return send(res, 200, v);
  }
  async function handleFile(req, res, sp) {
    const key = String(sp.get('key') || '');
    if (!/^(wz|os|sd)\.[\w-]{1,1500}$/.test(key)) return send(res, 400, { error: 'legenda inválida' });
    const off = Math.max(-600, Math.min(600, parseFloat(sp.get('offset')) || 0));
    try {
      const vtt = await getVtt(key);
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=86400' });
      res.end(shift(vtt, off));
    } catch (e) {
      send(res, e.code === 429 ? 429 : 502, { error: String(e && e.message || e) });
    }
  }
  // ---------- chaves (tela de Configuracoes) ----------
  // GET devolve so o estado (mascarado, nunca a chave inteira); POST grava em data/config.json:
  // campo ausente = mantem, string vazia = remove. As outras chaves do arquivo (TMDB) sao preservadas.
  const KEY_FIELDS = { wyzieApiKey: 'WYZIE_API_KEY', opensubtitlesApiKey: 'OPENSUBTITLES_API_KEY', opensubtitlesUsername: '', opensubtitlesPassword: '', subdlApiKey: 'SUBDL_API_KEY' };
  const cfgPath = () => path.join(dataDir, 'config.json');
  function readCfgFile() { try { return JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) || {}; } catch (_) { return {}; } }
  const mask = (v) => (v ? '…' + String(v).slice(-4) : '');
  function keysStatus() {
    const f = readCfgFile();
    const one = (field) => {
      const env = KEY_FIELDS[field] && process.env[KEY_FIELDS[field]];
      const v = env || f[field] || '';
      return { set: !!v, hint: mask(v), env: !!env };
    };
    return {
      wyzie: one('wyzieApiKey'),
      opensubtitles: Object.assign(one('opensubtitlesApiKey'), { user: f.opensubtitlesUsername || '', passSet: !!f.opensubtitlesPassword }),
      subdl: one('subdlApiKey'),
    };
  }
  function readJson(req) {
    return new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => { d += c; if (d.length > 20000) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (_) { resolve(null); } });
      req.on('error', () => resolve(null));
    });
  }
  async function handleKeys(req, res) {
    if (req.method === 'GET') return send(res, 200, keysStatus());
    if (req.method !== 'POST') return send(res, 405, { error: 'método não permitido' });
    const body = await readJson(req);
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'JSON inválido' });
    const f = readCfgFile();
    for (const k of Object.keys(KEY_FIELDS)) {
      if (!(k in body)) continue;
      const v = String(body[k] == null ? '' : body[k]).trim().slice(0, 300);
      if (v) f[k] = v; else delete f[k];
    }
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = cfgPath() + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, cfgPath());
    } catch (e) { return send(res, 500, { error: 'não foi possível gravar: ' + e.message }); }
    SEARCH_CACHE.clear(); osToken = null; // resultados e login antigos nao valem mais
    return send(res, 200, keysStatus());
  }
  // testa cada servico configurado buscando legendas de um filme conhecido (A Origem, TMDB 27205)
  async function handleTest(req, res) {
    const c = cfg(); const ids = { tmdbId: '27205', imdbId: 'tt1375666' };
    const out = {};
    const run = async (name, fn) => {
      try { const r = await fn(); out[name] = { ok: true, msg: r.length + (r.length === 1 ? ' legenda encontrada' : ' legendas encontradas') }; } catch (e) { out[name] = { ok: false, msg: String(e && e.message || e) }; }
    };
    const jobs = [];
    if (c.wz) jobs.push(run('wyzie', () => searchWyzie(c.wz, ids, null)));
    if (c.os) jobs.push(run('opensubtitles', async () => {
      const r = await searchOS(c.os, ids, null);
      if (c.osUser) { osToken = null; const a = await osAuth(c); if (!a) throw new Error('chave ok, mas usuário/senha recusados'); }
      return r;
    }));
    if (c.sd) jobs.push(run('subdl', () => searchSubdl(c.sd, ids, null)));
    await Promise.all(jobs);
    return send(res, 200, out);
  }

  async function handle(req, res, urlObj) {
    sendCors(res);
    if (urlObj.pathname === '/api/subs/keys') return handleKeys(req, res);
    if (urlObj.pathname === '/api/subs/test') return handleTest(req, res);
    if (urlObj.pathname === '/api/subs/search') return handleSearch(req, res, urlObj.searchParams);
    if (urlObj.pathname === '/api/subs/file') return handleFile(req, res, urlObj.searchParams);
    return send(res, 404, { error: 'não encontrado' });
  }
  // exposto para os testes
  return { handle, _test: { toVtt, shift, unzip, decodeText, normLang } };
};
