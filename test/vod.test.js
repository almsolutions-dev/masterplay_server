'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { start } = require('./helpers');
const { titleYear } = require('../src/vod');

test('nome e ano a partir do arquivo', () => {
  assert.deepEqual(titleYear('Matrix.1999.1080p.BluRay.x264'), { title: 'Matrix', year: '1999' });
  assert.deepEqual(titleYear('Toy_Story_4_2019_WEB-DL'), { title: 'Toy Story 4', year: '2019' });
});

test('biblioteca local: filmes, series, capa e Range', async () => {
  let lib;
  const t = await start(({ dir, dataDir }) => {
    lib = path.join(dir, 'midia');
    fs.mkdirSync(path.join(lib, 'Matrix (1999)'), { recursive: true });
    fs.writeFileSync(path.join(lib, 'Matrix (1999)', 'Matrix.1999.1080p.mkv'), Buffer.alloc(5000, 7));
    fs.writeFileSync(path.join(lib, 'Matrix (1999)', 'poster.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    fs.mkdirSync(path.join(lib, 'Dark', 'Season 1'), { recursive: true });
    fs.writeFileSync(path.join(lib, 'Dark', 'Season 1', 'Dark.S01E02.mp4'), Buffer.alloc(10));
    fs.writeFileSync(path.join(lib, 'Dark', 'Season 1', 'Dark.S01E01.mp4'), Buffer.alloc(10));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ vodLibraries: [{ id: 'l1', name: 'Minha mídia', path: lib, kind: 'auto' }] }));
  });
  try {
    const base = '/vod/player_api.php?username=local&password=local';
    let movies = [];
    for (let i = 0; i < 40 && !movies.length; i++) { await new Promise((r) => setTimeout(r, 25)); movies = await t.getJson(base + '&action=get_vod_streams'); }
    assert.equal(movies.length, 1);
    assert.equal(movies[0].name, 'Matrix (1999)');
    assert.match(movies[0].stream_icon, /^http:\/\/127\.0\.0\.1:\d+\/vod\/art\/\d+$/);
    const series = await t.getJson(base + '&action=get_series');
    assert.equal(series[0].name, 'Dark');
    const info = await t.getJson(base + '&action=get_series_info&series_id=' + series[0].series_id);
    assert.deepEqual(info.episodes['1'].map((e) => e.episode_num), [1, 2]);

    const r = await fetch(t.base + '/vod/movie/local/local/' + movies[0].stream_id + '.mkv', { headers: { Range: 'bytes=100-199' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 100-199/5000');
    assert.equal((await r.arrayBuffer()).byteLength, 100);
    const art = await fetch(movies[0].stream_icon);
    assert.equal(art.headers.get('content-type'), 'image/jpeg');
  } finally { await t.stop(); }
});
