'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { start } = require('./helpers');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.3 Mobile/15E148 Safari/604.1';
const hex = (n) => { let s = n.toString(16); if (s.length % 2) s = '0' + s; return Buffer.from(s, 'hex'); };
const el = (id, ...parts) => { const b = Buffer.concat(parts.map((p) => (typeof p === 'number' ? hex(p) : Buffer.isBuffer(p) ? p : Buffer.from(p)))); const n = Buffer.alloc(8); n.writeUInt32BE(0x01000000, 0); n.writeUInt32BE(b.length, 4); return Buffer.concat([hex(id), n, b]); };

/** MKV minimo: 20 s, quadro-chave a cada 4 s, 5 quadros/s com B; codec de audio a escolher */
function mkv(audio = 'A_AAC') {
  const f64 = Buffer.alloc(8); f64.writeDoubleBE(20000);
  const rate = Buffer.alloc(8); rate.writeDoubleBE(48000);
  const info = el(0x1549a966, el(0x2ad7b1, 1000000), el(0x4489, f64));
  const tracks = el(0x1654ae6b, el(0xae, el(0xd7, 1), el(0x83, 1), el(0x86, 'V_MPEG4/ISO/AVC'), el(0x63a2, Buffer.from('014d401fffe1000467640000010004deadbeef', 'hex')), el(0xe0, el(0xb0, 640), el(0xba, 360))),
    el(0xae, el(0xd7, 2), el(0x83, 2), el(0x86, audio), el(0x63a2, Buffer.from([0x11, 0x90])), el(0xe1, el(0xb5, rate), el(0x9f, 2))));
  const block = (tr, rel, key, body) => { const h = Buffer.from([0x80 | tr, 0, 0, key ? 0x80 : 0]); h.writeInt16BE(rel, 1); return el(0xa3, h, body); };
  const parts = [info, tracks], cues = [];
  let pos = info.length + tracks.length;
  for (let k = 0; k < 5; k++) {
    const b = [el(0xe7, k * 4000)];
    for (let g = 0; g < 20; g++) { const i = g === 0 ? 0 : g % 3 === 1 ? Math.min(g + 2, 19) : g - 1; b.push(block(1, i * 200, g === 0, 'v' + k + '-' + i + ';')); b.push(block(2, g * 200, true, 'a' + k + '-' + g + ';')); }
    const c = el(0x1f43b675, ...b); parts.push(c); cues.push(el(0xbb, el(0xb3, k * 4000), el(0xb7, el(0xf7, 1), el(0xf1, pos)))); pos += c.length;
  }
  const seek = (p) => el(0x114d9b74, el(0x4dbb, el(0x53ab, hex(0x1c53bb6b)), el(0x53ac, (() => { const x = Buffer.alloc(4); x.writeUInt32BE(p); return x; })())));
  const n = seek(0).length;
  // as posicoes sao contadas do inicio do segmento, que comeca pelo SeekHead
  const shift = (c, k) => el(0xbb, el(0xb3, k * 4000), el(0xb7, el(0xf7, 1), el(0xf1, posOf[k] + n)));
  const posOf = []; let p = info.length + tracks.length; for (let k = 0; k < 5; k++) { posOf.push(p); p += parts[2 + k].length; }
  return Buffer.concat([el(0x1a45dfa3, el(0x4282, 'matroska')), el(0x18538067, seek(pos + n), ...parts, el(0x1c53bb6b, ...cues.map(shift)))]);
}

test('MKV vira HLS no iPhone, inclusive pelo proxy do PWA; nos outros segue como esta', async () => {
  const t = await start(({ dir, dataDir }) => {
    const lib = path.join(dir, 'm'); fs.mkdirSync(lib);
    fs.writeFileSync(path.join(lib, 'Bom (2020).mkv'), mkv()); fs.writeFileSync(path.join(lib, 'Dts (2021).mkv'), mkv('A_DTS')); fs.writeFileSync(path.join(lib, 'Ruim (2022).mkv'), Buffer.alloc(5000, 7));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ vodLibraries: [{ id: 'l', name: 'M', path: lib, kind: 'movies' }] }));
  });
  try {
    let list = [];
    for (let i = 0; i < 40 && !list.length; i++) { await new Promise((r) => setTimeout(r, 25)); list = await t.getJson('/vod/player_api.php?username=local&password=local&action=get_vod_streams'); }
    const url = (n) => '/vod/movie/local/local/' + list.find((x) => x.name.startsWith(n)).stream_id + '.mkv', H = { headers: { 'User-Agent': IPHONE } };
    const proxied = (u) => '/api/stream?u=' + encodeURIComponent(Buffer.from(u).toString('base64'));
    assert.equal((await t.get(url('Bom'), { headers: { 'User-Agent': 'Mozilla/5.0 (Windows) Chrome/140 Safari/537' } })).headers.get('content-type'), 'video/x-matroska');
    const pl = await t.get(proxied(t.base + url('Bom')), H);
    assert.match(pl.headers.get('content-type'), /mpegurl/);
    assert.match(pl.body, /#EXT-X-ENDLIST/);
    assert.deepEqual([...pl.body.matchAll(/EXTINF:([\d.]+)/g)].map((m) => +m[1]), [8, 8, 4]); // cortes a cada 6 s ou mais, em quadro-chave
    const init = await t.get(/URI="([^"]+)"/.exec(pl.body)[1]);
    assert.match(init.body, /ftyp.*moov.*avc1.*avcC.*mp4a.*esds/s);
    const segs = pl.body.split('\n').filter((l) => l.startsWith('/api/stream'));
    assert.equal(segs.length, 3);
    // os pacotes de todos os trechos, juntos, sao os do arquivo: nenhum falta nem repete
    const all = (await Promise.all(segs.map((s) => t.get(s)))).map((r) => r.body).join('');
    const v = all.match(/v\d-\d+;/g), a = all.match(/a\d-\d+;/g);
    assert.equal(v.length, 100); assert.equal(new Set(v).size, new Set(mkv().toString('latin1').match(/v\d-\d+;/g)).size);
    assert.equal(a.length, 100); assert.equal(new Set(a).size, 100);
    assert.equal((await t.get('/vod/hls/movie/' + /movie\/local\/local\/(\d+)/.exec(url('Bom'))[1] + '/99.m4s')).status, 404);
    const dts = await t.get(url('Dts'), H); assert.equal(dts.status, 415); assert.match(dts.body, /A_DTS/);
    assert.equal((await t.get(url('Ruim'), H)).status, 415);
  } finally { await t.stop(); }
});

