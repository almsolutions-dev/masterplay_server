'use strict';
/*
 * data/config.json: chaves (TMDB e legendas, mesmos nomes do servidor antigo), senha do painel
 * (scrypt), bibliotecas de VOD e nome do servidor. Variaveis de ambiente tem prioridade nas chaves.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createConfig(dataDir) {
  const file = path.join(dataDir, 'config.json');
  function read() { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return {}; } }
  function write(c) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function update(fn) { const c = read(); fn(c); write(c); return c; }

  const tmdbKey = () => (process.env.TMDB_API_KEY || read().tmdbApiKey || '').trim();

  // ---- senha do painel ----
  const hash = (pass, salt) => crypto.scryptSync(String(pass), salt, 32).toString('hex');
  const hasAdmin = () => !!read().adminHash;
  function setAdminPassword(pass) {
    const salt = crypto.randomBytes(16).toString('hex');
    update((c) => { c.adminSalt = salt; c.adminHash = hash(pass, salt); });
  }
  function checkAdmin(pass) {
    const c = read();
    if (!c.adminHash || !c.adminSalt) return false;
    const a = Buffer.from(hash(pass, c.adminSalt), 'hex'), b = Buffer.from(c.adminHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  return { file, read, write, update, tmdbKey, hasAdmin, setAdminPassword, checkAdmin,
    serverName: () => read().serverName || 'MasterPlay' };
}

module.exports = { createConfig };
