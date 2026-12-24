'use strict';
/*
 * API do painel /admin (senha definida no primeiro acesso; sessao por cookie HttpOnly).
 * Tudo aqui exige login, menos state/setup/login.
 */
const crypto = require('crypto');
const os = require('os');
const { json, readJson } = require('../util');

const SESSION_TTL = 12 * 3600e3;
const KEY_FIELDS = ['tmdbApiKey', 'wyzieApiKey', 'opensubtitlesApiKey', 'opensubtitlesUsername', 'opensubtitlesPassword', 'subdlApiKey'];
const ENV = { tmdbApiKey: 'TMDB_API_KEY', wyzieApiKey: 'WYZIE_API_KEY', opensubtitlesApiKey: 'OPENSUBTITLES_API_KEY', subdlApiKey: 'SUBDL_API_KEY' };

function createAdmin({ config, store, house, vod, epg, adapter, info, sources, downloads, library, metrics, health }) {
  const sessions = new Map(); // token -> expira
  const fails = new Map();    // ip -> { n, until }

  const cookie = (req) => { const m = /(?:^|;\s*)mp_admin=([a-f0-9]{48})/.exec(req.headers.cookie || ''); return m ? m[1] : ''; };
  function logged(req) {
    const t = cookie(req), exp = t && sessions.get(t);
    if (!exp || exp < Date.now()) { if (t) sessions.delete(t); return false; }
    sessions.set(t, Date.now() + SESSION_TTL);
    return true;
  }
  function login(res) {
    const t = crypto.randomBytes(24).toString('hex');
    sessions.set(t, Date.now() + SESSION_TTL);
    res.setHeader('Set-Cookie', 'mp_admin=' + t + '; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=' + SESSION_TTL / 1000);
  }
  function blocked(ip) { const f = fails.get(ip); return f && f.until > Date.now(); }
  function failed(ip) {
    const f = fails.get(ip) || { n: 0, until: 0 };
    f.n++; if (f.n >= 5) { f.until = Date.now() + 60e3; f.n = 0; }
    fails.set(ip, f);
  }
  const mask = (v) => (v ? '…' + String(v).slice(-4) : '');

  function keysStatus() {
    const c = config.read();
    const out = {};
    for (const k of KEY_FIELDS) {
      const env = ENV[k] && process.env[ENV[k]];
      const v = env || c[k] || '';
      out[k] = { set: !!v, hint: k === 'opensubtitlesPassword' ? '' : k === 'opensubtitlesUsername' ? v : mask(v), env: !!env };
    }
    return out;
  }

  function houses() {
    return Object.entries(store.accounts()).map(([id, a]) => {
      const c = a.credentials || {}, srcs = a.sources || [];
      return {
        id, updatedAt: a.updatedAt || 0,
        name: c.username ? c.username + (c.serverTitle ? ' · ' + c.serverTitle : '') : (srcs[0] && srcs[0].name) || 'Casa ' + id.slice(0, 6),
        profiles: (a.profiles || []).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, pinLocked: !!p.pinLocked, kids: !!p.kids })),
        sources: srcs.map((s) => ({ id: s.id, name: s.name || s.serverTitle || s.type, type: s.type, enabled: s.enabled !== false, url: s.type === 'M3U' ? !!s.url : undefined })),
        device: a.device || {},
        parental: { pin: !!(a.parental && a.parental.pinHash), locked: ((a.parental && a.parental.locked) || []).length },
      };
    }).sort((x, y) => y.updatedAt - x.updatedAt);
  }

  function addresses() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + info.port);
    return out;
  }

  async function handle(req, res, urlObj) {
    const p = urlObj.pathname.slice('/admin/api/'.length);
    const ip = req.socket.remoteAddress || '';
    if (p === 'state') return json(res, 200, { setup: !config.hasAdmin(), logged: logged(req), name: config.serverName() });
    if (req.method === 'POST' && p === 'setup') {
      if (config.hasAdmin()) return json(res, 409, { error: 'a senha já foi definida' });
      const b = await readJson(req);
      if (!b || String(b.password || '').length < 6) return json(res, 400, { error: 'use pelo menos 6 caracteres' });
      config.setAdminPassword(String(b.password)); login(res);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === 'login') {
      if (blocked(ip)) return json(res, 429, { error: 'muitas tentativas; espere 1 minuto' });
      const b = await readJson(req);
      if (!b || !config.checkAdmin(String(b.password || ''))) { failed(ip); return json(res, 401, { error: 'senha incorreta' }); }
      fails.delete(ip); login(res);
      return json(res, 200, { ok: true });
    }
    if (!logged(req)) return json(res, 401, { error: 'entre com a senha do painel' });

    if (req.method === 'POST' && p === 'logout') { sessions.delete(cookie(req)); res.setHeader('Set-Cookie', 'mp_admin=; Path=/admin; Max-Age=0'); return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && p === 'password') {
      const b = await readJson(req);
      if (!b || !config.checkAdmin(String(b.current || ''))) return json(res, 401, { error: 'senha atual incorreta' });
      if (String(b.next || '').length < 6) return json(res, 400, { error: 'use pelo menos 6 caracteres' });
      config.setAdminPassword(String(b.next)); sessions.clear(); login(res);
      return json(res, 200, { ok: true });
    }
    if (p === 'overview') {
      return json(res, 200, {
        name: config.serverName(), version: info.version, node: process.version, uptime: Math.round(process.uptime()), port: info.port,
        addresses: addresses(), dataDir: info.dataDir, pwa: info.hasPwa(), mdns: info.mdns,
        houses: Object.keys(store.accounts()).length, sessions: house.allSessions(), vod: vod.status(), epg: epg.status(),
      });
    }
    if (req.method === 'POST' && p === 'name') {
      const b = await readJson(req);
      const n = String((b && b.name) || '').trim().slice(0, 40);
      config.update((c) => { if (n) c.serverName = n; else delete c.serverName; });
      return json(res, 200, { ok: true });
    }
    if (p === 'keys') {
      if (req.method === 'POST') {
        const b = await readJson(req);
        if (!b) return json(res, 400, { error: 'JSON inválido' });
        config.update((c) => {
          for (const k of KEY_FIELDS) {
            if (!(k in b)) continue;
            const v = String(b[k] == null ? '' : b[k]).trim().slice(0, 300);
            if (v) c[k] = v; else delete c[k];
          }
        });
      }
      return json(res, 200, keysStatus());
    }
    if (p === 'houses') return json(res, 200, { houses: houses() });
    if (req.method === 'POST' && p.startsWith('house/')) {
      const b = await readJson(req);
      const a = b && store.find(String(b.id || ''));
      if (!a) return json(res, 404, { error: 'casa não encontrada' });
      if (p === 'house/sources') {
        // listar, testar, salvar e remover fontes da casa (mesmas regras do PWA)
        const [code, out] = await sources.run(Object.assign({}, b, { id: String(b.sourceId || ''), house: String(b.id) }));
        return json(res, code, out);
      }
      if (p === 'house/device') {
        const d = b.device;
        if (!d || typeof d !== 'object') return json(res, 400, { error: 'perfil de dispositivo inválido' });
        const s = (v, n) => String(v == null ? '' : v).slice(0, n);
        a.device = {
          userAgent: s(d.userAgent, 400), deviceType: s(d.deviceType, 20), appType: s(d.appType, 20), version: s(d.version, 20),
          mac: s(d.mac, 20), deviceId: s(d.deviceId, 120), deviceKey: s(d.deviceKey, 120), sendIdHeaders: !!d.sendIdHeaders,
          extraHeaders: (Array.isArray(d.extraHeaders) ? d.extraHeaders : []).slice(0, 30).map((h) => ({ k: s(h && h.k, 80), v: s(h && h.v, 400) })).filter((h) => h.k),
          liveExt: d.liveExt === 'ts' ? 'ts' : 'm3u8',
        };
        a.updatedAt = Date.now(); store.save();
        return json(res, 200, { ok: true });
      }
      if (p === 'house/parental-reset') {
        // esqueceu o PIN: remove (as categorias marcadas ficam guardadas)
        a.parental = Object.assign({}, a.parental || {}, { pinHash: '', salt: '', updatedAt: Date.now() });
        a.profiles = (a.profiles || []).map((pr) => Object.assign({}, pr, { pinLocked: false }));
        a.updatedAt = Date.now(); store.save();
        return json(res, 200, { ok: true });
      }
      if (p === 'house/delete') {
        for (const s of a.sources || []) adapter.forget(String(b.id), s.id);
        store.remove(String(b.id)); metrics.forget(String(b.id));
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'ação desconhecida' });
    }
    if (p === 'vod') {
      if (req.method === 'POST') {
        const b = await readJson(req);
        if (!b || !Array.isArray(b.libraries)) return json(res, 400, { error: 'lista de bibliotecas inválida' });
        const libs = b.libraries.slice(0, 50).map((l) => ({
          id: String(l.id || crypto.randomBytes(4).toString('hex')).slice(0, 20), name: String(l.name || '').slice(0, 60),
          path: String(l.path || '').slice(0, 500), kind: ['movies', 'series'].includes(l.kind) ? l.kind : 'auto',
        })).filter((l) => l.path);
        config.update((c) => { c.vodLibraries = libs; });
        vod.rescan();
      }
      return json(res, 200, Object.assign(vod.status(), { mediaDir: library.mediaDir() }));
    }
    if (req.method === 'POST' && p === 'vod/rescan') { vod.rescan(); return json(res, 200, { ok: true }); }
    const send = ([code, out]) => json(res, code, out);
    if (p === 'health') return json(res, 200, await health.report());
    if (p === 'metrics') return json(res, 200, metrics.report({ days: +urlObj.searchParams.get('days'), tz: urlObj.searchParams.get('tz') }));
    if (p === 'disk') return send(await library.disk());
    if (p === 'files' && req.method === 'GET') return send(await library.list({ library: urlObj.searchParams.get('library'), path: urlObj.searchParams.get('path') }));
    if (p === 'downloads' && req.method === 'GET') return json(res, 200, await downloads.status());
    if (req.method === 'POST') {
      const post = { 'vod/folder': library.createFolder, 'files/rename': library.rename, 'files/delete': library.remove, downloads: downloads.add, 'downloads/action': downloads.action }[p];
      if (post) {
        const b = await readJson(req, p === 'downloads' ? 15e6 : undefined); // um .torrent vem em base64
        return b ? send(await post(b)) : json(res, 400, { error: 'JSON inválido' });
      }
    }
    return json(res, 404, { error: 'não encontrado' });
  }

  return { handle };
}

module.exports = { createAdmin };
