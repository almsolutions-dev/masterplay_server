'use strict';
/*
 * Espaco em disco (statfs, Node >= 18.15) e criacao de pastas para a biblioteca.
 */
const fs = require('fs');
const path = require('path');

/** { total, free, used } em bytes do volume onde esta a pasta; null se nao der para saber */
async function space(dir) {
  if (!fs.promises.statfs) return null;
  try {
    const s = await fs.promises.statfs(dir);
    // bavail: o que um usuario comum pode usar (bfree inclui a reserva do root)
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) * s.bsize };
  } catch (_) { return null; }
}

/** entradas [{ label, path }] -> um item por volume, com os usos de cada um */
async function volumes(entries) {
  const byDev = new Map();
  for (const e of entries) {
    let dev;
    try { dev = (await fs.promises.stat(e.path)).dev; } catch (_) { continue; }
    let v = byDev.get(dev);
    if (!v) {
      const s = await space(e.path);
      if (!s) continue;
      v = Object.assign({ uses: [] }, s);
      byDev.set(dev, v);
    }
    v.uses.push({ label: e.label, path: e.path });
  }
  return [...byDev.values()];
}

/** nome seguro para um arquivo ou pasta (Linux e Windows), sem separadores nem ponto inicial */
function safeName(raw, fallback = '') {
  let s = String(raw == null ? '' : raw).normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = '_' + s;
  const ext = path.extname(s).length <= 10 ? path.extname(s) : '';
  let stem = ext ? s.slice(0, -ext.length) : s;
  while (Buffer.byteLength(stem + ext) > 180) stem = [...stem].slice(0, -1).join('');
  return (stem.trim() + ext) || fallback;
}

module.exports = { space, volumes, safeName };
