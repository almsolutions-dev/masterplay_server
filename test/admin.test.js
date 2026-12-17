'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { start } = require('./helpers');

test('painel: primeira senha, login, chaves e identidade do aparelho', async () => {
  const t = await start();
  try {
    assert.equal((await t.getJson('/admin/api/state')).setup, true);
    assert.equal((await t.get('/admin/api/overview')).status, 401);
    const r = await fetch(t.base + '/admin/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'segredo1' }) });
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const H = { Cookie: cookie };
    assert.equal((await t.getJson('/admin/api/state', { headers: H })).logged, true);
    // segunda tentativa de "primeira senha" e recusada
    assert.equal((await fetch(t.base + '/admin/api/setup', { method: 'POST', body: '{"password":"outra123"}' })).status, 409);

    const k = await t.post('/admin/api/keys', { tmdbApiKey: 'abcdef123456' }, H);
    assert.equal(k.tmdbApiKey.set, true);
    assert.equal(k.tmdbApiKey.hint, '…3456');
    assert.equal((await t.getJson('/api/config')).tmdbApiKey, 'abcdef123456');

    await t.post('/api/account', { id: 'h', profiles: [{ id: 'p', name: 'Ana', pinLocked: true }], parental: { pinHash: 'x', salt: 'y', updatedAt: 1 } });
    await t.post('/admin/api/house/device', { id: 'h', device: { userAgent: 'TV/1', extraHeaders: [{ k: 'X-A', v: '1' }], liveExt: 'ts', sendIdHeaders: false } }, H);
    const acc = await t.getJson('/api/account?id=h');
    assert.equal(acc.device.userAgent, 'TV/1');
    assert.equal(acc.device.liveExt, 'ts');
    await t.post('/admin/api/house/parental-reset', { id: 'h' }, H);
    const acc2 = await t.getJson('/api/account?id=h');
    assert.equal(acc2.parental.pinHash, '');
    assert.equal(acc2.profiles[0].pinLocked, false);

    // senha errada 5 vezes bloqueia por 1 minuto
    for (let i = 0; i < 5; i++) await fetch(t.base + '/admin/api/login', { method: 'POST', body: '{"password":"errada"}' });
    assert.equal((await fetch(t.base + '/admin/api/login', { method: 'POST', body: '{"password":"segredo1"}' })).status, 429);
  } finally { await t.stop(); }
});
