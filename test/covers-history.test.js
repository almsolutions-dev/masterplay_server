'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { start } = require('./helpers');

test('historico e listas recebem a capa local que chegou depois', async () => {
  const t = await start(({ dir, dataDir }) => {
    const lib = path.join(dir, 'm'); fs.mkdirSync(path.join(lib, 'Dark'), { recursive: true });
    for (const f of ['Matrix (1999).mkv', 'Matrix (1999).jpg', 'Sem (2001).mkv', 'Dark/Dark.S01E01.mkv', 'Dark/poster.jpg']) fs.writeFileSync(path.join(lib, f), 'x');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ vodLibraries: [{ id: 'l', name: 'M', path: lib, kind: 'auto' }] }));
  });
  try {
    const q = '/vod/player_api.php?username=local&password=local&action=';
    let films = [];
    for (let i = 0; i < 80 && !films.length; i++) { await new Promise((r) => setTimeout(r, 25)); films = await t.getJson(q + 'get_vod_streams'); }
    const id = (n) => films.find((f) => f.name.startsWith(n)).stream_id, show = (await t.getJson(q + 'get_series'))[0].series_id;
    const L = 'http://192.168.0.9:8787/vod';
    await t.post('/api/account', { id: 'c', sources: [{ id: 'loc', serverUrl: L + '/' }, { id: 'ext', serverUrl: 'http://exemplo.com:80' }] });
    const w = (item) => t.post('/api/watch', { id: 'c', profile: 'p', item });
    const m = id('Matrix');
    await w({ id: 'a', kind: 'movie', streamId: 'loc~' + m, icon: '', pos: 9 });
    await w({ id: 'b', kind: 'series', streamId: '', seriesId: 'loc~' + show, icon: '' });
    await w({ id: 'c', kind: 'movie', streamId: 'ext~' + m, icon: '' });
    await w({ id: 'd', kind: 'movie', streamId: 'loc~' + m, icon: 'http://x/minha.jpg' });
    await w({ id: 'e', kind: 'movie', streamId: 'loc~' + id('Sem'), icon: '' });
    await w({ id: 'f', kind: 'movie', streamId: String(m), icon: '' });
    const { items } = await t.getJson('/api/watch?id=c&profile=p');
    assert.deepEqual(Object.values(items).map((x) => x.icon), [L + '/art/' + m, L + '/art/' + show, '', 'http://x/minha.jpg', '', '']);
    assert.equal(items.a.pos, 9);
    await t.post('/api/prefs', { id: 'c', profile: 'p', key: 'lists', value: [{ id: 'z', name: 'Z', items: [{ kind: 'movies', id: 'loc~' + m, icon: '' }] }] });
    assert.equal((await t.getJson('/api/prefs?id=c&profile=p')).lists[0].items[0].icon, L + '/art/' + m);
    assert.deepEqual(await t.getJson('/api/watch?id=nada&profile=p'), { items: {} });
  } finally { await t.stop(); }
});
