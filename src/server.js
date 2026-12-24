#!/usr/bin/env node
'use strict';
/*
 * MasterPlayServer: o servidor da casa (Windows ou Linux, Node >= 18, sem dependencias).
 *
 *   - PWA (pasta ./public, copiada do masterplay_app com `npm run pwa`)
 *   - casa: fontes, perfis, progresso, favoritos/listas, controle parental (data/db.json)
 *   - chaves TMDB/legendas (data/config.json), metadados e legendas para os aparelhos
 *   - proxies do PWA (identidade do aparelho, CORS, HLS)
 *   - fontes M3U/Stalker como API Xtream para o PWA (/src/...) e guia XMLTV (/api/epg)
 *   - biblioteca local de filmes/series (/vod)
 *   - downloads para a biblioteca: link direto e torrent (aria2c opcional)
 *   - painel de configuracao em /admin e anuncio mDNS na rede
 *
 * Variaveis: PORT (8787), HOST (0.0.0.0), MASTERPLAY_DATA (./data), MASTERPLAY_PUBLIC (./public),
 * MASTERPLAY_MEDIA (<data>/midia: onde o painel sugere criar pastas), MASTERPLAY_ARIA2 (aria2c),
 * MASTERPLAY_MDNS=0 desliga o anuncio.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { sendCors, json, MIME } = require('./util');
const { createStore } = require('./store');
const { createConfig } = require('./config');
const proxy = require('./api/proxy');
const { createHouse } = require('./api/house');
const { createMeta } = require('./api/meta');
const { createAdapter } = require('./sources/adapter');
const { createEpg } = require('./epg');
const { createCovers } = require('./covers');
const { createVod } = require('./vod');
const { createDownloads } = require('./downloads');
const { createHealth, explain } = require('./problems');
const { createMetrics } = require('./metrics');
const { createLibrary } = require('./api/library');
const { createAdmin } = require('./api/admin');
const { createSourcesApi } = require('./api/sources');
const { startMdns } = require('./mdns');

const VERSION = require('../package.json').version;

function createServer(opts = {}) {
  const root = path.join(__dirname, '..');
  const dataDir = path.resolve(opts.dataDir || process.env.MASTERPLAY_DATA || path.join(root, 'data'));
  const publicDir = path.resolve(opts.publicDir || process.env.MASTERPLAY_PUBLIC || path.join(root, 'public'));
  const port = +(opts.port ?? process.env.PORT ?? 8787);
  const adminDir = path.join(__dirname, 'admin');

  const store = createStore(dataDir);
  const config = createConfig(dataDir);
  const house = createHouse({ store, config, dataDir, hasArt: (id) => vod.hasArt(id) });
  const meta = createMeta({ config });
  const subs = require('./subs')({ dataDir, resolveIds: meta.resolveIds, sendCors });
  const adapter = createAdapter({ store, dataDir });
  const epg = createEpg({ store, adapter });
  const vod = createVod({ config, covers: createCovers({ dataDir, meta }) });
  const downloads = createDownloads({ dataDir, config, vod });
  const metrics = createMetrics({ dataDir, house, store });
  const health = createHealth({ dataDir, config });
  const library = createLibrary({ config, vod, downloads, dataDir });
  const sources = createSourcesApi({ store, adapter, resolveReseller: proxy.resolveReseller, port: () => info.port });
  const info = { version: VERSION, port, dataDir, mdns: 'desligado', hasPwa: () => fs.existsSync(path.join(publicDir, 'index.html')) };
  const admin = createAdmin({ config, store, house, vod, epg, adapter, info, sources, downloads, library, metrics, health });

  function serveStatic(req, res, dir, rel, spa) {
    let p = decodeURIComponent(rel);
    if (p === '/' || p === '') p = '/index.html';
    const file = path.join(dir, path.normalize(p));
    if (!file.startsWith(dir + path.sep) && file !== dir) { res.writeHead(403); return res.end('forbidden'); }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        if (!spa) { res.writeHead(404); return res.end('não encontrado'); }
        const index = path.join(dir, 'index.html');
        return fs.readFile(index, (e2, html) => {
          if (e2) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(noPwaPage()); }
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' }); res.end(html);
        });
      }
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      // codigo do PWA sempre revalidado (o service worker guarda a versao nova; cache HTTP velho a
      // faria guardar o arquivo antigo); imagens e fontes podem ficar em cache
      const cache = /\.(png|jpe?g|webp|svg|ico|woff2)$/i.test(file) ? 'public, max-age=86400' : 'no-cache';
      require('./util').sendFile(req, res, fs, file, st, type, { 'Cache-Control': cache });
    });
  }
  const noPwaPage = () => '<!doctype html><meta charset="utf-8"><title>MasterPlayServer</title><body style="font-family:system-ui;background:#050505;color:#eee;padding:40px">' +
    '<h1>MasterPlayServer está no ar</h1><p>O PWA ainda não foi copiado para este servidor. Na pasta do servidor, rode <code>npm run pwa</code>.</p>' +
    '<p>Configurações em <a style="color:#ff2a35" href="/admin">/admin</a>.</p>';

  async function route(req, res) {
    const urlObj = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const p = urlObj.pathname;
    if (req.method === 'OPTIONS') { sendCors(res); res.writeHead(204); return res.end(); }
    if (p === '/api/health') {
      // o app Android reconhece o servidor na varredura da rede por "app"
      sendCors(res);
      return json(res, 200, { ok: true, app: 'masterplay', name: config.serverName(), server: 'MasterPlayServer', version: VERSION, api: 3, port: info.port,
        features: ['sources', 'parental', 'epg', 'vod', 'subs', 'meta', 'admin'] });
    }
    if (p === '/api/call') return proxy.handleApiCall(req, res, urlObj);
    if (p === '/api/stream') return proxy.handleStream(req, res, urlObj);
    if (p === '/api/reseller') return proxy.handleReseller(req, res);
    if (p === '/api/account') return house.handleAccount(req, res, urlObj);
    if (p === '/api/accounts') return house.handleAccounts(req, res);
    if (p === '/api/watch') return house.handleWatch(req, res, urlObj);
    if (p === '/api/prefs') return house.handlePrefs(req, res, urlObj);
    if (p === '/api/presence') return house.handlePresence(req, res, urlObj);
    if (p === '/api/diag') return house.handleDiag(req, res);
    if (p === '/api/config') return house.handleConfig(req, res);
    if (p === '/api/meta') return meta.handleMeta(req, res, urlObj);
    if (p.startsWith('/api/subs/')) return subs.handle(req, res, urlObj);
    if (p === '/api/epg') return epg.handle(req, res);
    if (p === '/api/sources') return sources.handle(req, res);
    if (p.startsWith('/src/')) return adapter.handle(req, res, urlObj);
    if (p === '/vod' || p.startsWith('/vod/')) return vod.handle(req, res, urlObj);
    if (p.startsWith('/admin/api/')) return admin.handle(req, res, urlObj);
    if (p === '/admin' || p === '/admin/') {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:");
      return serveStatic(req, res, adminDir, '/index.html', false);
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'não encontrado' });
    return serveStatic(req, res, publicDir, p, true);
  }

  const server = http.createServer((req, res) => {
    metrics.request(req);
    route(req, res).catch((e) => { console.error(e); if (!res.headersSent) { const x = e.syscall ? explain(e) : { text: 'erro interno do servidor', hint: 'Tente de novo. Se repetir, reinicie o servidor.' }; json(res, 500, { error: x.text, hint: x.hint }); } else res.destroy(); });
  });
  server.on('connection', metrics.connection);
  let mdns = null;
  return {
    server, store, config, info, health,
    listen(cb) {
      const host = opts.host || process.env.HOST || '0.0.0.0';
      server.listen(port, host, () => {
        info.port = server.address().port;
        const self = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? '[' + host + ']' : host;
        proxy.setLocalBase('http://' + self + ':' + info.port);
        if (opts.mdns !== false && process.env.MASTERPLAY_MDNS !== '0') { mdns = startMdns({ port: server.address().port, name: config.serverName() }); info.mdns = 'anunciando _masterplay._tcp'; }
        cb && cb(server.address().port);
      });
      return this;
    },
    close(cb) { if (mdns) mdns.close(); store.flush(); health.close(); metrics.close(); const d = downloads.close(); server.close(() => d.then(() => cb && cb())); },
  };
}

if (require.main === module) {
  const app = createServer();
  app.listen((port) => {
    console.log('MasterPlayServer ' + VERSION + ' na porta ' + port);
    console.log('  PWA:    http://localhost:' + port + (app.info.hasPwa() ? '' : '  (rode "npm run pwa" para copiar o PWA)'));
    console.log('  Painel: http://localhost:' + port + '/admin');
    console.log('  Dados:  ' + app.info.dataDir);
  });
  const stop = () => app.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createServer };
