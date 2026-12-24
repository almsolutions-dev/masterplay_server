'use strict';
/*
 * Proxies usados pelo PWA (o navegador nao consegue mandar User-Agent/headers de aparelho nem
 * contornar CORS):
 *   /api/call     JSON/texto da API do provedor, com a identidade do aparelho (headers x-sa-*)
 *   /api/stream   midia com Range; playlists HLS reescritas para os segmentos passarem pelo proxy
 *   /api/reseller codigo do revendedor -> lista de servidores (painel do app original)
 */
const { Readable, pipeline } = require('stream');
const { sendCors, json, readBody, b64urlDecode } = require('../util');
const { isApple } = require('../mkv');

function decodeProfile(p) {
  try {
    const obj = JSON.parse(b64urlDecode(p));
    const headers = {};
    if (obj.ua) headers['User-Agent'] = String(obj.ua);
    if (obj.headers && typeof obj.headers === 'object') {
      for (const [k, v] of Object.entries(obj.headers)) if (k && v != null && String(k).trim()) headers[k] = String(v);
    }
    return headers;
  } catch (_) { return {}; }
}

function profileFromHeaders(req) {
  const headers = {};
  const ua = req.headers['x-sa-ua'];
  if (ua) headers['User-Agent'] = String(ua);
  const extra = req.headers['x-sa-headers'];
  if (extra) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(b64urlDecode(String(extra))))) if (k && v != null && String(k).trim()) headers[k] = String(v);
    } catch (_) {}
  }
  return headers;
}

// caminhos do proprio servidor (/src, /vod) que o PWA manda pelo proxy de stream
let localBase = '';
function setLocalBase(u) { localBase = u; }
const localTarget = (t) => (localBase && /^\/(src|vod)\//.test(t) ? localBase + t : t);

function isAllowedUpstream(u) {
  try { const url = new URL(u); return url.protocol === 'http:' || url.protocol === 'https:'; } catch (_) { return false; }
}

async function handleApiCall(req, res, urlObj) {
  const target = b64urlDecode(urlObj.searchParams.get('u') || '');
  if (!isAllowedUpstream(target)) return json(res, 400, { error: 'invalid target url' });
  const headers = Object.assign({ 'User-Agent': 'smart-tv', Accept: '*/*' }, profileFromHeaders(req));
  try {
    const up = await fetch(target, { method: 'GET', headers, redirect: 'follow' });
    const buf = Buffer.from(await up.arrayBuffer());
    sendCors(res);
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch (err) {
    sendCors(res);
    json(res, 502, { error: 'upstream fetch failed', detail: String((err && err.message) || err) });
  }
}

function rewriteHls(text, baseUrl, profileParam) {
  const base = new URL(baseUrl);
  const proxy = (u) => {
    let abs;
    try { abs = new URL(u, base).toString(); } catch (_) { return u; }
    return '/api/stream?u=' + encodeURIComponent(Buffer.from(abs).toString('base64')) + (profileParam ? '&p=' + encodeURIComponent(profileParam) : '');
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, uri) => 'URI="' + proxy(uri) + '"');
    return proxy(t);
  }).join('\n');
}

