'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { start } = require('./helpers');
const { createDownloads, fileName } = require('../src/downloads');
const { safeName } = require('../src/disk');

const DATA = crypto.randomBytes(400000);
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end;) { const r = await fn(); if (r) return r; await new Promise((k) => setTimeout(k, 50)); } throw new Error('tempo esgotado'); };

/** site de mentira: Range, link que e pagina e um que trava no meio na primeira vez */
async function site() {
  const seen = []; let cut = true;
  const s = http.createServer((req, res) => {
    seen.push([req.url, req.headers.range || '']);
    if (req.url === '/pagina') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>'); }
    if (req.url === '/cd') { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="../../fora.mp4"' }); return res.end('abc'); }
    const m = /^bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const a = m ? +m[1] : 0, b = m && m[2] ? +m[2] : DATA.length - 1;
    const h = { 'Content-Type': 'video/x-matroska', ETag: '"v1"', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 };
    if (m) h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + DATA.length;
    res.writeHead(m ? 206 : 200, h);
    if (req.url === '/trava.mkv' && cut) { cut = false; return res.write(DATA.subarray(0, 150000)); }
    res.end(DATA.subarray(a, b + 1));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + s.address().port, seen, close: () => { s.closeAllConnections(); return new Promise((r) => s.close(r)); } };
}
async function panel() {
  const t = await start();
  const r = await fetch(t.base + '/admin/api/setup', { method: 'POST', body: '{"password":"segredo1"}' });
  const H = { Cookie: r.headers.get('set-cookie').split(';')[0] };
  return Object.assign(t, { H, a: (p) => t.getJson('/admin/api/' + p, { headers: H }), p: (p, b) => t.post('/admin/api/' + p, b, H),
    job: async (id) => (await t.getJson('/admin/api/downloads', { headers: H })).downloads.find((d) => d.id === id) });
}

test('nomes de arquivo seguros', () => {
  assert.equal(safeName('../../etc/passwd'), 'etc passwd');
  assert.equal(safeName('..'), '');
  assert.equal(safeName('CON.mkv'), '_CON.mkv');
  assert.ok(Buffer.byteLength(safeName('ç'.repeat(300) + '.mkv')) <= 180);
  assert.equal(fileName("attachment; filename*=UTF-8''Cora%C3%A7%C3%A3o.mkv", 'http://x/y', ''), 'Coração.mkv');
  assert.equal(fileName('', 'http://x/a/Filme%202020?t=1', 'video/mp4'), 'Filme 2020.mp4');
});

test('criar pasta, espaco em disco, link direto, renomear e excluir', async () => {
  const t = await panel(), s = await site();
  try {
    for (const p of ['disk', 'files', 'downloads']) assert.equal((await t.get('/admin/api/' + p)).status, 401);
    const { library: lib } = await t.p('vod/folder', { name: 'Filmes', kind: 'movies' });
    assert.equal(lib.path, path.join(t.dataDir, 'midia', 'Filmes'));
    assert.ok(fs.statSync(lib.path).isDirectory());
    assert.ok((await t.p('vod/folder', { name: 'Filmes' })).error);
    assert.ok((await t.p('vod/folder', { name: '../x' })).error);
    assert.ok((await t.p('vod/folder', { name: 'x', parent: lib.path })).error);
    assert.ok((await t.p('vod/folder', { name: 'x', parent: path.join(t.dir, 'nao-existe') })).error);
    const vol = (await t.a('disk')).volumes;
    assert.equal(vol.length, 1);
    assert.ok(vol[0].free > 0 && vol[0].total >= vol[0].free);
    assert.equal(vol[0].uses.length, 2);

    assert.ok((await t.p('downloads', { library: lib.id, url: 'file:///etc/passwd' })).error);
    const { id } = await t.p('downloads', { library: lib.id, url: s.url + '/x.mkv', name: 'Matrix (1999)' });
    await until(async () => (await t.job(id)).status === 'done');
    assert.deepEqual(fs.readFileSync(path.join(lib.path, 'Matrix (1999).mkv')), DATA);
    assert.deepEqual(fs.readdirSync(lib.path), ['Matrix (1999).mkv']);
    const cat = () => t.getJson('/vod/player_api.php?username=local&password=local&action=get_vod_streams');
    await until(async () => (await cat()).some((m) => m.name === 'Matrix (1999)'));

    const bad = await t.p('downloads', { library: lib.id, url: s.url + '/pagina' });
    assert.match((await until(async () => { const j = await t.job(bad.id); return j.status === 'error' && j; })).error, /página/);
    const cd = await t.p('downloads', { library: lib.id, url: s.url + '/cd', folder: '../sub' });
    await until(async () => (await t.job(cd.id)).status === 'done');
    assert.ok(fs.existsSync(path.join(lib.path, 'sub', 'fora.mp4')));

    // a pasta de um download inacabado (o que falhou) nao aparece
    assert.deepEqual((await t.a('files?library=' + lib.id)).entries.map((e) => e.name), ['sub', 'Matrix (1999).mkv']);
    assert.equal((await t.p('files/rename', { library: lib.id, path: 'Matrix (1999).mkv', name: 'Matrix 2 (2003)' })).name, 'Matrix 2 (2003).mkv');
    await until(async () => (await cat()).some((m) => m.name === 'Matrix 2 (2003)'));
    assert.ok((await t.p('files/rename', { library: lib.id, path: 'sub', name: '../fora' })).error);
    fs.writeFileSync(path.join(t.dir, 'segredo.txt'), 'x');
    fs.symlinkSync(t.dir, path.join(lib.path, 'atalho'));
    for (const p of ['', '.', '..', '../../db.json', 'sub/../..', 'atalho/segredo.txt', '.masterplay-' + bad.id]) assert.ok((await t.p('files/delete', { library: lib.id, path: p })).error, p);
    assert.ok((await t.a('files?library=' + lib.id + '&path=atalho')).error);
    assert.ok(fs.existsSync(path.join(t.dir, 'segredo.txt')));
    assert.ok((await t.p('files/delete', { library: lib.id, path: 'sub' })).ok);
    assert.ok(!fs.existsSync(path.join(lib.path, 'sub')));
  } finally { await t.stop(); await s.close(); }
});

test('pausar, reiniciar o servidor e continuar de onde parou', async () => {
  const s = await site();
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mps-dl-'));
  const lib = path.join(dir, 'lib'); fs.mkdirSync(lib);
  const make = (freeSpace) => createDownloads({ dataDir: dir, config: { read: () => ({ vodLibraries: [{ id: 'l', path: lib }] }) }, vod: { rescan() {} }, freeSpace });
  let d = make();
  try {
    const [, { id }] = await d.add({ library: 'l', url: s.url + '/trava.mkv' });
    const job = async () => (await d.status()).downloads[0];
    await until(async () => (await job()).done === 150000);
    assert.ok(d.uses(lib));
    await d.action({ id, op: 'pause' });
    assert.equal((await job()).status, 'paused');
    await d.close(); d = make();
    assert.equal((await job()).status, 'paused');
    await d.action({ id, op: 'resume' });
    await until(async () => (await job()).status === 'done');
    assert.deepEqual(fs.readFileSync(path.join(lib, 'trava.mkv')), DATA);
    assert.deepEqual(s.seen.at(-1), ['/trava.mkv', 'bytes=150000-']);
    await d.close(); d = make(async () => 100e6);
    await d.add({ library: 'l', url: s.url + '/y.mkv' });
    const j = await until(async () => { const x = await job(); return x.status === 'error' && x; });
    assert.match(j.error, /espaço insuficiente/);
    await d.action({ id: j.id, op: 'remove' });
    assert.deepEqual(fs.readdirSync(lib), ['trava.mkv']);
    await d.close(); d = make();
    assert.equal((await d.status()).downloads.length, 1); // o removido nao volta depois de reiniciar
  } finally { await d.close(); await s.close(); }
});

test('pausar e continuar varias vezes seguidas nao corrompe o arquivo', async () => {
  // 6 MB em pedacos pequenos, para as pausas cairem no meio de gravacoes
  const big = crypto.randomBytes(6e6);
  const s = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-/.exec(req.headers.range || ''); let a = m ? +m[1] : 0;
    res.writeHead(m ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp4', ETag: '"b"', 'Content-Length': big.length - a }, m ? { 'Content-Range': 'bytes ' + a + '-' + (big.length - 1) + '/' + big.length } : {}));
    const iv = setInterval(() => { if (a >= big.length) { clearInterval(iv); return res.end(); } res.write(big.subarray(a, a + 100000)); a += 100000; }, 4);
    res.on('close', () => clearInterval(iv));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mps-dl-')), lib = path.join(dir, 'lib'); fs.mkdirSync(lib);
  const d = createDownloads({ dataDir: dir, config: { read: () => ({ vodLibraries: [{ id: 'l', path: lib }] }) }, vod: { rescan() {} } });
  try {
    const [, { id }] = await d.add({ library: 'l', url: 'http://127.0.0.1:' + s.address().port + '/g.mp4' });
    const job = async () => (await d.status()).downloads[0];
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 17 + i));
      await d.action({ id, op: 'pause' });
      const j = await job();
      if (j.status === 'done') break;
      const part = path.join(lib, '.masterplay-' + id, 'arquivo.part');
      if (fs.existsSync(part)) assert.equal(fs.statSync(part).size, j.done);
      await d.action({ id, op: 'resume' });
    }
    await until(async () => (await job()).status === 'done');
    assert.ok(fs.readFileSync(path.join(lib, 'g.mp4')).equals(big));
  } finally { await d.close(); s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

test('falhas explicadas: disco, site e banco que nao grava', async () => {
  const { explain, createHealth, probe } = require('../src/problems');
  const { createStore } = require('../src/store');
  assert.match(explain(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })).text, /não foi encontrado/);
  assert.match(explain({ http: 403, message: 'HTTP 403' }).hint, /link novo/);
  const s = http.createServer((q, r) => { if (q.url === '/some.mkv') { r.writeHead(404); return r.end(); } r.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 10 }); r.write('abc'); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mps-dl-')), lib = path.join(dir, 'lib'); fs.mkdirSync(lib);
  let broken = Object.assign(new Error('read-only file system'), { code: 'EROFS' });
  const config = { read: () => ({ vodLibraries: [{ id: 'l', path: lib }] }) };
  const d = createDownloads({ dataDir: dir, config, vod: { rescan() {} }, test: async () => broken });
  const h = createHealth({ dataDir: dir, config, test: async () => broken });
  try {
    const url = 'http://127.0.0.1:' + s.address().port;
    // o site responde 404: a culpa nao e do disco
    await d.add({ library: 'l', url: url + '/some.mkv' });
    const a = await until(async () => { const j = (await d.status()).downloads[0]; return j.status === 'error' && j; });
    assert.match(a.error, /não existe mais/); assert.ok(a.hint); assert.match(a.detail, /404/);
    const p = (await h.report()).problems;
    assert.equal(p[0].level, 'err'); assert.match(p[0].text, /bloqueado para gravação/); assert.match(p[0].hint, /Proxmox/);
    broken = null; await h.check();
    assert.equal((await h.report()).problems.some((x) => x.level === 'err'), false);
    assert.equal(await probe(dir), null);
    assert.equal((await probe(path.join(dir, 'nao-existe'))).code, 'ENOENT');
    // gravacao do banco falha uma vez: a mudanca continua pendente e entra na proxima
    const st = createStore(path.join(dir, 'd')); st.account('x').updatedAt = 7;
    fs.writeFileSync(path.join(dir, 'd'), ''); st.save(); st.flush();
    fs.unlinkSync(path.join(dir, 'd')); st.flush();
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'd', 'db.json'), 'utf8')).accounts.x.updatedAt, 7);
  } finally { h.close(); await d.close(); s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

test('torrent: aria2 que nao inicia vira erro com orientacao', async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mps-dl-')), lib = path.join(dir, 'lib'); fs.mkdirSync(lib);
  const fake = path.join(dir, 'aria2c'); // responde a versao e nunca inicia
  fs.writeFileSync(fake, '#!/bin/sh\n[ "$1" = --version ] && echo "aria2 falso" && exit 0\nexit 1\n', { mode: 0o755 });
  const old = process.env.MASTERPLAY_ARIA2; process.env.MASTERPLAY_ARIA2 = fake;
  const d = createDownloads({ dataDir: dir, config: { read: () => ({ vodLibraries: [{ id: 'l', path: lib }] }) }, vod: { rescan() {} } });
  if (old === undefined) delete process.env.MASTERPLAY_ARIA2; else process.env.MASTERPLAY_ARIA2 = old;
  try {
    await d.add({ library: 'l', url: 'magnet:?xt=urn:btih:' + 'a'.repeat(40) });
    const j = await until(async () => { const x = (await d.status()).downloads[0]; return x.status === 'error' && x; });
    assert.match(j.error, /aria2.* não iniciou/); assert.ok(j.hint);
  } finally { await d.close(); }
});

