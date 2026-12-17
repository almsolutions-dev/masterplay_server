'use strict';
/*
 * Fontes da casa (contas Xtream, listas M3U, portais Stalker e a biblioteca local), editaveis pelo
 * painel /admin e pelo PWA. Mesmo formato do app Android (data/Source.kt), que as recebe ao abrir.
 *
 * - A conta principal (id "main", legacyIds) e a conta da casa: nao sai e nao troca de credenciais
 *   (o id da casa vem delas); so nome, guia e extensao do ao vivo mudam.
 * - Casa antiga sem lista de fontes: a primeira edicao cria a "main" a partir de credentials, senao o
 *   app Android ficaria sem a conta principal.
 * - Lista M3U de arquivo (importada no aparelho) aparece, mas so o aparelho tem o arquivo.
 */
const os = require('os');
const { json, readJson, sendCors } = require('../util');
const m3u = require('../sources/m3u');
const { createStalker } = require('../sources/stalker');

const MAC_RE = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const isCode = (s) => !!s && !/^https?:\/\//i.test(s) && !/[.:/]/.test(s); // "604": codigo do revendedor
const normBase = (s) => { s = String(s || '').trim(); if (!s) return ''; if (!/^https?:\/\//i.test(s)) s = 'http://' + s; return s.replace(/\/+$/, ''); };
const newId = () => 's' + Date.now().toString(36).slice(-5) + (10 + Math.floor(Math.random() * 90));
const str = (v, max = 500) => String(v == null ? '' : v).trim().slice(0, max);

/** IPv4 da rede local (o app Android acessa a biblioteca por ele) */
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(i.address)) return i.address;
  }
  return '127.0.0.1';
}

