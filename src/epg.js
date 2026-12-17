'use strict';
/*
 * Guia de programacao (XMLTV) para o PWA: baixa o guia de cada fonte em fluxo (inclusive .gz),
 * guarda na memoria so a janela de -1 a +3 dias e responde por canal. Mesmas regras do app
 * Android (android/.../epg/Xmltv.kt): horario com fuso, casamento pelo tvg-id/epg_channel_id e,
 * sem ele, pelo nome normalizado (sem "BR:", HD/FHD/4K, [..], (..)).
 *
 * POST /api/epg { house, source, channels: [{ id, epg, name }], from?, to? }
 *   -> { status: "ok" | "loading" | "none" | "error", message?, updated?, items: { <id>: [{ start, stop, title, desc }] } }
 */
const zlib = require('zlib');
const { Readable } = require('stream');
const { sendCors, json, readJson } = require('./util');

const DAY = 86400e3;
const REFRESH = 12 * 3600e3;
const MAX_PROGS = 600000;

function parseTime(s) {
  const t = String(s || '').trim();
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(?:([+-])(\d{2}):?(\d{2}))?/.exec(t);
  if (!m) return 0;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const off = m[7] ? (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) : 0;
  return utc - off * 60000;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => '\u0000' + Buffer.from(c).toString('base64') + '\u0001')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return ENT[e.toLowerCase()] ?? m;
    })
    .replace(/\u0000([A-Za-z0-9+/=]*)\u0001/g, (_, b) => Buffer.from(b, 'base64').toString())
    .trim();
}
const attr = (tag, name) => { const m = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tag); return m ? decode(m[1] ?? m[2]) : ''; };
const child = (xml, name) => { const m = new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)</' + name + '>', 'i').exec(xml); return m ? decode(m[1]) : ''; };
const children = (xml, name) => [...xml.matchAll(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)</' + name + '>', 'gi'))].map((m) => decode(m[1]));

/** nome de canal para casar com o guia */
function normName(s) {
  let t = String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  t = t.replace(/^\s*[a-z]{2,3}\s*[:|]\s*/, '');
  t = t.replace(/\[[^\]]*]|\([^)]*\)|\b(fhd|uhd|hd|sd|4k|8k|h\.?265|hevc|h\.?264|50fps|60fps|alt|backup|br|pt|ptbr)\b/g, ' ');
  return t.replace(/[^\p{L}\p{N}]/gu, '');
}

/** parser em fluxo: push(texto) quantas vezes precisar; elementos completos sao consumidos */
function createParser({ from, to, onChannel, onProg }) {
  let buf = '';
  function drain(final) {
    for (;;) {
      const ic = buf.indexOf('<channel'), ip = buf.indexOf('<programme');
      let i = ic < 0 ? ip : ip < 0 ? ic : Math.min(ic, ip);
      if (i < 0) { buf = final ? '' : buf.slice(Math.max(0, buf.length - 16)); return; }
      const isProg = i === ip;
      const close = isProg ? '</programme>' : '</channel>';
      const gt = buf.indexOf('>', i);
      if (gt < 0) { buf = buf.slice(i); return; }
      let end, body;
      if (buf[gt - 1] === '/') { end = gt + 1; body = ''; }
      else {
        const j = buf.indexOf(close, gt);
        if (j < 0) { buf = buf.slice(i); if (buf.length > 4e6) buf = buf.slice(buf.indexOf('>') + 1); return; } // elemento gigante: descarta
        end = j + close.length; body = buf.slice(gt + 1, j);
      }
      const tag = buf.slice(i, gt + 1);
      buf = buf.slice(end);
      if (isProg) {
        const start = parseTime(attr(tag, 'start')), stop = parseTime(attr(tag, 'stop'));
        if (!start || !stop || stop <= from || start >= to) continue;
        onProg(attr(tag, 'channel'), { start, stop, title: child(body, 'title'), desc: child(body, 'desc') });
      } else {
        onChannel(attr(tag, 'id'), children(body, 'display-name'));
      }
    }
  }
  return { push(t) { buf += t; drain(false); }, end() { drain(true); } };
}