let aria = true;
try { execFileSync(process.env.MASTERPLAY_ARIA2 || 'aria2c', ['--version'], { stdio: 'ignore' }); } catch (_) { aria = false; }
test('torrent pelo arquivo .torrent (via aria2c)', { skip: !aria && 'aria2c não instalado' }, async () => {
  const t = await panel(), s = await site();
  try {
    const { library: lib } = await t.p('vod/folder', { name: 'Series' });
    // o torrent aponta para o site de mentira (webseed): nao depende de outros pares
    const pieces = []; for (let i = 0; i < DATA.length; i += 65536) pieces.push(crypto.createHash('sha1').update(DATA.subarray(i, i + 65536)).digest());
    const str = (x) => Buffer.concat([Buffer.from(Buffer.byteLength(x) + ':'), Buffer.from(x)]);
    const num = (n) => Buffer.from('i' + n + 'e');
    const tor = Buffer.concat([Buffer.from('d'), str('info'), Buffer.from('d'), str('length'), num(DATA.length), str('name'), str('Dark.S01E01.mkv'), str('piece length'), num(65536), str('pieces'), str(Buffer.concat(pieces)),
      Buffer.from('e'), str('url-list'), str(s.url + '/Dark.S01E01.mkv'), Buffer.from('e')]);
    const { id, error } = await t.p('downloads', { library: lib.id, folder: 'Dark', torrent: tor.toString('base64'), torrentName: 'dark' });
    assert.equal(error, undefined);
    const j = await until(async () => { const x = await t.job(id); return ['done', 'error'].includes(x.status) && x; }, 40000);
    assert.equal(j.error, '');
    assert.equal(j.name, 'Dark.S01E01.mkv');
    assert.deepEqual(fs.readFileSync(path.join(lib.path, 'Dark', 'Dark.S01E01.mkv')), DATA);
    assert.deepEqual(fs.readdirSync(path.join(lib.path, 'Dark')), ['Dark.S01E01.mkv']);
  } finally { await t.stop(); await s.close(); }
});
