'use strict';
/*
 * Ponte para o aria2c (opcional, como o ffmpeg): so os torrents dependem dele. Um unico processo,
 * iniciado no primeiro torrent, controlado por JSON-RPC em 127.0.0.1 com segredo aleatorio.
 * Ele encerra sozinho se o servidor morrer (stop-with-process).
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function createAria2({ dataDir }) {
  const bin = process.env.MASTERPLAY_ARIA2 || 'aria2c';
  const dir = path.join(dataDir, 'aria2');
  let version = '', checkedAt = 0, checking = null;
  let child = null, starting = null, port = 0, secret = '';

  /** versao instalada ou ''. Se faltar, procura de novo a cada 15 s (instalar nao exige reiniciar) */
  function detect() {
    if (version || Date.now() - checkedAt < 15e3) return checking || Promise.resolve(version);
    checkedAt = Date.now();
    checking = new Promise((resolve) => execFile(bin, ['--version'], { timeout: 5000 }, (err, out) => {
      version = err ? '' : String(out).split('\n')[0]; checking = null; resolve(version);
    }));
    return checking;
  }

  async function rpc(method, ...params) {
    const r = await fetch('http://127.0.0.1:' + port + '/jsonrpc', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15e3),
      body: JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'aria2.' + method, params: ['token:' + secret, ...params] }),
    });
    const j = await r.json();
    if (j.error) throw new Error('aria2: ' + j.error.message);
    return j.result;
  }

  async function launch() {
    if (!(await detect())) throw Object.assign(new Error('falta instalar o programa de torrents (aria2) no servidor'), { fatal: true, hint: 'No Debian/Ubuntu: apt install aria2. Links diretos funcionam sem ele.' });
    fs.mkdirSync(dir, { recursive: true });
    port = await freePort();
    secret = crypto.randomBytes(24).toString('hex');
    // o segredo vai num arquivo 0600, nao na linha de comando (visivel no ps)
    const conf = path.join(dir, 'aria2.conf');
    fs.writeFileSync(conf, [
      'enable-rpc=true', 'rpc-listen-all=false', 'rpc-listen-port=' + port, 'rpc-secret=' + secret, 'rpc-max-request-size=20M',
      'stop-with-process=' + process.pid, 'quiet=true', 'max-concurrent-downloads=20',
      // nao reserva o arquivo inteiro de saida (o controle de espaco e nosso) nem semeia no fim
      'file-allocation=none', 'seed-time=0', 'auto-file-renaming=false',
      // retomada: confere os pedacos que ja estao no disco
      'check-integrity=true', 'allow-overwrite=true', 'bt-save-metadata=true', 'bt-load-saved-metadata=true',
      'enable-dht=true', 'dht-file-path=' + path.join(dir, 'dht.dat'), 'dht-entry-point=dht.transmissionbt.com:6881',
    ].join('\n') + '\n', { mode: 0o600 });
    const c = spawn(bin, ['--conf-path=' + conf], { stdio: 'ignore' });
    child = c;
    const gone = () => { if (child === c) child = null; };
    c.on('error', gone); c.on('exit', gone);
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      if (!child) break;
      try { await rpc('getVersion'); return; } catch (_) {}
    }
    if (child) child.kill();
    throw Object.assign(new Error('o programa de torrents (aria2) não iniciou'), { fatal: true, hint: 'Tente de novo. Se repetir, reinicie o servidor.' });
  }

  async function call(method, ...params) {
    if (starting) await starting;
    else if (!child) { starting = launch(); try { await starting; } finally { starting = null; } }
    return rpc(method, ...params);
  }

  /** processo travado: encerra; o proximo torrent inicia outro */
  const reset = () => { if (child) child.kill('SIGKILL'); };

  return { detect, call, reset, running: () => !!child, close() { if (child) child.kill(); } };
}

module.exports = { createAria2 };
