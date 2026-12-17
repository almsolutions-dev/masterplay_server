'use strict';
const test = require('node:test');
const assert = require('node:assert');
const m = require('../src/mdns');

test('pergunta PTR e resposta com SRV/TXT/A', () => {
  // pergunta como o Android faz: PTR _masterplay._tcp.local
  const q = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), m.encName(m.SERVICE), Buffer.from([0, 12, 0, 1])]);
  const parsed = m.parseQuery(q);
  assert.equal(parsed.questions[0].name, m.SERVICE);
  assert.equal(parsed.questions[0].type, 12);
  const r = m.buildResponse({ instance: 'MasterPlay (pc).' + m.SERVICE, host: 'masterplay-pc.local', port: 8787, ips: ['192.168.0.7'], txt: { app: 'masterplay' } }, 'ptr');
  assert.equal(r.readUInt16BE(2), 0x8400);
  assert.equal(r.readUInt16BE(6), 1); // PTR
  assert.equal(r.readUInt16BE(10), 3); // SRV, TXT, A
  assert.ok(r.includes(Buffer.from([192, 168, 0, 7])));
  assert.ok(r.includes(Buffer.from([0x22, 0x53]))); // porta 8787
});
