'use strict';
/*
 * Banco da casa em data/db.json (o mesmo formato do servidor antigo, entao a pasta data de uma
 * instalacao existente funciona sem conversao). Gravacao com atraso curto, arquivo temporario +
 * rename (atomica). Campos novos por conta: sources (fontes) e parental (controle parental).
 *
 *   { accounts: { "<id>": {
 *       updatedAt, credentials, device, profiles: [], activeProfileId,
 *       sources: [ { id, name, type: XTREAM|M3U|STALKER, ... } ],
 *       parental: { pinHash, salt, locked: [], autoAdult, updatedAt },
 *       watch: { "<profileId>": { "<itemId>": {...} } },
 *       prefs: { "<profileId>": { favs: {}, lists: [] } }
 *   } } }
 */
const fs = require('fs');
const path = require('path');

function createStore(dataDir) {
  const file = path.join(dataDir, 'db.json');
  let db = { accounts: {} };
  try { if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, 'utf8')) || { accounts: {} }; } catch (e) {
    // banco ilegivel: guarda uma copia e comeca vazio (nunca sobrescreve sem backup)
    try { fs.copyFileSync(file, file + '.corrompido-' + Date.now()); } catch (_) {}
    console.error('db.json ilegível, copiado para .corrompido-*:', e.message);
    db = { accounts: {} };
  }
  if (!db.accounts || typeof db.accounts !== 'object') db.accounts = {};

  let timer = null, dirty = false;
  function flush() {
    timer = null;
    if (!dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error('falha ao gravar db.json (tenta de novo em 15 s):', e && e.message);
      dirty = true; // nao perde a mudanca: continua na memoria ate o disco voltar
      timer = setTimeout(flush, 15e3); timer.unref();
    }
  }
  function save() { dirty = true; if (!timer) timer = setTimeout(flush, 400); }

  function account(id) {
    if (!db.accounts[id]) db.accounts[id] = { credentials: {}, device: {}, profiles: [], activeProfileId: '', watch: {} };
    const a = db.accounts[id];
    if (!a.watch) a.watch = {};
    if (!a.prefs) a.prefs = {};
    if (!Array.isArray(a.profiles)) a.profiles = [];
    if (!Array.isArray(a.sources)) a.sources = [];
    return a;
  }

  return { get db() { return db; }, accounts: () => db.accounts, find: (id) => db.accounts[id], account, save, flush,
    remove(id) { delete db.accounts[id]; save(); } };
}

module.exports = { createStore };
