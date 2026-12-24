'use strict';
/*
 * A casa: conta (fontes, perfis, identidade do aparelho, controle parental), historico,
 * favoritos/listas e "quem esta assistindo agora". Mesmas rotas do servidor antigo, para o PWA e
 * o app Android continuarem funcionando sem mudanca.
 */
const fs = require('fs');
const path = require('path');
const { sendCors, json, readBody } = require('../util');

const PRESENCE_TTL = 40000;
const KICK_TTL = 60000;

/*
 * O PWA guarda uma copia da capa ao assistir, favoritar ou por numa lista. Se o titulo da biblioteca
 * local ainda nao tinha capa naquela hora, a copia fica vazia: completa na leitura, sem mudar o banco.
 */
function localCover(account, hasArt) {
  const bases = new Map(); // prefixo do id -> endereco da biblioteca ("" = fonte principal, sem prefixo)
  for (const s of (account && account.sources) || []) {
    const u = String((s && s.serverUrl) || '').replace(/\/+$/, '');
    if (/^https?:\/\/[^/]+\/vod$/i.test(u)) bases.set(s.id === 'main' || s.legacyIds ? '' : String(s.id), u);
  }
  return (o, field, id) => {
    if (!o || o[field] || !id) return o;
    const [, sid, n] = /^(?:(.+)~)?(\d+)$/.exec(String(id)) || [];
    const base = n && bases.get(sid || '');
    return base && hasArt(n) ? Object.assign({}, o, { [field]: base + '/art/' + n }) : o;
  };
}
const mapValues = (o, fn) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, fn(v)]));

