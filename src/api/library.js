'use strict';
/*
 * Pastas e arquivos da biblioteca local, pelo painel: criar pasta e cadastrar, navegar, renomear e
 * excluir. Os arquivos so sao alcancados por biblioteca + caminho relativo, nunca fora dela (nem por
 * link simbolico). Cada funcao devolve [status HTTP, resposta].
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { explain } = require('../problems');
const { VIDEO } = require('../vod');
const { volumes, safeName } = require('../disk');

const inside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const fail = (code, error) => Object.assign(new Error(error), { http: code });

function createLibrary({ config, vod, downloads, dataDir }) {
  const libs = () => config.read().vodLibraries || [];
  /** onde sugerir pastas novas */
  const mediaDir = () => path.resolve(process.env.MASTERPLAY_MEDIA || path.join(dataDir, 'midia'));

  async function guard(fn) {
    try { return [200, await fn()]; } catch (e) {
      if (e.http) return [e.http, { error: e.message }];
      if (e.code && e.syscall) { const x = explain(e); return [400, { error: x.text, hint: x.hint, detail: x.detail }]; }
      throw e;
    }
  }

  const disk = () => guard(async () => ({
    volumes: await volumes([{ label: 'Dados do servidor', path: dataDir }, ...libs().map((l) => ({ label: l.name || path.basename(l.path), path: path.resolve(l.path) }))]),
  }));

  /** cria <parent>/<name> e cadastra como biblioteca */
  const createFolder = (b) => guard(async () => {
    const name = String(b.name || '').trim();
    if (!name || safeName(name) !== name.normalize('NFC')) throw fail(400, 'nome de pasta inválido (não use / \\ : * ? " < > | nem ponto no início ou no fim)');
    const parentRaw = String(b.parent || '').trim() || mediaDir();
    if (!path.isAbsolute(parentRaw)) throw fail(400, 'use o caminho completo da pasta (ex.: /mnt/filmes ou D:\\Midia)');
    const parent = path.resolve(parentRaw), dir = path.join(parent, safeName(name));
    const list = libs();
    if (list.length >= 50) throw fail(400, 'o limite é de 50 pastas');
    for (const l of list) {
      const p = path.resolve(l.path);
      if (p === dir) throw fail(409, 'essa pasta já está na biblioteca');
      // uma dentro da outra mostraria os mesmos videos duas vezes
      if (inside(p, dir)) throw fail(409, 'essa pasta ficaria dentro da biblioteca "' + (l.name || p) + '", que já mostra tudo o que há nela');
      if (inside(dir, p)) throw fail(409, 'essa pasta contém a biblioteca "' + (l.name || p) + '"');
    }
    if (parent === mediaDir()) fs.mkdirSync(parent, { recursive: true }); // as outras precisam existir: evita criar arvore por erro de digitacao
    let existed = false;
    try { fs.mkdirSync(dir); } catch (e) {
      if (e.code !== 'EEXIST' || !fs.statSync(dir).isDirectory()) { if (e.code === 'ENOENT') throw fail(400, 'a pasta ' + parent + ' não existe'); throw e; }
      existed = true;
    }
    const lib = { id: crypto.randomBytes(4).toString('hex'), name: name.slice(0, 60), path: dir, kind: ['movies', 'series'].includes(b.kind) ? b.kind : 'auto' };
    config.update((c) => { c.vodLibraries = [...(c.vodLibraries || []), lib]; });
    vod.rescan();
    return { ok: true, existed, library: lib };
  });

  /** biblioteca + caminho relativo -> caminho real, conferido */
  function locate(b) {
    const lib = libs().find((l) => l.id === String(b.library || ''));
    if (!lib) throw fail(404, 'biblioteca não encontrada');
    const root = path.resolve(lib.path), rel = String(b.path || '');
    if (rel.includes('\0')) throw fail(400, 'caminho inválido');
    const target = path.resolve(root, rel.replace(/^[/\\]+/, ''));
    if (!inside(root, target) || path.relative(root, target).split(path.sep).some((s) => s.startsWith('.'))) throw fail(400, 'caminho fora da biblioteca');
    // a pasta que contem o alvo nao pode sair da biblioteca por um link simbolico
    if (!inside(fs.realpathSync(root), fs.realpathSync(target === root ? root : path.dirname(target)))) throw fail(400, 'caminho fora da biblioteca');
    return { lib, root, target };
  }

  const list = (b) => guard(async () => {
    const { root, target } = locate(b);
    if (!inside(fs.realpathSync(root), fs.realpathSync(target))) throw fail(400, 'caminho fora da biblioteca');
    const entries = [];
    for (const d of await fs.promises.readdir(target, { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue;
      let st; try { st = await fs.promises.lstat(path.join(target, d.name)); } catch (_) { continue; }
      if (!st.isFile() && !st.isDirectory()) continue;
      entries.push({ name: d.name, dir: st.isDirectory(), size: st.isFile() ? st.size : 0, mtime: Math.round(st.mtimeMs), video: st.isFile() && VIDEO.has(path.extname(d.name).toLowerCase()) });
    }
    entries.sort((x, y) => y.dir - x.dir || x.name.localeCompare(y.name, 'pt-BR', { numeric: true, sensitivity: 'base' }));
    return { path: path.relative(root, target).split(path.sep).join('/'), entries };
  });

  /** alvo de renomear/excluir: nunca a raiz, outra biblioteca ou o destino de um download */
  function editable(b) {
    const { root, target } = locate(b);
    if (target === root) throw fail(400, 'essa é a pasta da biblioteca; remova-a na aba Biblioteca');
    const other = libs().find((l) => inside(target, path.resolve(l.path)));
    if (other) throw fail(409, 'essa pasta contém a biblioteca "' + (other.name || other.path) + '"');
    if (downloads.uses(target)) throw fail(409, 'há um download em andamento nessa pasta; termine ou remova o download antes');
    return { target, st: fs.lstatSync(target) };
  }

  /** a capa que acompanha o video: mesmo nome, .jpg */
  const cover = (f, st) => { const e = path.extname(f); return st.isFile() && VIDEO.has(e.toLowerCase()) ? f.slice(0, -e.length) + '.jpg' : ''; };

  const rename = (b) => guard(async () => {
    const { target, st } = editable(b);
    const name = String(b.name || '').trim();
    if (!name || safeName(name) !== name.normalize('NFC')) throw fail(400, 'nome inválido (não use / \\ : * ? " < > | nem ponto no início ou no fim)');
    const ext = st.isFile() ? path.extname(target) : '';
    // a extensao e mantida: sem ela o arquivo sumiria da biblioteca
    const final = safeName(ext && path.extname(name).toLowerCase() !== ext.toLowerCase() ? name + ext : name);
    const to = path.join(path.dirname(target), final);
    if (to !== target) {
      let ex = null; try { ex = fs.lstatSync(to); } catch (_) {}
      if (ex && !(ex.ino === st.ino && ex.dev === st.dev && to.toLowerCase() === target.toLowerCase())) throw fail(409, 'já existe "' + final + '" nesta pasta');
      fs.renameSync(target, to);
      const c = cover(target, st);
      if (c && fs.existsSync(c) && !fs.existsSync(cover(to, st))) try { fs.renameSync(c, cover(to, st)); } catch (_) {}
      vod.rescan();
    }
    return { ok: true, name: final };
  });

  const remove = (b) => guard(async () => {
    const { target, st } = editable(b);
    await fs.promises.rm(target, { recursive: true });
    if (cover(target, st)) await fs.promises.rm(cover(target, st), { force: true });
    vod.rescan();
    return { ok: true };
  });

  return { disk, createFolder, list, rename, remove, mediaDir };
}

module.exports = { createLibrary };