async function handleStream(req, res, urlObj) {
  const target = localTarget(b64urlDecode(urlObj.searchParams.get('u') || ''));
  const profileParam = urlObj.searchParams.get('p') || '';
  if (!isAllowedUpstream(target)) { res.writeHead(400); return res.end('invalid target url'); }
  const headers = Object.assign({ 'User-Agent': 'smart-tv', Accept: '*/*' }, decodeProfile(profileParam));
  // biblioteca local (/vod): nao conta em dobro nas metricas, e diz se quem toca e um aparelho da Apple (sem MKV)
  if (/\/vod\/(movie|series|hls|art)\//.test(new URL(target).pathname)) {
    headers['X-Masterplay-Interno'] = '1';
    if (isApple(req.headers['user-agent'])) headers['X-Masterplay-Player'] = 'apple';
  }
  if (req.headers.range) headers.Range = req.headers.range;
  // o cliente pode desistir a qualquer momento (Safari cancela muitos pedidos por faixa): sempre
  // aborta o pedido ao provedor, senao a conexao fica presa e o provedor (limite de conexoes) para
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const headTimer = setTimeout(() => ac.abort(), 20000);
  try {
    const up = await fetch(target, { method: 'GET', headers, redirect: 'follow', signal: ac.signal });
    clearTimeout(headTimer);
    if (res.destroyed || ac.signal.aborted) { try { up.body && up.body.cancel(); } catch (_) {} return; }
    const ct = (up.headers.get('content-type') || '').toLowerCase();
    const isHls = ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(target);
    sendCors(res);
    res.setHeader('Cache-Control', ct.startsWith('image/') ? 'public, max-age=604800, immutable' : 'no-store');
    if (isHls) {
      const text = await up.text();
      res.writeHead(up.status === 206 ? 200 : up.status, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(rewriteHls(text, up.url || target, profileParam));
    }
    const out = { 'Content-Type': up.headers.get('content-type') || 'application/octet-stream' };
    const cl = up.headers.get('content-length'); if (cl) out['Content-Length'] = cl;
    const cr = up.headers.get('content-range'); if (cr) out['Content-Range'] = cr;
    out['Accept-Ranges'] = up.headers.get('accept-ranges') || 'bytes';
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    pipeline(Readable.fromWeb(up.body), res, () => ac.abort());
  } catch (err) {
    clearTimeout(headTimer);
    if (res.headersSent || res.destroyed) { try { res.destroy(); } catch (_) {} return; }
    sendCors(res);
    res.writeHead(502); res.end('upstream stream failed: ' + String((err && err.message) || err));
  }
}

// ---- codigo do revendedor (painel do app original; chave XOR reconstruida das libs nativas) ----
const PANEL_AUTH = 'https://streamapps.dev/saplayer/api/auth.php';
const _KD = Buffer.from('10b803ce58ffab4e160193d17068fd4777c60180395dae79df27018963e4727c', 'hex');
const _KM = Buffer.from('5ac39f2d77', 'hex');
const PANEL_KEY = Buffer.alloc(32);
for (let i = 0; i < 32; i++) PANEL_KEY[i] = _KD[i] ^ _KM[i % 5];
function panelXor(b) { const o = Buffer.alloc(b.length); for (let i = 0; i < b.length; i++) o[i] = b[i] ^ PANEL_KEY[i % 32]; return o; }
const panelEncrypt = (s) => panelXor(Buffer.from(s, 'utf8')).toString('base64');
const panelDecrypt = (x) => panelXor(Buffer.from(x, 'base64')).toString('utf8');

/** codigo do revendedor -> { success, message, dns: [{ title, url }] } (painel do app original) */
async function resolveReseller(code, opts = {}) {
  const payload = { app_device_id: String(opts.appDeviceId || ''), app_type: String(opts.appType || 'tv'), version: 'reseller_dns', id_user: String(code).trim() };
  const up = await fetch(PANEL_AUTH, { method: 'POST', headers: { 'User-Agent': 'smart-tv', 'Content-Type': 'application/json', Accept: '*/*' },
    body: JSON.stringify({ data: panelEncrypt(JSON.stringify(payload)) }), signal: AbortSignal.timeout(20000) });
  const text = await up.text();
  let obj = {};
  try { obj = JSON.parse(text); } catch (_) {}
  let out = null;
  if (obj && obj.data) { try { out = JSON.parse(panelDecrypt(obj.data)); } catch (_) {} }
  else if (obj && (obj.dns || obj.message || obj.success !== undefined)) out = obj;
  return out || { success: false, message: 'resposta inválida do painel (HTTP ' + up.status + ')', dns: [] };
}

async function handleReseller(req, res) {
  sendCors(res);
  let body = {};
  try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) {}
  const code = String(body.code || '').trim();
  if (!code) return json(res, 400, { success: false, message: 'código vazio' });
  const payload = { app_device_id: String(body.appDeviceId || ''), app_type: String(body.appType || 'tv'), version: 'reseller_dns', id_user: code };
  try {
    // o painel exige User-Agent "smart-tv"
    const up = await fetch(PANEL_AUTH, { method: 'POST', headers: { 'User-Agent': 'smart-tv', 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({ data: panelEncrypt(JSON.stringify(payload)) }) });
    const text = await up.text();
    let obj = {};
    try { obj = JSON.parse(text); } catch (_) {}
    let out = null;
    if (obj && obj.data) { try { out = JSON.parse(panelDecrypt(obj.data)); } catch (_) {} }
    else if (obj && (obj.dns || obj.message || obj.success !== undefined)) out = obj;
    if (!out) out = { success: false, message: 'resposta inválida do painel (HTTP ' + up.status + ')', dns: [] };
    json(res, 200, out);
  } catch (err) {
    json(res, 502, { success: false, message: 'falha ao contatar o painel: ' + String((err && err.message) || err), dns: [] });
  }
}

module.exports = { handleApiCall, handleStream, handleReseller, resolveReseller, rewriteHls, decodeProfile, setLocalBase };
