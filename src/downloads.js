'use strict';
/*
 * Downloads para a biblioteca local: arquivo por link direto (http/https, feito aqui mesmo) ou
 * torrent (magnet, .torrent por link ou enviado pelo painel; via aria2c).
 *
 * Cada download grava em <destino>/.masterplay-<id>/ (a varredura ignora pastas com ponto) e so vai
 * para a biblioteca quando termina, com um rename no mesmo disco. A fila fica em data/downloads.json
 * e continua depois de reiniciar o servidor.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createAria2 } = require('./aria2');
const { space, safeName } = require('./disk');
const { explain, probe, ARIA2 } = require('./problems');
const { VIDEO } = require('./vod');

const MAX_ACTIVE = 3;
const MAX_JOBS = 200;
const MAX_TORRENT = 10e6;
// folga minima: o banco da casa costuma ficar no mesmo disco e nao pode ficar sem espaco
const RESERVE = 500e6;
const EXT = { 'video/mp4': '.mp4', 'video/x-matroska': '.mkv', 'video/matroska': '.mkv', 'video/webm': '.webm', 'video/x-msvideo': '.avi', 'video/quicktime': '.mov', 'video/mp2t': '.ts', 'video/mpeg': '.mpg', 'video/x-ms-wmv': '.wmv' };

const fatal = (m, hint) => Object.assign(new Error(m), { fatal: true, hint });
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (_) { return 0; } };
const refuse = (e) => { const x = explain(e); return [400, { error: x.text, hint: x.hint, detail: x.detail }]; };

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

/** nome do arquivo: Content-Disposition, depois o endereco final; extensao pelo tipo se faltar */
function fileName(disposition, url, type) {
  let name = '';
  const ext = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;]+)/i.exec(disposition || '');
  if (ext) { try { name = decodeURIComponent(ext[1].trim().replace(/^"|"$/g, '')); } catch (_) {} }
  if (!name) {
    const m = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition || '');
    if (m) {
      name = (m[1] || m[2] || '').trim();
      const utf = Buffer.from(name, 'latin1').toString('utf8'); // o fetch entrega o cabecalho em latin1
      if (!utf.includes('\ufffd')) name = utf;
    }
  }
  if (!name) { const last = new URL(url).pathname.split('/').pop(); try { name = decodeURIComponent(last); } catch (_) { name = last; } }
  name = safeName(name, 'download');
  const byType = EXT[type];
  if (byType && !VIDEO.has(path.extname(name).toLowerCase())) name += byType;
  return name;
}

/** caminho livre: "Filme.mkv" -> "Filme (2).mkv" se ja existir */
function freePath(dir, name) {
  const isFileExt = path.extname(name).length <= 6 ? path.extname(name) : '';
  const stem = isFileExt ? name.slice(0, -isFileExt.length) : name;
  let out = path.join(dir, name);
  for (let i = 2; fs.existsSync(out); i++) out = path.join(dir, stem + ' (' + i + ')' + isFileExt);
  return out;
}

