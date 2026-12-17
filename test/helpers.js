'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createServer } = require('../src/server');

/** servidor numa pasta temporaria e porta livre (nunca a 8787 de producao) */
async function start(prepare) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-test-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  if (prepare) prepare({ dir, dataDir });
  const app = createServer({ dataDir, publicDir: path.join(dir, 'public'), port: 0, host: '127.0.0.1', mdns: false });
  const port = await new Promise((r) => app.listen(r));
  const base = 'http://127.0.0.1:' + port;
  const get = async (p, opts) => { const r = await fetch(base + p, opts); return { status: r.status, headers: r.headers, body: await r.text() }; };
  const getJson = async (p, opts) => JSON.parse((await get(p, opts)).body);
  const post = (p, body, headers) => getJson(p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
  return { app, base, dir, dataDir, get, getJson, post, stop: () => new Promise((r) => app.close(r)) };
}

/** servidor HTTP de mentira (lista M3U, guia XMLTV) */
async function upstream(routes) {
  const s = http.createServer((req, res) => {
    const h = routes[req.url.split('?')[0]];
    if (!h) { res.writeHead(404); return res.end(); }
    const [type, body] = typeof h === 'function' ? h(req) : h;
    res.writeHead(200, { 'Content-Type': type }); res.end(body);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + s.address().port, close: () => new Promise((r) => s.close(r)) };
}

module.exports = { start, upstream };
