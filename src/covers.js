'use strict';
/*
 * Capas que faltam na biblioteca local: procura no TMDB pelo nome e ano e salva junto do video
 * (<video>.jpg, ou poster.jpg na pasta da serie). Se a pasta nao aceitar gravacao, guarda em
 * data/capas/<id>.jpg. Sem chave do TMDB nao faz nada; o que nao foi achado so e tentado de novo em 7 dias.
 */
const fs = require('fs');
const path = require('path');

const RETRY = 7 * 24 * 3600e3;

function createCovers({ dataDir, meta }) {
  const dir = path.join(dataDir, 'capas'), missFile = path.join(dir, 'nao-achadas.json');
  let running = false, miss = {};
  try { miss = JSON.parse(fs.readFileSync(missFile, 'utf8')) || {}; } catch (_) {}

  async function save(url, id, target) {
    const r = await fetch(url, { signal: AbortSignal.timeout(20e3) });
    if (!r.ok) throw new Error('capa: HTTP ' + r.status);
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > 10e6 || b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8) throw new Error('capa: não é uma imagem JPEG');
    const put = (f) => { const tmp = path.join(path.dirname(f), '.capa-' + id); fs.writeFileSync(tmp, b); try { fs.renameSync(tmp, f); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } };
    if (target) try { if (!fs.existsSync(target)) put(target); return; } catch (_) {}
    fs.mkdirSync(dir, { recursive: true }); put(path.join(dir, id + '.jpg'));
  }

  /** wanted: [{ id, kind, title, year, to }] -> quantas capas novas */
  async function fill(wanted) {
    if (running || !meta.hasKey()) return 0;
    running = true;
    let got = 0;
    try {
      for (const w of wanted) {
        if (Date.now() - (miss[w.id] || 0) < RETRY) continue;
        let info;
        try { info = await meta.lookup(w.kind, w.title, w.year); } catch (e) { console.error('capas: TMDB indisponível:', e.message); break; } // tenta na proxima varredura
        if (!info || !info.poster) { miss[w.id] = Date.now(); continue; }
        try { await save(info.poster, w.id, w.to); got++; } catch (e) { console.error('capa de "' + w.title + '":', e.message); }
      }
      if (Object.keys(miss).length) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(missFile, JSON.stringify(miss)); }
    } catch (e) { console.error('capas:', e.message); } finally { running = false; }
    return got;
  }
  return { fill, dir };
}

module.exports = { createCovers };
