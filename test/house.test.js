'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { start } = require('./helpers');

test('db.json antigo e lido sem conversao; conta guarda fontes e controle parental', async () => {
  const old = { accounts: { abc: { credentials: { serverUrl: 'http://h:80', username: 'u', password: 'p' }, device: {}, profiles: [{ id: 'p1', name: 'Ana' }],
    activeProfileId: 'p1', watch: { p1: { 'movie:1': { id: 'movie:1', pos: 10, ts: 5 } } }, updatedAt: 1 } } };
  const t = await start(({ dataDir }) => fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(old)));
  try {
    const a = await t.getJson('/api/account?id=abc');
    assert.equal(a.exists, true);
    assert.equal(a.profiles[0].name, 'Ana');
    assert.deepEqual(a.sources, []);
    assert.equal((await t.getJson('/api/watch?id=abc&profile=p1')).items['movie:1'].pos, 10);
    const list = await t.getJson('/api/accounts');
    assert.equal(list.accounts[0].username, 'u');

    await t.post('/api/account', { id: 'abc', sources: [{ id: 'main', type: 'XTREAM', name: 'Casa' }], parental: { pinHash: 'x', salt: 's', locked: ['LIVE:1'], updatedAt: 100 } });
    // parental mais antigo nao sobrescreve
    await t.post('/api/account', { id: 'abc', parental: { pinHash: '', salt: '', locked: [], updatedAt: 50 } });
    const b = await t.getJson('/api/account?id=abc');
    assert.equal(b.sources[0].id, 'main');
    assert.equal(b.parental.pinHash, 'x');
    assert.equal(b.credentials.username, 'u'); // campos nao enviados ficam

    // lote de historico: o mais recente vence
    await t.post('/api/watch', { id: 'abc', profile: 'p1', items: [{ id: 'movie:1', pos: 5, ts: 1 }, { id: 'movie:2', pos: 7, ts: 9 }] });
    const w = (await t.getJson('/api/watch?id=abc&profile=p1')).items;
    assert.equal(w['movie:1'].pos, 10);
    assert.equal(w['movie:2'].pos, 7);
  } finally { await t.stop(); }
  const saved = JSON.parse(fs.readFileSync(path.join(t.dataDir, 'db.json'), 'utf8'));
  assert.equal(saved.accounts.abc.sources.length, 1);
});

test('presenca: sessao aparece e sai', async () => {
  const t = await start();
  try {
    await t.post('/api/presence', { id: 'h', sid: 's1', profileName: 'Ana', title: 'Filme' });
    assert.equal((await t.getJson('/api/presence?id=h')).sessions.length, 1);
    await t.post('/api/presence', { id: 'h', sid: 's1', end: true });
    assert.equal((await t.getJson('/api/presence?id=h')).sessions.length, 0);
  } finally { await t.stop(); }
});

test('health identifica o servidor para o app', async () => {
  const t = await start();
  try {
    const h = await t.getJson('/api/health');
    assert.equal(h.app, 'masterplay');
    assert.ok(h.port > 0);
    assert.ok(h.features.includes('vod'));
  } finally { await t.stop(); }
});
