'use strict';
/*
 * Metricas da visao geral: tempo assistido (por perfil e titulo), aparelhos ativos, trafego, CPU e
 * memoria. Ficam em data/metrics.json, somadas por hora UTC (o painel agrupa no fuso de quem olha),
 * por 31 dias. Nada sai do servidor.
 *
 *   { since, hours: { "<hora>": { bytes, peak, houses: { "h:<conta>": { sec, profiles: { "p:<id>": { name, sec } },
 *       titles: { "t:<titulo>": sec } } } } } }
 *
 * As rotas de presenca sao abertas na rede: toda chave tem prefixo (nunca "__proto__") e limite.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TICK = 5000, SAVE = 5 * 60e3, KEEP = 31 * 24, ACTIVE = 5 * 60e3;
const HOUR = 3600e3;

function deviceName(ua) {
  ua = String(ua || '');
  if (/android tv|googletv|bravia|\baft\w|smart-?tv|tizen|web0s|webos|crkey/i.test(ua)) return 'TV';
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/ipad/i.test(ua)) return 'iPad';
  if (/dalvik|okhttp|exoplayer/i.test(ua)) return 'App Android';
  if (/android/i.test(ua)) return 'Android';
  if (/windows/i.test(ua)) return 'Windows';
  if (/macintosh/i.test(ua)) return 'Mac';
  if (/linux/i.test(ua)) return 'Linux';
  return 'Outro aparelho';
}

function createMetrics({ dataDir, house, store }) {
  const file = path.join(dataDir, 'metrics.json');
  let db = null, dirty = false;
  try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  if (!db || typeof db.hours !== 'object' || !db.hours) db = { since: Date.now(), hours: {} };

  function save() {
    if (!dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { dirty = true; console.error('falha ao gravar metrics.json:', e.message); }
  }
  function bucket(now) {
    const h = Math.floor(now / HOUR);
    if (!db.hours[h]) {
      db.hours[h] = { bytes: 0, peak: 0, houses: {} };
      for (const k of Object.keys(db.hours)) if (+k < h - KEEP) delete db.hours[k];
    }
    return db.hours[h];
  }
  /** campo do objeto, criado se houver espaco; null se passou do limite */
  const slot = (o, k, max, make) => o[k] || (Object.keys(o).length < max ? (o[k] = make()) : null);

  /** soma "ms" de reproducao a cada sessao que nao esta pausada */
  function watched(sessions, ms, now = Date.now()) {
    if (!sessions.length) return;
    const b = bucket(now), sec = ms / 1000;
    b.peak = Math.max(b.peak, sessions.length); dirty = true;
    for (const s of sessions) {
      if (s.paused) continue;
      const h = slot(b.houses, 'h:' + s.account, 50, () => ({ sec: 0, profiles: {}, titles: {} }));
      if (!h) continue;
      h.sec += sec;
      const p = slot(h.profiles, 'p:' + s.profileId, 20, () => ({ name: '', sec: 0 }));
      if (p) { p.name = s.profileName || p.name; p.sec += sec; }
      const t = 't:' + (s.title || 'Sem título');
      if (t in h.titles || Object.keys(h.titles).length < 100) h.titles[t] = (h.titles[t] || 0) + sec;
    }
  }

  // ---------- trafego e aparelhos ----------
  const sockets = new Map(); // socket -> bytes ja contados
  const clients = new Map(); // ip -> { ip, name, at }
  let rate = 0;
  function connection(s) { sockets.set(s, 0); s.on('close', () => { if (sockets.has(s)) { count(s); sockets.delete(s); } }); }
  function count(s) {
    const n = s.bytesWritten || 0, d = n - sockets.get(s);
    if (d <= 0) return 0;
    sockets.set(s, n); bucket(Date.now()).bytes += d; dirty = true; pending += d;
    return d;
  }
  let pending = 0;
  function request(req) {
    if (req.headers['x-masterplay-interno']) { sockets.delete(req.socket); return; } // o proprio servidor (proxy -> /vod)
    if (/^\/(admin|api\/health)/.test(req.url) || req.method === 'OPTIONS') return;
    let ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    // atras de um proxy local (ex.: tailscale serve) o endereco real vem no cabecalho
    const fwd = /^(127\.|::1$)/.test(ip) && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 45);
    if (fwd) ip = fwd;
    if (!clients.has(ip) && clients.size >= 500) return;
    clients.set(ip, { ip, name: deviceName(req.headers['user-agent']), at: Date.now() });
  }

  // ---------- CPU ----------
  const cpuNow = () => os.cpus().reduce((a, c) => { const t = c.times, all = t.user + t.nice + t.sys + t.idle + t.irq; return [a[0] + all - t.idle, a[1] + all]; }, [0, 0]);
  let cpuLast = cpuNow(), cpu = 0;

  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now(), ms = Math.min(now - last, TICK * 3); // maquina suspensa nao conta como tempo assistido
    watched(house.allSessions(), ms, now);
    for (const s of sockets.keys()) count(s);
    rate = Math.round(pending * 1000 / Math.max(1, now - last)); pending = 0;
    const c = cpuNow(), all = c[1] - cpuLast[1];
    if (all > 0) cpu = Math.round((c[0] - cpuLast[0]) / all * 100);
    cpuLast = c; last = now;
    for (const [ip, x] of clients) if (now - x.at > 24 * HOUR) clients.delete(ip);
  }, TICK);
  timer.unref();
  const saver = setInterval(save, SAVE);
  saver.unref();

  const profileName = (acc, pid) => { const a = store.find(acc), p = a && (a.profiles || []).find((x) => String(x.id) === pid); return p ? p.name : ''; };
  const str = (v, n = 160) => (v == null ? '' : String(v).slice(0, n));

  /** ultimos titulos do historico de todos os perfis */
  function recent(max = 8) {
    const out = [];
    for (const [acc, a] of Object.entries(store.accounts())) for (const [pid, items] of Object.entries(a.watch || {})) for (const it of Object.values(items || {})) {
      if (!it || !+it.ts || (it.upNext && !+it.pos)) continue; // "a seguir": entrou na lista sem ter sido visto
      out.push({ acc, pid, it, ts: +it.ts });
    }
    return out.sort((x, y) => y.ts - x.ts).slice(0, max).map(({ acc, pid, it, ts }) => ({
      title: str(it.seriesName || it.name), episode: it.seriesName && it.season && it.episodeNum ? 'T' + str(it.season, 4) + ' E' + str(it.episodeNum, 5) : '',
      profile: profileName(acc, pid), ts, done: !!it.done, pct: +it.dur > 0 ? Math.max(0, Math.min(100, Math.round((+it.pos || 0) / it.dur * 100))) : 0,
    }));
  }

  /** tz: minutos como em Date.getTimezoneOffset() */
  function report({ days = 7, tz = 0 } = {}) {
    days = days === 30 ? 30 : 7;
    tz = Math.max(-840, Math.min(840, Math.round(+tz || 0)));
    const now = Date.now(), dayOf = (ms) => Math.floor((ms - tz * 60e3) / (24 * HOUR)), today = dayOf(now);
    const per = Array.from({ length: days }, (_, i) => ({ day: new Date((today - days + 1 + i) * 24 * HOUR).toISOString().slice(0, 10), sec: 0 }));
    const profiles = new Map(), titles = new Map();
    let peakToday = 0, bytesToday = 0;
    for (const [k, b] of Object.entries(db.hours)) {
      const i = dayOf(+k * HOUR) - (today - days + 1);
      if (i < 0 || i >= days) continue;
      if (i === days - 1) { peakToday = Math.max(peakToday, b.peak); bytesToday += b.bytes; }
      for (const [hk, h] of Object.entries(b.houses)) {
        per[i].sec += h.sec;
        for (const [pk, p] of Object.entries(h.profiles)) {
          const key = hk + '|' + pk, cur = profiles.get(key) || { name: '', sec: 0 };
          cur.sec += p.sec; cur.name = profileName(hk.slice(2), pk.slice(2)) || p.name; profiles.set(key, cur);
        }
        for (const [t, sec] of Object.entries(h.titles)) titles.set(t.slice(2), (titles.get(t.slice(2)) || 0) + sec);
      }
    }
    const top = (list, n) => list.sort((a, b) => b.sec - a.sec).slice(0, n).map((x) => Object.assign(x, { sec: Math.round(x.sec) }));
    const devices = [...clients.values()].sort((a, b) => b.at - a.at);
    return {
      since: db.since, days: per.map((d) => ({ day: d.day, sec: Math.round(d.sec) })),
      profiles: top([...profiles.values()].map((p) => ({ name: p.name || 'Perfil', sec: p.sec })), 5), titles: top([...titles].map(([title, sec]) => ({ title, sec })), 5), recent: recent(),
      now: { watching: house.allSessions().length, peakToday: Math.max(peakToday, house.allSessions().length), devices: devices.filter((d) => now - d.at < ACTIVE), devices24h: devices.length, bytesPerSec: rate, bytesToday },
      system: { cpu, memTotal: os.totalmem(), memFree: os.freemem() },
    };
  }

  /** casa apagada: o que ela assistiu sai junto */
  function forget(account) { for (const b of Object.values(db.hours)) delete b.houses['h:' + account]; dirty = true; save(); }

  return { connection, request, watched, report, forget, close() { clearInterval(timer); clearInterval(saver); watched(house.allSessions(), Math.min(Date.now() - last, TICK * 3)); for (const s of sockets.keys()) count(s); save(); } };
}

module.exports = { createMetrics, deviceName };
