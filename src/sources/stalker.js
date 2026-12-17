'use strict';
/*
 * Portal Stalker/Ministra (login pelo MAC) -> catalogo de canais ao vivo para o PWA.
 * Mesmo handshake do app Android (android/.../net/Stalker.kt). O link do canal e gerado na
 * hora de tocar (create_link). Filmes/series do portal ficam so no app Android.
 */
const UA = 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

function fnv64b36(s) {
  let h = 0xcbf29ce484222325n;
  for (const ch of s) { h ^= BigInt(ch.codePointAt(0)); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return (h >> 1n).toString(36);
}

function createStalker(src) {
  const u = new URL(/^https?:\/\//i.test(src.portal) ? src.portal : 'http://' + src.portal);
  const root = u.protocol + '//' + u.host;
  const mac = String(src.mac || '').toUpperCase().trim();
  const tz = src.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const serial = fnv64b36('sn' + mac).toUpperCase().slice(0, 13);
  const deviceId = (fnv64b36('d1' + mac) + fnv64b36('d2' + mac)).toUpperCase().padEnd(64, '0').slice(0, 64);
  let endpoint = null, token = '';

  const headers = () => Object.assign({
    'User-Agent': UA, 'X-User-Agent': 'Model: MAG250; Link: WiFi',
    Cookie: 'mac=' + encodeURIComponent(mac) + '; stb_lang=en; timezone=' + encodeURIComponent(tz),
    Referer: root + '/c/', Accept: '*/*',
  }, token ? { Authorization: 'Bearer ' + token } : {});

  async function raw(ep, params) {
    const url = new URL(ep);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('JsHttpRequest', '1-xml');
    const r = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { code: r.status });
    const t = (await r.text()).trim();
    try { return JSON.parse(t).js; } catch (_) { return null; }
  }

  async function handshake() {
    const cands = [];
    if (/stalker_portal/i.test(src.portal)) cands.push(root + '/stalker_portal/server/load.php');
    cands.push(root + '/portal.php', root + '/stalker_portal/server/load.php', root + '/c/portal.php');
    const list = [...new Set(endpoint ? [endpoint, ...cands] : cands)];
    let last = null;
    for (const ep of list) {
      token = '';
      let js;
      try { js = await raw(ep, { type: 'stb', action: 'handshake', token: '' }); } catch (e) { last = e; continue; }
      if (!js || !js.token) continue;
      endpoint = ep; token = js.token;
      try {
        await raw(ep, { type: 'stb', action: 'get_profile', hd: '1', ver: 'ImageDescription: 0.2.18-r23-250; PORTAL version: 5.6.1', num_banks: '2', sn: serial,
          stb_type: 'MAG250', image_version: '218', auth_second_step: '1', hw_version: '1.7-BD-00', not_valid_token: '0', device_id: deviceId, device_id2: deviceId, signature: '', metrics: '' });
      } catch (_) {}
      return;
    }
    throw new Error(last && last.code ? 'o portal recusou o acesso (' + last.code + '); confira se o MAC está liberado' : 'não encontrei um portal Stalker nesse endereço');
  }

  async function api(params) {
    if (!token || !endpoint) await handshake();
    let js, err;
    try { js = await raw(endpoint, params); } catch (e) { err = e; }
    if (err && err.code !== 401 && err.code !== 403) throw err;
    if (err || js == null || js === false) { await handshake(); js = await raw(endpoint, params); }
    return js;
  }

  const logo = (s) => (!s ? '' : /^http/i.test(s) ? s : s.startsWith('/') ? root + s : root + '/stalker_portal/misc/logos/320/' + s);

  /** catalogo (so ao vivo) para o emulador Xtream */
  async function catalog() {
    const genres = await api({ type: 'itv', action: 'get_genres' }).catch(() => []);
    const js = await api({ type: 'itv', action: 'get_all_channels' });
    const chans = (js && js.data) || (Array.isArray(js) ? js : []);
    const cats = (Array.isArray(genres) ? genres : []).filter((g) => g && g.id !== '*' && g.title).map((g) => ({ id: String(g.id), name: g.title }));
    const items = chans.map((c) => ({
      id: String(c.id), name: c.name, num: c.number, icon: logo(c.logo), cat: String(c.tv_genre_id || ''), epg: c.xmltv_id || '', ext: 'ts',
      resolve: () => createLink(c.cmd),
    }));
    return { name: src.name || 'Portal', live: { cats, items }, vod: { cats: [], items: [] }, series: { cats: [], shows: [] } };
  }

  async function createLink(cmd) {
    const js = await api({ type: 'itv', action: 'create_link', cmd, forced_storage: 'undefined', disable_ad: '0', download: '0' });
    let url = String((js && js.cmd) || cmd || '').trim();
    for (const pre of ['ffmpeg ', 'ffrt ', 'auto ']) if (url.toLowerCase().startsWith(pre)) url = url.slice(pre.length).trim();
    if (!url.includes('://')) throw new Error('o portal não gerou o link deste canal');
    return url;
  }

  return { catalog, createLink };
}

module.exports = { createStalker, fnv64b36 };