function createEpg({ store, adapter }) {
  const guides = new Map(); // "<casa>/<fonte>" -> { status, message, updated, progs: Map, names: Map, loading: Promise }

  function xmltvUrl(house, s) {
    const a = store.find(house) || {};
    const ua = (a.device && a.device.userAgent) || 'smart-tv';
    if (s.epgUrl) return { url: s.epgUrl, headers: { 'User-Agent': ua } };
    if (s.type === 'XTREAM' && s.serverUrl && s.username) {
      if (s.localServer) return null;
      return { url: s.serverUrl.replace(/\/+$/, '') + '/xmltv.php?username=' + encodeURIComponent(s.username) + '&password=' + encodeURIComponent(s.password || ''), headers: { 'User-Agent': ua } };
    }
    return undefined; // M3U: descobre pelo url-tvg da lista
  }

  async function load(house, s, g) {
    let target = xmltvUrl(house, s);
    if (target === undefined && s.type === 'M3U') {
      const c = await adapter.catalog(house, s.id).catch(() => null);
      target = c && c.tvgUrl ? { url: c.tvgUrl, headers: { 'User-Agent': s.userAgent || 'VLC/3.0.20 LibVLC/3.0.20' } } : null;
    }
    if (!target) { g.status = 'none'; g.message = 'esta fonte não informa um guia (XMLTV)'; return; }
    const now = Date.now(), from = now - DAY, to = now + 3 * DAY;
    const progs = new Map(), names = new Map();
    let count = 0;
    const parser = createParser({
      from, to,
      onChannel: (id, dn) => { for (const n of dn) { const k = normName(n); if (k && !names.has(k)) names.set(k, id); } },
      onProg: (ch, p) => {
        if (count >= MAX_PROGS) return;
        let l = progs.get(ch); if (!l) { l = []; progs.set(ch, l); }
        l.push(p); count++;
      },
    });
    const r = await fetch(target.url, { headers: Object.assign({ Accept: '*/*' }, target.headers), redirect: 'follow', signal: AbortSignal.timeout(300000) });
    if (!r.ok || !r.body) throw new Error('o guia respondeu HTTP ' + r.status);
    let stream = Readable.fromWeb(r.body);
    // .gz: descobre pelo conteudo (servidores mandam sem Content-Encoding)
    const first = await new Promise((resolve, reject) => { stream.once('readable', () => resolve(stream.read(2))); stream.once('error', reject); });
    if (first) stream.unshift(first);
    if (first && first[0] === 0x1f && first[1] === 0x8b) stream = stream.pipe(zlib.createGunzip());
    stream.setEncoding('utf8');
    for await (const chunk of stream) parser.push(chunk);
    parser.end();
    for (const l of progs.values()) l.sort((a, b) => a.start - b.start);
    g.progs = progs; g.names = names; g.updated = Date.now(); g.status = 'ok'; g.message = count + ' programas';
  }

  function ensure(house, s) {
    const key = house + '/' + s.id;
    let g = guides.get(key);
    if (!g) { g = { status: 'loading', progs: new Map(), names: new Map(), updated: 0 }; guides.set(key, g); }
    const stale = !g.updated || Date.now() - g.updated > REFRESH;
    if (stale && !g.loading && !(g.status === 'error' && Date.now() - (g.failedAt || 0) < 10 * 60e3) && g.status !== 'none') {
      if (!g.updated) g.status = 'loading';
      g.loading = load(house, s, g)
        .catch((e) => { if (!g.updated) { g.status = 'error'; } g.message = String(e.message || e); g.failedAt = Date.now(); })
        .finally(() => { g.loading = null; });
    }
    return g;
  }

  function lookup(g, ch) {
    if (ch.epg && g.progs.has(ch.epg)) return g.progs.get(ch.epg);
    const k = normName(ch.name);
    const id = k && g.names.get(k);
    if (id && g.progs.has(id)) return g.progs.get(id);
    // alguns guias usam o nome como id
    if (ch.name && g.progs.has(ch.name)) return g.progs.get(ch.name);
    return null;
  }

  async function handle(req, res) {
    sendCors(res);
    if (req.method !== 'POST') return json(res, 405, { error: 'use POST' });
    const b = await readJson(req, 2e6);
    if (!b) return json(res, 400, { error: 'JSON inválido' });
    const s = adapter.sourceOf(String(b.house || ''), String(b.source || ''));
    if (!s) return json(res, 404, { status: 'error', message: 'fonte não encontrada', items: {} });
    const g = ensure(String(b.house), s);
    const now = Date.now();
    const from = +b.from || now - 3600e3, to = +b.to || now + 6 * 3600e3;
    const items = {};
    if (g.updated) {
      for (const ch of (Array.isArray(b.channels) ? b.channels : []).slice(0, 2000)) {
        const l = lookup(g, ch || {});
        if (!l) continue;
        const out = l.filter((p) => p.stop > from && p.start < to);
        if (out.length) items[String(ch.id)] = out;
      }
    }
    return json(res, 200, { status: g.updated ? 'ok' : g.status, message: g.message || '', updated: g.updated || 0, items });
  }

  function status() {
    return [...guides.entries()].map(([k, g]) => ({ key: k, status: g.status, message: g.message || '', updated: g.updated || 0, channels: g.progs.size }));
  }

  return { handle, status };
}

module.exports = { createEpg, createParser, parseTime, normName };