function createSourcesApi({ store, adapter, resolveReseller, port }) {
  /** lista atual; casa antiga ganha a fonte "main" a partir das credenciais */
  function listOf(a) {
    if (Array.isArray(a.sources) && a.sources.length) return a.sources;
    const c = a.credentials || {};
    if (!c.username) return [];
    return [{ id: 'main', name: '', type: 'XTREAM', enabled: true, legacyIds: true, serverUrl: c.serverUrl || '', resellerCode: c.resellerCode || '',
      username: c.username, password: c.password || '', serverTitle: c.serverTitle || '', dnsList: Array.isArray(c.dnsList) ? c.dnsList : [],
      liveExt: '', localServer: false, url: '', fileName: '', userAgent: '', portal: '', mac: '', timezone: '', epgUrl: '', createdAt: a.createdAt || Date.now(), lastSync: 0 }];
  }
  /** o que o painel/PWA mostram (com a senha: o PWA ja recebe as credenciais da casa) */
  // sem o campo "enabled" a fonte esta ligada (padrao do app Android)
  const view = (s) => Object.assign({}, s, { enabled: s.enabled !== false, kind: kindOf(s), main: !!s.legacyIds, fromFile: s.type === 'M3U' && !s.url && !!s.fileName });
  function kindOf(s) { return s.localServer ? 'LOCAL' : s.type === 'M3U' ? 'M3U' : s.type === 'STALKER' ? 'STALKER' : 'XTREAM'; }

  /** valida o formulario e monta a fonte (keep = a fonte editada, se houver) */
  function build(input, keep) {
    const kind = String(input.kind || (keep && kindOf(keep)) || 'XTREAM').toUpperCase();
    const base = Object.assign({ id: newId(), name: '', type: 'XTREAM', enabled: true, legacyIds: false, serverUrl: '', resellerCode: '', username: '', password: '',
      serverTitle: '', dnsList: [], liveExt: '', localServer: false, url: '', fileName: '', userAgent: '', portal: '', mac: '', timezone: '', epgUrl: '', createdAt: Date.now(), lastSync: 0 }, keep || {});
    const s = Object.assign(base, { name: str(input.name, 60), epgUrl: str(input.epgUrl), enabled: input.enabled !== false });
    if (s.epgUrl && !/^https?:\/\//i.test(s.epgUrl)) throw new Error('O guia (XMLTV) precisa ser um endereço http(s)');
    if (keep && keep.legacyIds) {
      // conta principal: credenciais ficam (o id da casa depende delas)
      return Object.assign(s, { enabled: true, liveExt: ['m3u8', 'ts'].includes(input.liveExt) ? input.liveExt : '' });
    }
    if (kind === 'XTREAM') {
      const server = str(input.server || input.serverUrl || input.resellerCode);
      if (!server || !str(input.username) || !String(input.password || '')) throw new Error('Informe servidor (ou código do revendedor), usuário e senha');
      Object.assign(s, { type: 'XTREAM', localServer: false, username: str(input.username, 120), password: String(input.password).slice(0, 200),
        liveExt: ['m3u8', 'ts'].includes(input.liveExt) ? input.liveExt : '' });
      if (isCode(server)) { if (s.resellerCode !== server) { s.serverUrl = str(input.resolvedUrl) ? normBase(input.resolvedUrl) : ''; s.dnsList = []; } s.resellerCode = server; }
      else Object.assign(s, { serverUrl: normBase(server), resellerCode: '', dnsList: [] });
      if (str(input.resolvedUrl)) s.serverUrl = normBase(input.resolvedUrl);
      if (str(input.serverTitle)) s.serverTitle = str(input.serverTitle, 80);
    } else if (kind === 'M3U') {
      const url = str(input.url, 2000);
      if (!url && s.fileName && keep) return Object.assign(s, { type: 'M3U' }); // lista de arquivo: so nome/guia
      if (!/^https?:\/\//i.test(url)) throw new Error('Informe o endereço (http/https) da lista M3U');
      Object.assign(s, { type: 'M3U', localServer: false, url, fileName: '', userAgent: str(input.userAgent, 300) });
    } else if (kind === 'STALKER') {
      const mac = str(input.mac).toUpperCase();
      if (!str(input.portal)) throw new Error('Informe o endereço do portal');
      if (!MAC_RE.test(mac)) throw new Error('MAC inválido (formato 00:1A:79:12:34:56)');
      Object.assign(s, { type: 'STALKER', localServer: false, portal: normBase(input.portal), mac, timezone: str(input.timezone, 60) });
    } else if (kind === 'LOCAL') {
      Object.assign(s, { type: 'XTREAM', localServer: true, serverUrl: 'http://' + lanAddress() + ':' + port() + '/vod', resellerCode: '', username: 'local', password: 'local',
        name: s.name || 'Servidor local' });
    } else throw new Error('Tipo de fonte desconhecido');
    return s;
  }

  async function resolveXtream(s, ua) {
    if (s.serverUrl || !s.resellerCode) return null;
    const r = await resolveReseller(s.resellerCode, { appType: 'tv' });
    if (!r || !r.success || !Array.isArray(r.dns) || !r.dns.length) throw new Error(r && r.message ? r.message : 'Código do revendedor sem servidores liberados');
    for (const d of r.dns) {
      const info = await xtreamInfo(normBase(d.url), s, ua).catch(() => null);
      if (info) return { url: normBase(d.url), title: d.title || '', dns: r.dns, info };
    }
    throw new Error('Código válido, mas usuário e senha não entraram em nenhum dos ' + r.dns.length + ' servidores');
  }
  async function xtreamInfo(base, s, ua) {
    const u = base + '/player_api.php?username=' + encodeURIComponent(s.username) + '&password=' + encodeURIComponent(s.password);
    const r = await fetch(u, { headers: { 'User-Agent': ua || 'smart-tv', Accept: '*/*' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => null);
    const ui = j && j.user_info;
    if (!ui || String(ui.auth) === '0') throw new Error('usuário ou senha recusados');
    if (ui.status && ui.status !== 'Active') throw new Error('conta ' + ui.status);
    return ui;
  }

  /** testa a fonte sem salvar: { ok, message, resolvedUrl?, serverTitle? } */
  async function test(houseId, input) {
    const a = store.find(houseId) || {};
    const keep = (input.id && listOf(a).find((x) => x.id === input.id)) || null;
    const s = build(input, keep);
    const ua = (a.device && a.device.userAgent) || 'smart-tv';
    const kind = kindOf(s);
    if (kind === 'LOCAL') return { ok: true, message: 'Biblioteca deste servidor em ' + s.serverUrl };
    if (kind === 'XTREAM') {
      const res = await resolveXtream(s, ua);
      const info = res ? res.info : await xtreamInfo(s.serverUrl, s, ua);
      const exp = +info.exp_date ? new Date(+info.exp_date * 1000).toLocaleDateString('pt-BR') : 'sem vencimento';
      return { ok: true, message: 'Conta ativa · vence ' + exp + ' · ' + (info.max_connections || 1) + ' tela(s)' + (res ? ' · servidor ' + (res.title || res.url) : ''),
        resolvedUrl: res ? res.url : '', serverTitle: res ? res.title : '' };
    }
    if (kind === 'M3U') {
      if (!s.url) return { ok: true, message: 'Lista importada de arquivo: só o aparelho que importou tem o arquivo' };
      const r = await fetch(s.url, { headers: { 'User-Agent': s.userAgent || 'VLC/3.0.20 LibVLC/3.0.20', Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(90000) });
      if (!r.ok) throw new Error('a lista respondeu HTTP ' + r.status);
      const p = m3u.parse(await r.text());
      if (!p.entries.length) throw new Error('nenhum canal ou vídeo encontrado na lista');
      const n = { live: 0, vod: 0, series: 0 };
      for (const e of p.entries) n[m3u.classify(e.url)]++;
      return { ok: true, message: n.live + ' canais, ' + n.vod + ' filmes, ' + n.series + ' episódios' + (p.tvgUrl ? ' · com guia' : '') };
    }
    const c = await createStalker(s).catalog();
    return { ok: true, message: 'Portal conectado · ' + c.live.items.length + ' canais' };
  }

  function save(houseId, input) {
    const a = store.find(houseId);
    if (!a) throw Object.assign(new Error('casa não encontrada'), { code: 404 });
    const list = listOf(a).slice();
    const i = input.id ? list.findIndex((x) => x.id === input.id) : -1;
    if (input.id && i < 0) throw Object.assign(new Error('fonte não encontrada'), { code: 404 });
    const s = build(input, i >= 0 ? list[i] : null);
    if (s.type === 'XTREAM' && !s.localServer && !s.serverUrl) throw new Error('Teste a fonte antes de salvar: o código do revendedor precisa ser resolvido');
    if (i >= 0) list[i] = s; else list.push(s);
    a.sources = list;
    a.updatedAt = Date.now();
    store.save();
    adapter.forget(houseId, s.id);
    return view(s);
  }

  function remove(houseId, id) {
    const a = store.find(houseId);
    if (!a) throw Object.assign(new Error('casa não encontrada'), { code: 404 });
    const list = listOf(a);
    const s = list.find((x) => x.id === id);
    if (!s) throw Object.assign(new Error('fonte não encontrada'), { code: 404 });
    if (s.legacyIds) throw new Error('A conta principal da casa não pode ser removida');
    a.sources = list.filter((x) => x.id !== id);
    a.updatedAt = Date.now();
    store.save();
    adapter.forget(houseId, id);
    return true;
  }

  function list(houseId) {
    const a = store.find(houseId);
    return a ? listOf(a).map(view) : [];
  }

  /** um pedido { house, op: list|test|save|remove, source?, id? } (rota do PWA e do painel) */
  async function run(b) {
    const house = String(b.house || '');
    if (!store.find(house)) return [404, { error: 'casa não encontrada' }];
    try {
      if (b.op === 'list') return [200, { sources: list(house) }];
      if (b.op === 'test') return [200, await test(house, b.source || {})];
      if (b.op === 'save') return [200, { source: save(house, b.source || {}), sources: list(house) }];
      if (b.op === 'remove') { remove(house, String(b.id || '')); return [200, { sources: list(house) }]; }
      return [400, { error: 'operação inválida' }];
    } catch (e) {
      return [e.code === 404 ? 404 : 400, { ok: false, error: e.message || String(e) }];
    }
  }

  /** POST /api/sources (PWA) */
  async function handle(req, res) {
    sendCors(res);
    if (req.method !== 'POST') return json(res, 405, { error: 'use POST' });
    const b = await readJson(req, 1e5);
    if (!b) return json(res, 400, { error: 'JSON inválido' });
    const [code, out] = await run(b);
    json(res, code, out);
  }

  return { handle, run, list, save, remove, test };
}

module.exports = { createSourcesApi, lanAddress };
