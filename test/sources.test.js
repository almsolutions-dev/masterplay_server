'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { start, upstream } = require('./helpers');
const m3u = require('../src/sources/m3u');

const LIST = '#EXTM3U url-tvg="{{EPG}}"\n' +
  '#EXTINF:-1 tvg-id="um.br" tvg-logo="http://l/1.png" group-title="Abertos",Canal Um HD\nhttp://cdn.example/live/1.ts\n' +
  '#EXTINF:-1 group-title="Abertos",BR: Canal Dois\nhttp://cdn.example/live/2.m3u8?token=abc\n' +
  '#EXTINF:-1 group-title="Filmes",Matrix (1999)\nhttp://cdn.example/movie/u/p/10.mkv\n' +
  '#EXTINF:-1 group-title="Séries",Show S01E01\nhttp://cdn.example/series/u/p/20.mp4\n' +
  '#EXTINF:-1 group-title="Séries",Show S01E02\nhttp://cdn.example/series/u/p/21.mp4\n';

const now = new Date();
const fmt = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const XML = '<?xml version="1.0"?><tv><channel id="um.br"><display-name>Canal Um</display-name></channel>' +
  '<channel id="dois"><display-name>Canal Dois</display-name></channel>' +
  `<programme start="${fmt(new Date(now - 30 * 60e3))}" stop="${fmt(new Date(+now + 30 * 60e3))}" channel="um.br"><title>Jornal</title><desc>Notícias &amp; tempo</desc></programme>` +
  `<programme start="${fmt(new Date(now - 10 * 60e3))}" stop="${fmt(new Date(+now + 50 * 60e3))}" channel="dois"><title>Novela</title></programme></tv>`;

test('parser M3U: nome com virgula, grupo, series e headers', () => {
  const r = m3u.parse('#EXTM3U\n#EXTINF:-1 group-title="A, B",Canal, HD\nhttp://x/1.ts|User-Agent=VLC\n#EXTINF:-1,Sem URL\n#EXTINF:-1,Ok\nhttp://x/2.ts\n');
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0].name, 'Canal, HD');
  assert.equal(r.entries[0].group, 'A, B');
  assert.equal(r.entries[0].headers['User-Agent'], 'VLC');
  assert.equal(r.skipped, 1);
});

test('lista M3U vira API Xtream para o PWA, com guia', async () => {
  const up = await upstream({ '/lista.m3u': (req) => ['audio/x-mpegurl', LIST.replace('{{EPG}}', 'http://' + req.headers.host + '/guia.xml.gz')],
    '/guia.xml.gz': ['application/gzip', zlib.gzipSync(XML)] });
  const t = await start();
  try {
    await t.post('/api/account', { id: 'h1', sources: [{ id: 's1', type: 'M3U', name: 'Lista', url: up.url + '/lista.m3u' }] });
    const base = '/src/h1/s1/player_api.php?username=x&password=y';
    const info = await t.getJson(base);
    assert.equal(info.user_info.auth, 1);
    const lc = await t.getJson(base + '&action=get_live_categories');
    assert.equal(lc[0].category_name, 'Abertos');
    const ls = await t.getJson(base + '&action=get_live_streams&category_id=' + lc[0].category_id);
    assert.equal(ls.length, 2);
    assert.equal(ls[0].epg_channel_id, 'um.br');
    const vod = await t.getJson(base + '&action=get_vod_streams');
    assert.equal(vod[0].container_extension, 'mkv');
    const series = await t.getJson(base + '&action=get_series');
    assert.equal(series[0].name, 'Show');
    const si = await t.getJson(base + '&action=get_series_info&series_id=' + series[0].series_id);
    assert.equal(si.episodes['1'].length, 2);

    // stream: redireciona para a URL original
    const r = await fetch(t.base + '/src/h1/s1/live/x/y/' + ls[1].stream_id + '.m3u8', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'http://cdn.example/live/2.m3u8?token=abc');

    assert.equal(ls[0].container_extension, 'ts');
    assert.equal(ls[1].container_extension, 'm3u8');
    // o PWA manda o caminho /src pelo proxy de stream: o servidor resolve e segue o redirecionamento
    const viaProxy = await t.get('/api/stream?u=' + encodeURIComponent(Buffer.from('/src/h1/s1/live/x/y/999.ts').toString('base64')));
    assert.equal(viaProxy.status, 404);

    // get.php reconstroi a lista
    const m = await t.get('/src/h1/s1/get.php?username=x&password=y');
    assert.match(m.body, /#EXTINF:-1 tvg-id="um.br"/);

    // guia: primeiro pedido dispara o download; depois responde por tvg-id e pelo nome
    const ask = () => t.post('/api/epg', { house: 'h1', source: 's1', channels: [{ id: ls[0].stream_id, epg: 'um.br', name: 'Canal Um HD' }, { id: ls[1].stream_id, epg: '', name: 'BR: Canal Dois' }] });
    let e = await ask();
    for (let i = 0; i < 50 && e.status !== 'ok'; i++) { await new Promise((r) => setTimeout(r, 50)); e = await ask(); }
    assert.equal(e.status, 'ok');
    assert.equal(e.items[ls[0].stream_id][0].title, 'Jornal');
    assert.equal(e.items[ls[0].stream_id][0].desc, 'Notícias & tempo');
    assert.equal(e.items[ls[1].stream_id][0].title, 'Novela');

    // casa criada so pelo PWA: a conta principal serve de fonte "main" para o guia
    await t.post('/api/account', { id: 'h2', credentials: { serverUrl: up.url, username: 'u', password: 'p' } });
    const g = await t.post('/api/epg', { house: 'h2', source: 'main', channels: [] });
    assert.notEqual(g.message, 'fonte não encontrada');
  } finally { await t.stop(); await up.close(); }
});

test('fonte inexistente responde 404', async () => {
  const t = await start();
  try { assert.equal((await t.get('/src/nada/nada/player_api.php')).status, 404); } finally { await t.stop(); }
});
