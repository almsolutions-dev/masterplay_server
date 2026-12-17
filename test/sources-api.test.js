'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { start, upstream } = require('./helpers');

const LIST = '#EXTM3U\n#EXTINF:-1 group-title="A",Canal\nhttp://x/1.ts\n#EXTINF:-1 group-title="F",Filme\nhttp://x/movie/u/p/2.mp4\n';

test('fontes pelo PWA: casa antiga ganha a "main", adiciona, edita, testa e remove', async () => {
  const up = await upstream({
    '/lista.m3u': ['audio/x-mpegurl', LIST],
    '/player_api.php': (req) => {
      const ok = req.url.includes('username=u2&password=p2');
      return ['application/json', JSON.stringify(ok ? { user_info: { auth: 1, status: 'Active', exp_date: '1893456000', max_connections: '2' } } : { user_info: { auth: 0 } })];
    },
  });
  const t = await start();
  try {
    await t.post('/api/account', { id: 'h', credentials: { serverUrl: up.url, username: 'u', password: 'p' } });
    let r = await t.post('/api/sources', { house: 'h', op: 'list' });
    assert.deepEqual(r.sources.map((s) => [s.id, s.main]), [['main', true]]);
    // fonte gravada sem "enabled" (como o app guarda as antigas) conta como ligada
    await t.post('/api/account', { id: 'h2', sources: [{ id: 'x', type: 'M3U', url: 'http://l' }] });
    assert.equal((await t.post('/api/sources', { house: 'h2', op: 'list' })).sources[0].enabled, true);

    // testar antes de salvar
    r = await t.post('/api/sources', { house: 'h', op: 'test', source: { kind: 'M3U', url: up.url + '/lista.m3u' } });
    assert.equal(r.ok, true);
    assert.match(r.message, /1 canais, 1 filmes/);
    r = await t.post('/api/sources', { house: 'h', op: 'test', source: { kind: 'XTREAM', server: up.url, username: 'u2', password: 'errada' } });
    assert.match(r.error, /recusados/);
    r = await t.post('/api/sources', { house: 'h', op: 'test', source: { kind: 'XTREAM', server: up.url, username: 'u2', password: 'p2' } });
    assert.match(r.message, /Conta ativa .* 2 tela/);

    // salvar: a "main" e criada junto (o app Android precisa dela)
    r = await t.post('/api/sources', { house: 'h', op: 'save', source: { kind: 'M3U', name: 'Lista', url: up.url + '/lista.m3u' } });
    const m = r.source;
    assert.equal(m.type, 'M3U');
    assert.deepEqual(r.sources.map((s) => s.id), ['main', m.id]);
    const acc = await t.getJson('/api/account?id=h');
    assert.equal(acc.sources[0].legacyIds, true);
    assert.equal(acc.sources[0].username, 'u');
    assert.equal(acc.sources[1].url, up.url + '/lista.m3u');
    // o adaptador ja abre a fonte nova
    const cats = await t.getJson('/src/h/' + m.id + '/player_api.php?username=x&password=x&action=get_live_categories');
    assert.equal(cats[0].category_name, 'A');

    // editar: desligar e renomear
    r = await t.post('/api/sources', { house: 'h', op: 'save', source: { id: m.id, kind: 'M3U', name: 'Outra', url: up.url + '/lista.m3u', enabled: false } });
    assert.equal(r.source.name, 'Outra');
    assert.equal(r.source.enabled, false);
    assert.equal(r.source.createdAt, m.createdAt);

    // a conta principal nao troca de credenciais nem sai
    r = await t.post('/api/sources', { house: 'h', op: 'save', source: { id: 'main', kind: 'XTREAM', name: 'Casa', server: 'http://outro', username: 'zzz', password: 'zzz' } });
    assert.equal(r.source.username, 'u');
    assert.equal(r.source.name, 'Casa');
    r = await t.post('/api/sources', { house: 'h', op: 'remove', id: 'main' });
    assert.match(r.error, /não pode ser removida/);

    // Stalker: MAC validado
    r = await t.post('/api/sources', { house: 'h', op: 'save', source: { kind: 'STALKER', portal: 'http://portal', mac: '12:34' } });
    assert.match(r.error, /MAC inválido/);

    r = await t.post('/api/sources', { house: 'h', op: 'remove', id: m.id });
    assert.deepEqual(r.sources.map((s) => s.id), ['main']);
  } finally { await t.stop(); await up.close(); }
});

test('fontes pelo painel exigem login', async () => {
  const t = await start();
  try {
    await t.post('/api/account', { id: 'h', credentials: { serverUrl: 'http://x', username: 'u', password: 'p' } });
    const r = await fetch(t.base + '/admin/api/house/sources', { method: 'POST', body: JSON.stringify({ id: 'h', op: 'list' }) });
    assert.equal(r.status, 401);
    const s = await fetch(t.base + '/admin/api/setup', { method: 'POST', body: JSON.stringify({ password: 'segredo1' }) });
    const H = { Cookie: s.headers.get('set-cookie').split(';')[0] };
    const l = await t.post('/admin/api/house/sources', { id: 'h', op: 'save', source: { kind: 'LOCAL' } }, H);
    assert.equal(l.source.localServer, true);
    assert.match(l.source.serverUrl, /^http:\/\/[\d.]+:\d+\/vod$/);
  } finally { await t.stop(); }
});