function createDownloads({ dataDir, config, vod, freeSpace, test = probe }) {
  const file = path.join(dataDir, 'downloads.json');
  const aria2 = createAria2({ dataDir });
  const active = new Map(); // id -> { ctl, promise, last, at }
  const free = freeSpace || (async (dir) => { const s = await space(dir); return s ? s.free : Infinity; });
  let closed = false;
  let jobs = [];
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(j)) jobs = j; } catch (_) {}
  for (const j of jobs) if (j.status === 'active') j.status = 'queued';

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(jobs.map((j) => Object.assign({}, j, { speed: 0, peers: 0 }))), { mode: 0o600 }); // links podem ter senha
      fs.renameSync(tmp, file);
    } catch (e) { console.error('falha ao gravar downloads.json:', e.message); }
  }

  const tmpDir = (job) => path.join(job.dest, '.masterplay-' + job.id);
  const gb = (n) => (n / 1e9).toFixed(1).replace('.', ',') + ' GB';
  async function checkSpace(job, missing) {
    const f = await free(tmpDir(job));
    if (f - Math.max(0, missing) < RESERVE) throw fatal('espaço insuficiente: faltam baixar ' + gb(Math.max(0, missing)) + ' e há ' + gb(f) + ' livres', 'Exclua algo em Arquivos e tente de novo. O servidor sempre mantém ' + gb(RESERVE) + ' de folga.');
  }

  // ---------- link direto ----------
  function request(url, headers, signal) {
    const u = new URL(url);
    if (u.username || u.password) { // o fetch recusa usuario:senha no endereco
      const dec = (s) => { try { return decodeURIComponent(s); } catch (_) { return s; } };
      headers.Authorization = 'Basic ' + Buffer.from(dec(u.username) + ':' + dec(u.password)).toString('base64');
      u.username = u.password = '';
    }
    return fetch(u, { headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; MasterPlayServer)', Accept: '*/*', 'Accept-Encoding': 'identity' }, headers), redirect: 'follow', signal });
  }
  function checkStatus(res) {
    if (res.ok) return;
    throw Object.assign(new Error('HTTP ' + res.status), { http: res.status, final: res.status < 500 && ![408, 416, 425, 429].includes(res.status) });
  }

  async function httpOnce(job, signal) {
    const part = path.join(tmpDir(job), 'arquivo.part');
    let have = sizeOf(part);
    if (have && job.total && have === job.total) return part; // caiu entre o fim e o rename
    const headers = {};
    if (have && job.validator) { headers.Range = 'bytes=' + have + '-'; headers['If-Range'] = job.validator; }
    const stop = new AbortController(); // solta a conexao tambem quando recusamos a resposta
    const both = AbortSignal.any ? AbortSignal.any([signal, stop.signal]) : signal;
    try {
      const res = await request(job.url, headers, both);
      if (res.status === 416) { fs.rmSync(part, { force: true }); job.validator = ''; }
      checkStatus(res);
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (type === 'text/html' || type === 'application/xhtml+xml') throw fatal('o link abre uma página, não um arquivo', 'No site, copie o endereço do botão de download. Se ele pedir login, o link não funciona aqui.');
      if (/mpegurl/.test(type)) throw fatal('o link é uma transmissão (playlist M3U), não um arquivo', 'Para assistir, adicione como fonte em Casas e fontes.');
      const name = fileName(res.headers.get('content-disposition'), res.url || job.url, type);
      if (type === 'application/x-bittorrent' || /\.torrent$/i.test(name)) { job.type = 'torrent'; return null; }

      const resumed = res.status === 206 && new RegExp('^bytes ' + have + '-').test(res.headers.get('content-range') || '');
      if (res.status === 206 && !resumed) { fs.rmSync(part, { force: true }); job.validator = ''; throw new Error('o site não retomou do ponto certo'); }
      if (!resumed) have = 0;
      const len = res.headers.get('content-encoding') ? 0 : +res.headers.get('content-length') || 0;
      job.total = len ? have + len : 0;
      job.done = have;
      const etag = res.headers.get('etag') || '';
      job.validator = etag && !etag.startsWith('W/') ? etag : res.headers.get('last-modified') || '';
      const ext = path.extname(name);
      job.name = job.wantName ? (path.extname(job.wantName).toLowerCase() === ext.toLowerCase() ? job.wantName : job.wantName + ext) : name;
      save();
      await checkSpace(job, job.total - have);
      // um pedaco por vez: "done" e o que ja esta no disco, e o arquivo so e largado depois da ultima
      // gravacao (senao uma retomada rapida mediria o tamanho errado e corromperia o arquivo)
      const fh = await fs.promises.open(part, resumed ? 'a' : 'w');
      try {
        if (res.body) for await (const chunk of Readable.fromWeb(res.body)) { await fh.writeFile(chunk); job.done += chunk.length; }
      } finally { await fh.close(); }
      if (job.total && sizeOf(part) !== job.total) throw Object.assign(new Error('faltou parte do arquivo'), { code: 'ECONNRESET' });
      if (!job.done) throw fatal('o arquivo veio vazio', 'O link pode ter expirado. Gere um link novo.');
      return part;
    } finally { stop.abort(); }
  }

  async function runHttp(job, signal) {
    for (let fails = 0; ;) {
      const before = job.done;
      try {
        const part = await httpOnce(job, signal);
        if (!part) return runTorrent(job, signal);
        const out = freePath(job.dest, job.name);
        fs.renameSync(part, out);
        job.name = path.basename(out);
        job.total = job.done = sizeOf(out);
        return;
      } catch (e) {
        if (signal.aborted) return;
        if (e.fatal || e.final || e.syscall && !(e.cause) && ['ENOSPC', 'EACCES', 'EROFS', 'EIO', 'ENOENT', 'EPERM', 'EDQUOT'].includes(e.code)) throw e;
        fails = job.done > before ? 1 : fails + 1; // andou: recomeca a contagem
        if (fails >= 5) throw e;
        await sleep(fails * 2000, signal);
        if (signal.aborted) return;
      }
    }
  }

  // ---------- torrent ----------
  async function runTorrent(job, signal) {
    const dir = path.join(tmpDir(job), 'dados'), src = path.join(tmpDir(job), 'origem.torrent');
    fs.mkdirSync(dir, { recursive: true });
    if (!job.magnet && !sizeOf(src)) {
      const res = await request(job.url, {}, signal);
      checkStatus(res);
      const chunks = []; let n = 0;
      for await (const c of Readable.fromWeb(res.body)) { n += c.length; if (n > MAX_TORRENT) throw fatal('o arquivo .torrent é grande demais'); chunks.push(c); }
      const buf = Buffer.concat(chunks);
      if (buf[0] !== 0x64) throw fatal('o link não é um arquivo .torrent válido', 'Use o link magnet ou baixe o .torrent e envie pelo painel.');
      fs.writeFileSync(src, buf);
    }
    if (signal.aborted) return;
    let gid = job.magnet ? await aria2.call('addUri', [job.url], { dir }) : await aria2.call('addTorrent', fs.readFileSync(src).toString('base64'), [], { dir });
    try {
      for (let i = 0, slow = 0; !signal.aborted; i++) {
        let s;
        try { s = await aria2.call('tellStatus', gid); slow = 0; } catch (e) {
          // sem resposta: costuma ser o disco travado. Se ele estiver bom, da mais duas chances
          if (e.name !== 'TimeoutError' || ++slow > 2 || await test(tmpDir(job))) { if (e.name === 'TimeoutError') aria2.reset(); throw e; }
          continue;
        }
        const next = s.followedBy && s.followedBy[0];
        if (next) { gid = next; continue; } // o magnet so trouxe os metadados; segue para o conteudo
        const meta = /^\[METADATA\]/.test((s.files && s.files[0] && s.files[0].path) || '');
        if (s.bittorrent && s.bittorrent.info && s.bittorrent.info.name) job.name = s.bittorrent.info.name;
        job.phase = meta ? 'metadata' : s.verifiedLength || s.verifyIntegrityPending ? 'checking' : '';
        if (!meta) { job.total = +s.totalLength; job.done = +s.completedLength; }
        job.speed = +s.downloadSpeed; job.peers = +s.connections;
        if (s.status === 'error') throw Object.assign(new Error(s.errorMessage || 'aria2: erro ' + s.errorCode), { code: ARIA2[s.errorCode] });
        if (s.status === 'removed') throw new Error('o torrent foi interrompido no aria2');
        if (s.status === 'complete' && !meta) break;
        if (i % 5 === 0 && !meta) await checkSpace(job, job.total - job.done);
        await sleep(1000, signal);
      }
    } finally {
      if (aria2.running()) {
        // espera o aria2 largar os arquivos antes de alguem apagar ou mover a pasta
        await aria2.call('forceRemove', gid).catch(() => {});
        for (let i = 0; i < 50; i++) {
          const s = await aria2.call('tellStatus', gid, ['status']).catch(() => null);
          if (!s || !['active', 'waiting', 'paused'].includes(s.status)) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        await aria2.call('removeDownloadResult', gid).catch(() => {});
      }
    }
    if (signal.aborted) return;
    const out = fs.readdirSync(dir).filter((n) => !/\.aria2$/.test(n) && !/^[0-9a-f]{40}\.torrent$/i.test(n));
    if (!out.length) throw fatal('o torrent terminou sem arquivos', 'Procure outro torrent.');
    for (const n of out) {
      const to = freePath(job.dest, safeName(n, 'torrent'));
      fs.renameSync(path.join(dir, n), to);
      if (out.length === 1) job.name = path.basename(to);
    }
  }

  // ---------- fila ----------
  function pump() {
    while (!closed && active.size < MAX_ACTIVE) {
      const job = jobs.find((j) => j.status === 'queued' && !active.has(j.id));
      if (!job) break;
      const run = { ctl: new AbortController(), last: job.done, at: Date.now(), seen: job.done, moved: Date.now() };
      active.set(job.id, run);
      Object.assign(job, { status: 'active', error: '', hint: '', detail: '', idle: 0, phase: '', speed: 0, peers: 0 });
      run.promise = work(job, run.ctl.signal).then(() => {
        if (run.ctl.signal.aborted) { job.status = 'paused'; return; }
        Object.assign(job, { status: 'done', finishedAt: Date.now() });
        fs.rmSync(tmpDir(job), { recursive: true, force: true });
        vod.rescan();
      }).catch(async (e) => {
        if (run.ctl.signal.aborted) { job.status = 'paused'; return; }
        // o erro que chega aqui pode ser so a consequencia (ex.: tempo esgotado): confere o disco antes
        const disk = e.fatal || e.final ? null : await test(tmpDir(job));
        if (run.ctl.signal.aborted) { job.status = 'paused'; return; }
        const x = explain(disk && disk.code !== 'ENOENT' ? disk : e);
        if (disk) x.detail = [x.detail, e.message].filter((v, i, a) => v && a.indexOf(v) === i).join(' · ');
        console.error('download falhou:', x.text, '|', x.detail);
        Object.assign(job, { status: 'error', error: x.text, hint: x.hint, detail: x.detail });
      }).then(() => {
        active.delete(job.id);
        Object.assign(job, { speed: 0, peers: 0, phase: '', idle: 0 });
        if (closed) return; // desligando: no disco segue "active" e volta a fila ao ligar
        save(); pump();
      });
    }
    save();
  }
  async function work(job, signal) {
    fs.mkdirSync(tmpDir(job), { recursive: true });
    return job.type === 'torrent' ? runTorrent(job, signal) : runHttp(job, signal);
  }
  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    for (const [id, run] of active) {
      const job = jobs.find((j) => j.id === id);
      if (!job) continue;
      const now = Date.now();
      if (job.done !== run.seen || job.phase === 'checking') { run.seen = job.done; run.moved = now; }
      job.idle = Math.round((now - run.moved) / 1000);
      if (job.type === 'torrent') continue;
      job.speed = Math.max(0, Math.round((job.done - run.last) * 1000 / (now - run.at)));
      run.last = job.done; run.at = now;
      // outros downloads (ou outros programas) podem encher o disco no meio do caminho
      if (tick % 5 === 0 && job.done) checkSpace(job, 0).catch((e) => {
        if (!active.has(id) || run.ctl.signal.aborted) return;
        run.ctl.abort(); run.promise.then(() => { const x = explain(e); Object.assign(job, { status: 'error', error: x.text, hint: x.hint, detail: x.detail }); save(); });
      });
    }
  }, 1000);
  timer.unref();

  /** -> [status HTTP, resposta] */
  async function add(b) {
    const lib = (config.read().vodLibraries || []).find((l) => l.id === String(b.library || ''));
    if (!lib) return [400, { error: 'escolha uma pasta da biblioteca' }];
    if (jobs.length >= MAX_JOBS) return [400, { error: 'a lista está cheia; remova downloads antigos' }];
    const root = path.resolve(lib.path);
    try { if (!fs.statSync(root).isDirectory()) return refuse({ code: 'ENOTDIR', message: root }); } catch (e) { return refuse(e); }
    const folder = safeName(b.folder);
    const job = { id: crypto.randomBytes(6).toString('hex'), type: 'http', url: '', name: '', wantName: safeName(b.name), library: lib.id, libraryName: lib.name || path.basename(root),
      dest: folder ? path.join(root, folder) : root, status: 'queued', error: '', phase: '', total: 0, done: 0, speed: 0, peers: 0, createdAt: Date.now(), finishedAt: 0 };
    let torrent = null;
    if (b.torrent) {
      torrent = Buffer.from(String(b.torrent), 'base64');
      if (torrent.length > MAX_TORRENT || torrent[0] !== 0x64) return [400, { error: 'arquivo .torrent inválido' }];
      Object.assign(job, { type: 'torrent', name: safeName(b.torrentName, 'torrent') });
    } else {
      const url = String(b.url || '').trim().slice(0, 8000);
      if (/^magnet:\?/i.test(url)) {
        if (!/[?&]xt=urn:btih:[a-z0-9]{32,40}(&|$)/i.test(url)) return [400, { error: 'link magnet inválido' }];
        Object.assign(job, { type: 'torrent', magnet: true, url, name: safeName(new URLSearchParams(url.slice(8)).get('dn'), 'torrent') });
      } else {
        let u; try { u = new URL(url); } catch (_) {}
        if (!u || !/^https?:$/.test(u.protocol)) return [400, { error: 'informe um link http, https ou magnet' }];
        Object.assign(job, { url: u.href, name: fileName('', u.href, '') });
        if (/\.torrent$/i.test(u.pathname)) job.type = 'torrent';
      }
    }
    if (job.type === 'torrent' && !(await aria2.detect())) return [400, { error: 'falta instalar o programa de torrents (aria2) no servidor', hint: 'No Debian/Ubuntu: apt install aria2. Links diretos funcionam sem ele.' }];
    try {
      fs.mkdirSync(tmpDir(job), { recursive: true });
      if (torrent) fs.writeFileSync(path.join(tmpDir(job), 'origem.torrent'), torrent);
    } catch (e) { return refuse(e); }
    jobs.push(job);
    pump();
    return [200, { ok: true, id: job.id }];
  }

  async function action(b) {
    const job = jobs.find((j) => j.id === String(b.id || ''));
    if (!job) return [404, { error: 'download não encontrado' }];
    const run = active.get(job.id);
    if (b.op === 'pause') {
      if (run) { run.ctl.abort(); await run.promise; } else if (job.status === 'queued') job.status = 'paused';
    } else if (b.op === 'resume') {
      if (run && run.ctl.signal.aborted) await run.promise;
      if (job.status === 'paused' || job.status === 'error') job.status = 'queued';
    } else if (b.op === 'remove') {
      // apaga so o que esta incompleto; o que ja foi para a biblioteca fica
      if (run) { run.ctl.abort(); await run.promise; } else job.status = 'paused';
      fs.rmSync(tmpDir(job), { recursive: true, force: true });
      jobs = jobs.filter((j) => j !== job);
    } else return [400, { error: 'ação desconhecida' }];
    pump();
    return [200, { ok: true }];
  }

  /** ha download inacabado com destino em p (ou dentro dela)? */
  const uses = (p) => jobs.some((j) => j.status !== 'done' && (j.dest === p || j.dest.startsWith(p + path.sep)));

  async function status() {
    return { aria2: await aria2.detect(), downloads: jobs.map((j) => ({ id: j.id, type: j.type, name: j.name, status: j.status, phase: j.phase, error: j.error, hint: j.hint || '', detail: j.detail || '', idle: j.idle || 0, total: j.total, done: j.done,
      speed: j.speed, peers: j.peers, dest: j.dest, libraryName: j.libraryName, createdAt: j.createdAt, finishedAt: j.finishedAt })).reverse() };
  }

  function close() {
    closed = true;
    clearInterval(timer);
    save();
    for (const r of active.values()) r.ctl.abort();
    const all = Promise.all([...active.values()].map((r) => r.promise));
    return all.then(() => aria2.close());
  }

  aria2.detect();
  setImmediate(pump);
  return { add, action, uses, status, close };
}

module.exports = { createDownloads, fileName };
