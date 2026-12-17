'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createParser, parseTime, normName } = require('../src/epg');

test('horario XMLTV com fuso', () => {
  assert.equal(new Date(parseTime('20261216200000 -0300')).toISOString(), '2026-12-16T23:00:00.000Z');
  assert.equal(new Date(parseTime('20261216200000')).toISOString(), '2026-12-16T20:00:00.000Z');
});

test('nomes de canal normalizados', () => {
  assert.equal(normName('BR: Globo HD'), normName('Globo [FHD]'));
  assert.equal(normName('PT | RTP 1 (Backup)'), 'rtp1');
});

test('parser em pedacos, com entidades e janela', () => {
  const got = [];
  const p = createParser({ from: Date.UTC(2026, 11, 16, 22), to: Date.UTC(2026, 11, 17, 2), onChannel: () => {}, onProg: (c, x) => got.push([c, x.title]) });
  const xml = '<tv><programme start="20261216100000 +0000" stop="20261216110000 +0000" channel="a"><title>Antigo</title></programme>' +
    '<programme start="20261216230000 +0000" stop="20261217000000 +0000" channel="a"><title>A &amp; B &#233;</title></programme></tv>';
  for (let i = 0; i < xml.length; i += 5) p.push(xml.slice(i, i + 5));
  p.end();
  assert.deepEqual(got, [['a', 'A & B é']]);
});
