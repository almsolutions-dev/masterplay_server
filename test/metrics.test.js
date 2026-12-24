'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('./helpers');
const { createMetrics } = require('../src/metrics');

test('metricas: tempo por dia no fuso do painel, perfis, titulos, limites e casa apagada', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-met-'));
  const store = { find: (id) => (id === 'a' ? { profiles: [{ id: '1', name: 'Ana' }] } : null), accounts: () => ({ a: { watch: { 1: { x: { ts: 5, name: 'Filme', pos: 5, dur: 10 }, y: { ts: 9, upNext: true, pos: 0 } } } } }) };
  const make = () => createMetrics({ dataDir, store, house: { allSessions: () => [] } });
  let m = make();
  const s = (o) => Object.assign({ account: 'a', profileId: '1', profileName: 'velho', title: 'Dark', paused: false }, o);
  const now = Date.now(), midnight = Math.floor(now / 864e5) * 864e5;
  m.watched([s(), s({ title: '__proto__', account: '__proto__', profileId: '__proto__' }), s({ paused: true, title: 'Pausado' })], 60000, now);
  assert.equal({}.sec, undefined);
  // 1 h antes da meia-noite UTC: "ontem" em UTC, "hoje" para quem esta 2 h a frente
  m.watched([s()], 120000, midnight - 36e5);
  m.close(); m = make();
  const r = m.report({ days: 7, tz: 0 });
  assert.deepEqual(r.days.slice(-2).map((d) => d.sec), [120, 120]);
  assert.deepEqual(r.profiles[0], { name: 'Ana', sec: 180 });
  assert.deepEqual(r.titles.map((t) => t.title), ['Dark', '__proto__']);
  assert.equal(r.now.peakToday, 3);
  assert.deepEqual(r.recent.map((x) => [x.title, x.pct, x.profile]), [['Filme', 50, 'Ana']]);
  const last = m.report({ days: 30, tz: -120 }).days;
  assert.equal(last.length, 30);
  assert.equal(last.reduce((a, d) => a + d.sec, 0), 240);
  if (now - midnight < 22 * 36e5) assert.equal(last.at(-1).sec, 240);
  for (let i = 0; i < 300; i++) m.watched([s({ title: 'T' + i, account: 'z' + i })], 1000, now);
  assert.ok(Object.keys(JSON.parse((m.close(), fs.readFileSync(path.join(dataDir, 'metrics.json'), 'utf8'))).hours[Math.floor(now / 36e5)].houses).length <= 50);
  m = make(); m.forget('a');
  assert.equal(m.report({ days: 7 }).titles.some((t) => t.title === 'Dark'), false);
  m.close();
});

test('metricas pelo painel: exigem login, contam aparelhos; remover fonte pelo painel', async () => {
  const t = await start();
  try {
    assert.equal((await t.get('/admin/api/metrics')).status, 401);
    const r = await fetch(t.base + '/admin/api/setup', { method: 'POST', body: '{"password":"segredo1"}' });
    const H = { Cookie: r.headers.get('set-cookie').split(';')[0] };
    await t.get('/api/accounts', { headers: { 'User-Agent': 'Mozilla/5.0 (iPhone)', 'X-Forwarded-For': '100.1.2.3' } });
    await t.post('/api/presence', { id: 'h', sid: 's', profileId: 'p', profileName: 'Ana', title: 'Dark' });
    const m = await t.getJson('/admin/api/metrics?days=30&tz=180', { headers: H });
    assert.equal(m.now.watching, 1);
    assert.ok(m.now.devices.some((d) => d.ip === '100.1.2.3' && d.name === 'iPhone'));
    assert.ok(m.system.memTotal > 0);
    await t.post('/api/account', { id: 'h', credentials: { username: 'u', serverUrl: 'http://127.0.0.1:1', password: 'x' } });
    const src = (b) => t.post('/admin/api/house/sources', Object.assign({ id: 'h' }, b), H);
    const { sources } = await src({ op: 'save', source: { kind: 'M3U', name: 'L', url: 'http://127.0.0.1:1/l.m3u' } });
    const m3u = sources.find((x) => x.kind === 'M3U');
    assert.equal((await src({ op: 'remove', sourceId: m3u.id })).sources.some((x) => x.id === m3u.id), false);
  } finally { await t.stop(); }
});
