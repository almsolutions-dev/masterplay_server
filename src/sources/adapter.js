'use strict';
/*
 * Fontes da casa como API Xtream, para o PWA:
 *   /src/<casa>/<fonte>/player_api.php, /get.php, /live|movie|series/<u>/<p>/<id>.<ext>
 * M3U por URL (cache em data/sources, renovado a cada 24 h) e portal Stalker (canais ao vivo).
 * Contas Xtream nao passam por aqui: o PWA fala direto com elas (via /api/call).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { json, sendCors } = require('../util');
const xtream = require('../xtream');
const m3u = require('./m3u');
const { createStalker } = require('./stalker');

const M3U_TTL = 24 * 3600e3;
const STALKER_TTL = 6 * 3600e3;
const DEFAULT_UA = 'VLC/3.0.20 LibVLC/3.0.20';

function createAdapter({ store, dataDir }) {
  const dir = path.join(dataDir, 'sources');
  const cache = new Map();    // "<casa>/<fonte>" -> { t, sig, cat, tvgUrl }
  const inflight = new Map();

  const sourceOf = (house, id) => {
    const a = store.find(house);
    if (!a) return null;
    const s = (a.sources || []).find((x) => x.id === id);
    if (s) return s;
    // casa criada so pelo PWA (sem lista de fontes): a conta principal e a fonte "main"
    const c = a.credentials;
    if (id === 'main' && c && c.serverUrl && c.username) return { id: 'main', type: 'XTREAM', name: c.serverTitle || 'Principal', enabled: true, serverUrl: c.serverUrl, username: c.username, password: c.password || '' };
    return null;
  };
  const safe = (s) => String(s).replace(/[^\w.-]+/g, '_');
  // muda quando a fonte e editada (outra URL/MAC): descarta o cache
  const sig = (s) => [s.type, s.url, s.portal, s.mac, s.userAgent].join('|');

  async function fetchM3u(s, file) {
    const r = await fetch(s.url, { headers: { 'User-Agent': s.userAgent || DEFAULT_UA, Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error('a lista respondeu HTTP ' + r.status);
    let buf = Buffer.from(await r.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    const text = buf.toString('utf8');
    if (!/#EXTM3U|#EXTINF/i.test(text.slice(0, 4096))) throw new Error('o endereço não devolveu uma lista M3U');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file);
    return text;
  }

  async function build(house, s) {
    if (s.type === 'M3U') {
      if (!s.url) throw Object.assign(new Error('esta lista foi importada de um arquivo do aparelho; para usar no navegador, cadastre a lista por URL'), { code: 404 });
      const file = path.join(dir, safe(house) + '__' + safe(s.id) + '.m3u');
      let text = null;
      try { const st = fs.statSync(file); if (Date.now() - st.mtimeMs < M3U_TTL) text = fs.readFileSync(file, 'utf8'); } catch (_) {}
      if (text == null) {
        try { text = await fetchM3u(s, file); } catch (e) { try { text = fs.readFileSync(file, 'utf8'); } catch (_) { throw e; } } // fora do ar: usa a ultima copia
      }
      const p = m3u.parse(text);
      return { cat: m3u.toCatalog(s.name || 'Lista', p.entries), tvgUrl: s.epgUrl || p.tvgUrl || '' };
    }
    if (s.type === 'STALKER') {
      const st = createStalker(s);
      return { cat: await st.catalog(), tvgUrl: s.epgUrl || '' };
    }
    throw Object.assign(new Error('tipo de fonte sem adaptador: ' + s.type), { code: 400 });
  }

  /** catalogo da fonte (cache em memoria; recarrega quando vence ou a fonte muda) */
  async function catalog(house, id) {
    const s = sourceOf(house, id);
    if (!s) throw Object.assign(new Error('fonte não encontrada'), { code: 404 });
    const key = house + '/' + id;
    const c = cache.get(key);
    const ttl = s.type === 'STALKER' ? STALKER_TTL : M3U_TTL;
    if (c && c.sig === sig(s) && Date.now() - c.t < ttl) return c;
    if (inflight.has(key)) return inflight.get(key);
    const job = build(house, s).then((v) => { const e = Object.assign({ t: Date.now(), sig: sig(s) }, v); cache.set(key, e); return e; })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }

  /** /src/... -> true se respondeu */
  async function handle(req, res, urlObj) {
    const m = /^\/src\/([^/]+)\/([^/]+)(\/.*)?$/.exec(urlObj.pathname);
    if (!m) return false;
    const house = decodeURIComponent(m[1]), id = decodeURIComponent(m[2]), rest = m[3] || '/';
    let c;
    try { c = await catalog(house, id); } catch (e) { sendCors(res); json(res, e.code || 502, { error: e.message }); return true; }
    if (rest === '/player_api.php') { xtream.playerApi(req, res, urlObj, c.cat); return true; }
    if (rest === '/get.php') {
      xtream.getPhp(req, res, urlObj, c.cat, 'http://' + (req.headers.host || 'localhost') + '/src/' + encodeURIComponent(house) + '/' + encodeURIComponent(id));
      return true;
    }
    if (await xtream.stream(req, res, rest, c.cat)) return true;
    sendCors(res); json(res, 404, { error: 'não encontrado' });
    return true;
  }

  function forget(house, id) { cache.delete(house + '/' + id); }

  return { handle, catalog, forget, sourceOf };
}

module.exports = { createAdapter };