test('capas que faltam: busca no TMDB, salva junto do video e acompanha renomear e excluir', async () => {
  let base = ''; const asked = [];
  const s = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x'); asked.push(u.pathname + '?' + (u.searchParams.get('query') || ''));
    if (u.pathname.startsWith('/img/')) { r.writeHead(200, { 'Content-Type': 'image/jpeg' }); return r.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(500, 1)])); }
    const tv = u.pathname.includes('/tv'), hit = /Matrix|Dark/.test(u.searchParams.get('query') || '');
    r.setHeader('Content-Type', 'application/json');
    if (u.pathname.startsWith('/3/search')) return r.end(JSON.stringify({ results: hit ? [tv ? { id: 2, name: 'Dark', first_air_date: '2017-01-01' } : { id: 1, title: 'Matrix', release_date: '1999-01-01' }] : [] }));
    r.end(JSON.stringify({ id: tv ? 2 : 1, title: 'x', overview: 'x', poster_path: '/p.jpg' }));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + s.address().port;
  const old = [process.env.TMDB_API_BASE, process.env.TMDB_IMG_BASE]; process.env.TMDB_API_BASE = base + '/3'; process.env.TMDB_IMG_BASE = base + '/img/';
  let lib;
  const t = await start(({ dir, dataDir }) => {
    lib = path.join(dir, 'm'); fs.mkdirSync(path.join(lib, 'Dark'), { recursive: true });
    for (const f of ['Matrix.1999.mkv', 'Desconhecido.2001.mkv', 'Dark/Dark.S01E01.mkv']) fs.writeFileSync(path.join(lib, f), 'x');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ tmdbApiKey: 'k', vodLibraries: [{ id: 'l', name: 'M', path: lib, kind: 'auto' }] }));
  });
  const wait = async (fn) => { for (let i = 0; i < 200; i++) { const r = await fn(); if (r) return r; await new Promise((k) => setTimeout(k, 25)); } throw new Error('tempo esgotado'); };
  try {
    const cat = () => t.getJson('/vod/player_api.php?username=local&password=local&action=get_vod_streams');
    const m = await wait(async () => (await cat()).find((x) => x.name === 'Matrix (1999)' && x.stream_icon));
    assert.equal((await fetch(m.stream_icon)).headers.get('content-type'), 'image/jpeg');
    assert.ok(fs.existsSync(path.join(lib, 'Matrix.1999.jpg'))); assert.ok(fs.existsSync(path.join(lib, 'Dark', 'poster.jpg')));
    const n = asked.filter((x) => x.includes('Desconhecido')).length;
    const r = await fetch(t.base + '/admin/api/setup', { method: 'POST', body: '{"password":"segredo1"}' }), H = { Cookie: r.headers.get('set-cookie').split(';')[0] };
    await t.post('/admin/api/files/rename', { library: 'l', path: 'Matrix.1999.mkv', name: 'Matrix Um (1999)' }, H);
    assert.ok(fs.existsSync(path.join(lib, 'Matrix Um (1999).jpg')));
    await t.post('/admin/api/files/delete', { library: 'l', path: 'Matrix Um (1999).mkv' }, H);
    assert.deepEqual(fs.readdirSync(lib).sort(), ['Dark', 'Desconhecido.2001.mkv']);
    await new Promise((k) => setTimeout(k, 200));
    assert.equal(asked.filter((x) => x.includes('Desconhecido')).length, n); // nao insiste no que nao achou
  } finally { await t.stop(); s.close(); ['TMDB_API_BASE', 'TMDB_IMG_BASE'].forEach((k, i) => { if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i]; }); }
});