function createHouse({ store, config, dataDir, hasArt = () => false }) {
  const PRESENCE = new Map(); // accountId -> Map(sid -> sessao)
  const KICKS = new Map();    // sid -> { id, by, ts }

  async function body(req) { try { return JSON.parse((await readBody(req)) || '{}') || {}; } catch (_) { return {}; } }

  async function handleAccount(req, res, urlObj) {
    sendCors(res);
    if (req.method === 'GET') {
      const a = store.find(urlObj.searchParams.get('id') || '');
      if (!a) return json(res, 200, { exists: false });
      return json(res, 200, {
        exists: true, credentials: a.credentials || {}, device: a.device || {}, profiles: a.profiles || [],
        activeProfileId: a.activeProfileId || '', sources: a.sources || [], parental: a.parental || null,
      });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const id = String(b.id || '').trim();
      if (!id) return json(res, 400, { ok: false, message: 'id vazio' });
      const a = store.account(id);
      if (b.credentials && typeof b.credentials === 'object') a.credentials = b.credentials;
      if (b.device && typeof b.device === 'object') a.device = b.device;
      if (Array.isArray(b.profiles)) a.profiles = b.profiles;
      if (Array.isArray(b.sources)) a.sources = b.sources;
      // controle parental: a versao mais nova vence (dois aparelhos mudando ao mesmo tempo)
      if (b.parental && typeof b.parental === 'object' && (+b.parental.updatedAt || 0) >= (+(a.parental && a.parental.updatedAt) || 0)) a.parental = b.parental;
      if (b.activeProfileId !== undefined) a.activeProfileId = String(b.activeProfileId || '');
      a.updatedAt = Date.now();
      store.save();
      return json(res, 200, { ok: true });
    }
    res.writeHead(405); res.end();
  }

  /** contas salvas (login com 1 clique): so dados de exibicao */
  function handleAccounts(req, res) {
    sendCors(res);
    const list = Object.entries(store.accounts())
      .filter(([, a]) => (a.credentials && a.credentials.username) || (Array.isArray(a.sources) && a.sources.length))
      .map(([id, a]) => {
        const c = a.credentials || {};
        let host = '';
        try { host = new URL(c.serverUrl).host; } catch (_) {}
        const first = (a.sources || [])[0] || {};
        return {
          id, username: c.username || first.name || 'Casa', serverTitle: c.serverTitle || first.serverTitle || '', host,
          resellerCode: c.resellerCode || '', sources: (a.sources || []).length,
          profiles: (a.profiles || []).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar })),
          updatedAt: a.updatedAt || 0,
        };
      })
      .sort((x, y) => y.updatedAt - x.updatedAt);
    json(res, 200, { accounts: list });
  }

  function handleConfig(req, res) {
    sendCors(res);
    json(res, 200, { tmdbApiKey: config.tmdbKey() });
  }

  async function handleWatch(req, res, urlObj) {
    sendCors(res);
    if (req.method === 'GET') {
      const a = store.find(urlObj.searchParams.get('id') || '');
      const pid = urlObj.searchParams.get('profile') || '';
      const cover = localCover(a, hasArt);
      return json(res, 200, { items: mapValues(a && a.watch && a.watch[pid], (w) => cover(w, 'icon', w && (w.kind === 'series' ? w.seriesId : w.streamId))) });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const id = String(b.id || '').trim(), pid = String(b.profile || '').trim();
      if (!id || !pid) return json(res, 400, { ok: false });
      const a = store.account(id);
      if (!a.watch[pid]) a.watch[pid] = {};
      if (b.del) delete a.watch[pid][String(b.del)];
      else if (b.clear) a.watch[pid] = {};
      else if (b.item && b.item.id) a.watch[pid][String(b.item.id)] = b.item;
      else if (Array.isArray(b.items)) {
        // lote (mescla depois do modo local): o registro mais recente vence
        for (const it of b.items) {
          if (!it || !it.id) continue;
          const cur = a.watch[pid][String(it.id)];
          if (!cur || (+it.ts || 0) >= (+cur.ts || 0)) a.watch[pid][String(it.id)] = it;
        }
      }
      store.save();
      return json(res, 200, { ok: true });
    }
    res.writeHead(405); res.end();
  }

  const PREF_KEYS = new Set(['favs', 'lists']);
  async function handlePrefs(req, res, urlObj) {
    sendCors(res);
    if (req.method === 'GET') {
      const a = store.find(urlObj.searchParams.get('id') || '');
      const pr = (a && a.prefs && a.prefs[urlObj.searchParams.get('profile') || '']) || {};
      const cover = localCover(a, hasArt);
      const lists = (pr.lists || []).map((l) => (l && Array.isArray(l.items) ? Object.assign({}, l, { items: l.items.map((e) => cover(e, 'icon', e && e.id)) }) : l));
      return json(res, 200, { favs: pr.favs || {}, lists });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const id = String(b.id || '').trim(), pid = String(b.profile || '').trim(), key = String(b.key || '');
      const okVal = key === 'favs' ? b.value && typeof b.value === 'object' && !Array.isArray(b.value) : Array.isArray(b.value);
      if (!id || !pid || !PREF_KEYS.has(key) || !okVal) return json(res, 400, { ok: false });
      const a = store.account(id);
      if (!a.prefs[pid]) a.prefs[pid] = {};
      a.prefs[pid][key] = b.value;
      a.prefs[pid].updatedAt = Date.now();
      store.save();
      return json(res, 200, { ok: true });
    }
    res.writeHead(405); res.end();
  }

  // ---- presenca ("assistindo agora" e 1 tela por conta) ----
  function pendingKicks(id) {
    const now = Date.now(), out = [];
    for (const [sid, k] of KICKS) {
      if (now - k.ts > KICK_TTL) { KICKS.delete(sid); continue; }
      if (k.id === id) out.push(sid);
    }
    return out;
  }
  function presenceList(id) {
    const m = PRESENCE.get(id);
    if (!m) return [];
    const now = Date.now();
    for (const [sid, s] of m) if (now - s.ts > PRESENCE_TTL) m.delete(sid);
    if (!m.size) { PRESENCE.delete(id); return []; }
    return [...m.values()].sort((a, b) => a.since - b.since);
  }
  function allSessions() {
    const out = [];
    for (const id of [...PRESENCE.keys()]) for (const s of presenceList(id)) out.push(Object.assign({ account: id }, s));
    return out;
  }

  async function handlePresence(req, res, urlObj) {
    sendCors(res);
    if (req.method === 'GET') {
      const id = urlObj.searchParams.get('id') || '';
      const out = { sessions: presenceList(id), now: Date.now(), kicking: pendingKicks(id) };
      const me = urlObj.searchParams.get('sid');
      if (me && KICKS.has(me) && KICKS.get(me).id === id) { out.kicked = KICKS.get(me).by; KICKS.delete(me); }
      return json(res, 200, out);
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const id = String(b.id || '').trim(), sid = String(b.sid || '').trim();
      if (!id || !sid) return json(res, 400, { ok: false });
      let m = PRESENCE.get(id);
      const str = (v, n) => String(v == null ? '' : v).slice(0, n);
      const k = KICKS.get(sid);
      if (k && k.id === id && Date.now() - k.ts <= KICK_TTL) {
        KICKS.delete(sid);
        if (m) { m.delete(sid); if (!m.size) PRESENCE.delete(id); }
        return json(res, 200, { ok: false, kicked: k.by });
      }
      if (Array.isArray(b.kick) && b.kick.length) {
        const by = { device: str(b.device, 40), profileName: str(b.profileName, 40), title: str(b.title, 120) };
        for (const other of b.kick.slice(0, 10).map(String)) {
          if (other === sid) continue;
          KICKS.set(other, { id, by, ts: Date.now() });
          if (m) m.delete(other);
        }
      }
      if (b.end) { if (m) { m.delete(sid); if (!m.size) PRESENCE.delete(id); } }
      else {
        if (!m) { m = new Map(); PRESENCE.set(id, m); }
        const prev = m.get(sid);
        m.set(sid, {
          sid, profileId: str(b.profileId, 40), profileName: str(b.profileName, 40), avatar: str(b.avatar, 20),
          device: str(b.device, 40), title: str(b.title, 120), kind: str(b.kind, 10), paused: !!b.paused,
          since: prev && prev.title === str(b.title, 120) ? prev.since : Date.now(), ts: Date.now(),
        });
      }
      return json(res, 200, { ok: true });
    }
    res.writeHead(405); res.end();
  }

  // diagnostico do player (sem URLs/credenciais), em data/diag.log
  const DIAG_FILE = path.join(dataDir, 'diag.log');
  async function handleDiag(req, res) {
    sendCors(res);
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    const raw = (await readBody(req)).slice(0, 4000);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (fs.existsSync(DIAG_FILE) && fs.statSync(DIAG_FILE).size > 512 * 1024) fs.renameSync(DIAG_FILE, DIAG_FILE + '.old');
      fs.appendFileSync(DIAG_FILE, new Date().toISOString() + ' ' + raw.replace(/\s+/g, ' ') + '\n');
    } catch (_) {}
    res.writeHead(204); res.end();
  }

  return { handleAccount, handleAccounts, handleConfig, handleWatch, handlePrefs, handlePresence, handleDiag, allSessions };
}

module.exports = { createHouse };
