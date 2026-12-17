'use strict';
// Utilidades HTTP compartilhadas (sem dependencias).

function sendCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
}

function json(res, code, obj, extra) {
  if (res.headersSent) return;
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {}));
  res.end(JSON.stringify(obj));
}

function readBody(req, max = 1e6) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > max) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

async function readJson(req, max) {
  try { return JSON.parse((await readBody(req, max)) || '{}') || {}; } catch (_) { return null; }
}

function b64urlDecode(s) {
  if (!s) return '';
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}

/** FNV-1a 32 bits: ids numericos estaveis (clientes Xtream esperam numeros) */
function fnv32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % 2000000000 + 1;
}

/** remove acentos, caixa e pontuacao (comparar nomes de canais/titulos) */
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8', '.srt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.wmv': 'video/x-ms-wmv',
};

/** responde um arquivo do disco com suporte a Range (video) */
function sendFile(req, res, fs, file, stat, type, extraHeaders) {
  const size = stat.size;
  const base = Object.assign({ 'Content-Type': type, 'Accept-Ranges': 'bytes' }, extraHeaders || {});
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let a = m[1] ? +m[1] : size - +m[2];
    const b = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (a < 0) a = 0;
    if (a >= size || a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    res.writeHead(206, Object.assign(base, { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size, 'Content-Length': b - a + 1 }));
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(file, { start: a, end: b });
    res.on('close', () => s.destroy());
    return s.pipe(res);
  }
  res.writeHead(200, Object.assign(base, { 'Content-Length': size }));
  if (req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(file);
  res.on('close', () => s.destroy());
  return s.pipe(res);
}

module.exports = { sendCors, json, readBody, readJson, b64urlDecode, fnv32, norm, MIME, sendFile };
