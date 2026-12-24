'use strict';
/*
 * Biblioteca local: pastas com filmes e series (MP4/MKV/...) servidas por HTTP simples, como
 * uma conta Xtream em /vod (usuario e senha "local"). O app Android acha isso pela opcao
 * "Servidor local" ao adicionar uma fonte; o PWA tambem.
 *
 *   /vod/player_api.php   catalogo (filmes por pasta/nome/ano; series por SxxEyy)
 *   /vod/get.php          tudo em M3U
 *   /vod/movie|series/<u>/<p>/<id>.<ext>   o arquivo, com Range
 *   /vod/hls/<tipo>/<id>/...  o mesmo MKV em HLS, para iPhone/iPad/Safari (mkv.js)
 *   /vod/art/<id>         capa (poster.jpg/folder.jpg/cover.jpg ou <nome-do-arquivo>.jpg)
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { fnv32, sendCors, sendFile, MIME, json } = require('./util');
const xtream = require('./xtream');
const mkv = require('./mkv');

const VIDEO = new Set(['.mp4', '.mkv', '.avi', '.m4v', '.mov', '.webm', '.ts', '.m2ts', '.mpg', '.mpeg', '.wmv']);
const IMG = ['.jpg', '.jpeg', '.png', '.webp'];
const SXE = /(?:^|[^a-z0-9])s(\d{1,2})\s*[ ._-]?\s*e(\d{1,3})(?![0-9])|(?:^|[^0-9])(\d{1,2})x(\d{2,3})(?![0-9])/i;
const JUNK = /\b(2160p|1080p|720p|480p|4k|uhd|hdr10?|dv|x26[45]|h\.?26[45]|hevc|avc|bluray|blu-ray|brrip|bdrip|web-?dl|webrip|hdtv|dvdrip|remux|aac\d?(\.\d)?|ac3|dts(-hd)?|ddp?\d?(\.\d)?|atmos|10bit|proper|repack|extended|unrated|dual(\s?audio)?|dublado|legendado|nacional|multi)\b.*$/i;

function cleanName(s) {
  return s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
}
/** "Matrix.1999.1080p.BluRay" -> { title: "Matrix", year: "1999" } */
function titleYear(raw) {
  let s = cleanName(raw).replace(/\[[^\]]*]/g, ' ').trim();
  const ym = /^(.*?)[\s(\[]*\b((?:19|20)\d{2})\b[)\]]?/.exec(s);
  let title = s, year = '';
  if (ym && ym[1].trim()) { title = ym[1]; year = ym[2]; }
  title = title.replace(JUNK, '').replace(/[(\[\s-]+$/, '').trim();
  return { title: title || cleanName(raw), year };
}

function findArt(dir, base) {
  const names = [];
  if (base) for (const e of IMG) names.push(base + e, base + '-poster' + e);
  for (const n of ['poster', 'folder', 'cover']) for (const e of IMG) names.push(n + e);
  for (const n of names) { const f = path.join(dir, n); try { if (fs.statSync(f).isFile()) return f; } catch (_) {} }
  return '';
}

function walk(root, onFile, limits = { files: 100000, depth: 10 }) {
  let count = 0;
  const visit = (dir, depth) => {
    if (depth > limits.depth || count >= limits.files) return;
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const d of list) {
      if (d.name.startsWith('.') || d.name.startsWith('@') || d.name === '$RECYCLE.BIN') continue;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) visit(p, depth + 1);
      else if (d.isFile() && VIDEO.has(path.extname(d.name).toLowerCase()) && !/\bsample\b/i.test(d.name)) { count++; onFile(p); }
    }
  };
  visit(root, 0);
  return count;
}

/** varre as bibliotecas -> catalogo do emulador Xtream + mapa de capas */
function scan(libraries, coversDir) {
  const cat = { name: 'Biblioteca local', live: { cats: [], items: [] }, vod: { cats: [], items: [] }, series: { cats: [], shows: [] } };
  const art = new Map();
  const wanted = []; // sem capa: procurar no TMDB
  const saved = (id) => { const f = coversDir && path.join(coversDir, id + '.jpg'); return f && fs.existsSync(f) ? f : ''; };
  const stats = [];
  for (const lib of libraries || []) {
    const root = path.resolve(lib.path || '');
    let ok = false;
    try { ok = fs.statSync(root).isDirectory(); } catch (_) {}
    if (!ok) { stats.push({ id: lib.id, error: 'pasta não encontrada' }); continue; }
    const catId = fnv32('lib|' + lib.id);
    let movies = 0, episodes = 0;
    const shows = new Map();
    const n = walk(root, (file) => {
      const rel = path.relative(root, file);
      const base = path.basename(file, path.extname(file));
      const dir = path.dirname(file);
      const ext = path.extname(file).slice(1).toLowerCase();
      let mtime = 0;
      try { mtime = Math.floor(fs.statSync(file).mtimeMs / 1000); } catch (_) {}
      const sxe = SXE.exec(base);
      const isEp = lib.kind === 'series' || (lib.kind !== 'movies' && sxe);
      if (isEp) {
        const season = sxe ? +(sxe[1] || sxe[3]) : 1, ep = sxe ? +(sxe[2] || sxe[4]) : (+((/(\d{1,3})/.exec(base) || [])[1]) || 1);
        // nome da serie: a primeira pasta dentro da biblioteca; arquivo solto: o nome antes do SxxEyy
        const parts = rel.split(path.sep);
        const showName = parts.length > 1 ? titleYear(parts[0]).title : titleYear(sxe ? base.slice(0, sxe.index) : base).title;
        const showDir = parts.length > 1 ? path.join(root, parts[0]) : dir;
        const key = showName.toLowerCase();
        let s = shows.get(key);
        if (!s) {
          s = { id: fnv32('s|' + lib.id + '|' + key), name: showName, cat: catId, episodes: [], added: 0, cover: '' };
          const a = findArt(showDir, '') || findArt(dir, '') || saved(s.id);
          if (!a) wanted.push({ id: s.id, kind: 'tv', title: showName, year: titleYear(parts.length > 1 ? parts[0] : base).year, to: parts.length > 1 ? path.join(showDir, 'poster.jpg') : '' });
          if (a) { art.set(String(s.id), a); s.cover = '/vod/art/' + s.id; }
          shows.set(key, s);
        }
        const id = fnv32('e|' + lib.id + '|' + rel);
        const epArt = findArt(dir, base);
        if (epArt) art.set(String(id), epArt);
        s.episodes.push({ id, season, ep, title: cleanName(base), ext, file, added: mtime, icon: epArt ? '/vod/art/' + id : '' });
        s.added = Math.max(s.added, mtime);
        episodes++;
      } else {
        // arquivo com nome generico dentro da pasta do filme: o nome vem da pasta
        const generic = /^(movie|video|filme|main|feature)$/i.test(base);
        const ty = titleYear(generic ? path.basename(dir) : base);
        if (!ty.year && path.resolve(dir) !== root) { const d = titleYear(path.basename(dir)); if (d.year && d.title.toLowerCase().startsWith(ty.title.toLowerCase().slice(0, 4))) ty.year = d.year; }
        const id = fnv32('m|' + lib.id + '|' + rel);
        const a = findArt(dir, base) || (path.resolve(dir) !== root ? findArt(dir, '') : '') || saved(id);
        if (!a) wanted.push({ id, kind: 'movie', title: ty.title, year: ty.year, to: path.join(dir, base + '.jpg') });
        if (a) art.set(String(id), a);
        cat.vod.items.push({ id, name: ty.year ? ty.title + ' (' + ty.year + ')' : ty.title, year: ty.year, cat: catId, ext, file, added: mtime, icon: a ? '/vod/art/' + id : '' });
        movies++;
      }
    });
    for (const s of shows.values()) {
      s.episodes.sort((a, b) => a.season - b.season || a.ep - b.ep);
      cat.series.shows.push(s);
    }
    if (movies) cat.vod.cats.push({ id: catId, name: lib.name || path.basename(root) });
    if (shows.size) cat.series.cats.push({ id: catId, name: lib.name || path.basename(root) });
    stats.push({ id: lib.id, files: n, movies, series: shows.size, episodes });
  }
  cat.vod.items.sort((a, b) => b.added - a.added);
  return { cat, art, stats, wanted };
}

/** capas com o endereco completo (o app Android nao resolve caminho relativo) */
function absolute(cat, host) {
  const abs = (u) => (u && u.startsWith('/') ? 'http://' + host + u : u);
  return {
    name: cat.name, live: cat.live,
    vod: { cats: cat.vod.cats, items: cat.vod.items.map((i) => (i.icon ? Object.assign({}, i, { icon: abs(i.icon) }) : i)) },
    series: { cats: cat.series.cats, shows: cat.series.shows.map((s) => Object.assign({}, s, { cover: abs(s.cover), episodes: s.episodes.map((e) => (e.icon ? Object.assign({}, e, { icon: abs(e.icon) }) : e)) })) },
  };
}

function createVod({ config, covers }) {
  let state = { cat: { live: { cats: [], items: [] }, vod: { cats: [], items: [] }, series: { cats: [], shows: [] } }, art: new Map(), stats: [], scannedAt: 0, scanning: false };
  let ffmpeg = null;
  execFile('ffmpeg', ['-version'], { timeout: 5000 }, (err, out) => { ffmpeg = err ? '' : String(out).split('\n')[0]; });

  function rescan() {
    if (state.scanning) return;
    state.scanning = true;
    // varredura sincrona em fila curta: bibliotecas grandes levam alguns segundos
    setImmediate(() => {
      try { const r = scan(config.read().vodLibraries || [], covers && covers.dir); state = Object.assign(state, r, { scannedAt: Date.now() }); }
      catch (e) { console.error('falha na varredura da biblioteca:', e.message); }
      state.scanning = false;
      if (covers && state.wanted && state.wanted.length) covers.fill(state.wanted).then((n) => { if (n) rescan(); });
    });
  }
  rescan();
  setInterval(rescan, 6 * 3600e3).unref();

  // ---------- MKV em aparelhos da Apple ----------
  async function appleMkv(req, res, item, st, kind) {
    if (item.ext !== 'mkv' || !(req.headers['x-masterplay-player'] === 'apple' || mkv.isApple(req.headers['user-agent']))) return false;
    try {
      const body = mkv.playlist(await mkv.plan(item.file, st), '/vod/hls/' + kind + '/' + item.id);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }); res.end(body);
    } catch (e) {
      console.error('não dá para tocar "' + path.basename(item.file) + '" em iPhone/Safari:', e.message);
      json(res, 415, { error: 'este arquivo não toca em iPhone/Safari (' + e.message + ')' });
    }
    return true;
  }
  async function hls(res, [, kind, id, init, n]) {
    sendCors(res);
    const list = kind === 'movie' ? state.cat.vod.items : state.cat.series.shows.flatMap((s) => s.episodes);
    const item = list.find((i) => String(i.id) === id && i.ext === 'mkv');
    if (!item) { res.writeHead(404); return res.end(); }
    try {
      const m = await mkv.plan(item.file, fs.statSync(item.file)), body = init ? m.init : await mkv.segment(m, +n);
      if (!body) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': body.length, 'Cache-Control': 'private, max-age=3600' }); res.end(body);
    } catch (e) { console.error('trecho de "' + path.basename(item.file) + '":', e.message); if (!res.headersSent) { res.writeHead(500); res.end(); } }
  }

  async function handle(req, res, urlObj) {
    const p = urlObj.pathname;
    if (!p.startsWith('/vod/') && p !== '/vod') return false;
    const rest = p.slice(4) || '/';
    const host = req.headers.host || 'localhost';
    if (rest === '/player_api.php') { xtream.playerApi(req, res, urlObj, absolute(state.cat, host), { maxConnections: 20 }); return true; }
    if (rest === '/get.php') { xtream.getPhp(req, res, urlObj, absolute(state.cat, host), 'http://' + host + '/vod'); return true; }
    const am = /^\/art\/(\d+)$/.exec(rest);
    if (am) {
      const f = state.art.get(am[1]);
      sendCors(res);
      if (!f) { res.writeHead(404); res.end(); return true; }
      try { sendFile(req, res, fs, f, fs.statSync(f), MIME[path.extname(f).toLowerCase()] || 'image/jpeg', { 'Cache-Control': 'public, max-age=86400' }); }
      catch (_) { res.writeHead(404); res.end(); }
      return true;
    }
    const hm = /^\/hls\/(movie|series)\/(\d+)\/(?:(init)\.mp4|(\d+)\.m4s)$/.exec(rest);
    if (hm) { await hls(res, hm); return true; }
    if (await xtream.stream(req, res, rest, state.cat, (item, st, kind) => appleMkv(req, res, item, st, kind))) return true;
    sendCors(res); json(res, 404, { error: 'não encontrado' });
    return true;
  }

  function status() {
    return { libraries: config.read().vodLibraries || [], stats: state.stats, scannedAt: state.scannedAt, scanning: state.scanning,
      movies: state.cat.vod.items.length, series: state.cat.series.shows.length, ffmpeg };
  }

  return { handle, rescan, status, hasArt: (id) => state.art.has(String(id)) };
}

module.exports = { createVod, scan, titleYear, VIDEO };
