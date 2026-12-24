'use strict';
/*
 * /api/meta: sinopse, elenco, trailer e temporadas (TMDB; sem chave, series pelo TVMaze).
 * resolveIds: ids TMDB/IMDb para as legendas (mesmo cache).
 * Portado do servidor antigo sem mudancas de comportamento.
 */
const { sendCors } = require('../util');

function createMeta({ config }) {
  const tmdbKey = () => config.tmdbKey();
  const META_CACHE = new Map(); // chave -> { t, v }
  const META_TTL = 24 * 3600 * 1000;
  function metaCacheGet(k) {
    const e = META_CACHE.get(k);
    if (!e || Date.now() - e.t > META_TTL) return undefined;
    return e.v;
  }
  function metaCacheSet(k, v) {
    META_CACHE.set(k, { t: Date.now(), v });
    if (META_CACHE.size > 3000) META_CACHE.delete(META_CACHE.keys().next().value);
  }
  async function getJson(url, headers = {}) {
    const r = await fetch(url, { headers: Object.assign({ Accept: 'application/json' }, headers), signal: AbortSignal.timeout(12000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function tmdb(pathname, params = {}) {
    const key = tmdbKey();
    if (!key) return null;
    const u = new URL((process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3') + pathname);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
    const headers = {};
    if (key.length > 60) headers.Authorization = 'Bearer ' + key; else u.searchParams.set('api_key', key);
    return getJson(u.toString(), headers);
  }
  const TMDB_IMG = process.env.TMDB_IMG_BASE || 'https://image.tmdb.org/t/p/';
  const img = (p, size) => (p ? TMDB_IMG + size + p : '');
  const normTitle = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function pickResult(results, q, year, dateKey) {
    if (!results || !results.length) return null;
    const nq = normTitle(q);
    const score = (r) => {
      let s = 0;
      const names = [r.title, r.name, r.original_title, r.original_name].map(normTitle);
      if (names.includes(nq)) s += 10;
      const y = String(r[dateKey] || '').slice(0, 4);
      if (year && y === String(year)) s += 8;
      else if (year && y && Math.abs(+y - +year) === 1) s += 3;
      s += Math.min(5, Math.log10((r.popularity || 0) + 1) * 2);
      return s;
    };
    // so aceita resultado cujo nome realmente bate com o titulo (evita sinopse de outro filme)
    const qTok = nq.split(' ').filter(Boolean);
    const matches = (r) => [r.title, r.name, r.original_title, r.original_name].map(normTitle).filter(Boolean).some((n) => {
      if (n === nq || n.startsWith(nq + ' ') || nq.startsWith(n + ' ')) return true;
      const nTok = new Set(n.split(' '));
      const common = qTok.filter((t) => nTok.has(t)).length;
      return common / Math.max(qTok.length, nTok.size) >= 0.6;
    });
    const ok = results.filter(matches);
    if (!ok.length) return null;
    return ok.map((r) => [score(r), r]).sort((a, b) => b[0] - a[0])[0][1];
  }
  function pickTrailer(videos) {
    const list = ((videos && videos.results) || []).filter((v) => v.site === 'YouTube' && v.key);
    const rank = (v) => (v.type === 'Trailer' ? 0 : v.type === 'Teaser' ? 1 : 2) * 10 + (v.iso_639_1 === 'pt' ? 0 : v.iso_639_1 === 'en' ? 1 : 2) * 3 + (v.official ? 0 : 1);
    const best = list.sort((a, b) => rank(a) - rank(b))[0];
    return best ? { key: best.key, name: best.name || 'Trailer', lang: best.iso_639_1 || '' } : null;
  }
  async function tmdbDetails(kind, q, year, tmdbId) {
    const t = kind === 'tv' ? 'tv' : 'movie';
    let id = tmdbId;
    if (!id) {
      const search = (yr) => tmdb('/search/' + t, Object.assign({ query: q, language: 'pt-BR', include_adult: 'false' },
        yr ? (t === 'tv' ? { first_air_date_year: yr } : { year: yr }) : {}));
      let sr = await search(year);
      if ((!sr || !sr.results || !sr.results.length) && year) sr = await search('');
      const best = pickResult(sr && sr.results, q, year, t === 'tv' ? 'first_air_date' : 'release_date');
      if (!best) return null;
      id = best.id;
    }
    const d = await tmdb('/' + t + '/' + id, { language: 'pt-BR', append_to_response: 'videos,credits,external_ids', include_video_language: 'pt,en,null' });
    if (!d) return null;
    let overview = d.overview || '', tagline = d.tagline || '';
    if (!overview) {
      const en = await tmdb('/' + t + '/' + id, { language: 'en-US' }).catch(() => null);
      if (en) { overview = en.overview || ''; tagline = tagline || en.tagline || ''; }
    }
    const crew = (d.credits && d.credits.crew) || [];
    return {
      source: 'tmdb', kind: t, tmdbId: d.id,
      title: d.title || d.name || q, originalTitle: d.original_title || d.original_name || '',
      overview, tagline,
      year: String(d.release_date || d.first_air_date || '').slice(0, 4),
      runtime: d.runtime || (Array.isArray(d.episode_run_time) && d.episode_run_time[0]) || 0,
      genres: (d.genres || []).map((g) => g.name),
      rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : 0, votes: d.vote_count || 0,
      imdbId: (d.external_ids && d.external_ids.imdb_id) || d.imdb_id || '',
      poster: img(d.poster_path, 'w500'), backdrop: img(d.backdrop_path, 'w1280'),
      cast: ((d.credits && d.credits.cast) || []).slice(0, 12).map((c) => ({ name: c.name, character: c.character || '', photo: img(c.profile_path, 'w185') })),
      director: t === 'tv' ? (d.created_by || []).map((c) => c.name).join(', ') : crew.filter((c) => c.job === 'Director').map((c) => c.name).join(', '),
      trailer: pickTrailer(d.videos),
      seasons: t === 'tv' ? (d.seasons || []).map((s) => ({ n: s.season_number, name: s.name, episodes: s.episode_count, poster: img(s.poster_path, 'w342'), overview: s.overview || '' })) : undefined,
      status: d.status || '',
    };
  }
  async function tmdbSeason(tmdbId, n) {
    const d = await tmdb('/tv/' + tmdbId + '/season/' + n, { language: 'pt-BR' });
    if (!d) return null;
    let eps = d.episodes || [];
    // sinopse em ingles onde nao houver traducao
    if (eps.some((e) => !e.overview)) {
      const en = await tmdb('/tv/' + tmdbId + '/season/' + n, { language: 'en-US' }).catch(() => null);
      const byNum = new Map(((en && en.episodes) || []).map((e) => [e.episode_number, e]));
      eps = eps.map((e) => (e.overview || !byNum.get(e.episode_number) ? e : Object.assign({}, e, { overview: byNum.get(e.episode_number).overview, overviewLang: 'en' })));
    }
    return {
      source: 'tmdb', season: d.season_number, name: d.name || '', overview: d.overview || '',
      episodes: eps.map((e) => ({ n: e.episode_number, name: e.name || '', overview: e.overview || '', overviewLang: e.overviewLang || 'pt',
        still: img(e.still_path, 'w300'), date: e.air_date || '', runtime: e.runtime || 0, rating: e.vote_average ? Math.round(e.vote_average * 10) / 10 : 0 })),
    };
  }
  // fallback sem chave (so series): TVMaze, aberto e sem cadastro (textos em ingles)
  const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  async function tvmazeDetails(q, year) {
    const list = await getJson('https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(q));
    const shows = (list || []).map((x) => x.show);
    const best = pickResult(shows.map((s) => Object.assign({}, s, { first_air_date: s.premiered || '', popularity: (s.weight || 0) })), q, year, 'first_air_date');
    if (!best) return null;
    const d = await getJson('https://api.tvmaze.com/shows/' + best.id + '?embed[]=episodes&embed[]=cast');
    if (!d) return null;
    const eps = (d._embedded && d._embedded.episodes) || [];
    const seasons = {};
    for (const e of eps) (seasons[e.season] = seasons[e.season] || []).push({ n: e.number, name: e.name || '', overview: stripHtml(e.summary), overviewLang: 'en',
      still: (e.image && (e.image.medium || e.image.original)) || '', date: e.airdate || '', runtime: e.runtime || 0, rating: (e.rating && e.rating.average) || 0 });
    return {
      source: 'tvmaze', kind: 'tv', tvmazeId: d.id, title: d.name, originalTitle: '', overview: stripHtml(d.summary), overviewLang: 'en', tagline: '',
      year: String(d.premiered || '').slice(0, 4), runtime: d.averageRuntime || d.runtime || 0, genres: d.genres || [],
      rating: (d.rating && d.rating.average) || 0, votes: 0, imdbId: (d.externals && d.externals.imdb) || '',
      poster: (d.image && d.image.original) || '', backdrop: '',
      cast: ((d._embedded && d._embedded.cast) || []).slice(0, 12).map((c) => ({ name: c.person.name, character: (c.character && c.character.name) || '', photo: (c.person.image && c.person.image.medium) || '' })),
      director: '', trailer: null, status: d.status || '',
      seasons: Object.keys(seasons).map((n) => ({ n: +n, name: 'Temporada ' + n, episodes: seasons[n].length, poster: '', overview: '' })),
      seasonData: seasons,
    };
  }
  async function handleMeta(req, res, urlObj) {
    sendCors(res);
    const sp = urlObj.searchParams;
    const kind = sp.get('kind') === 'tv' ? 'tv' : 'movie';
    const q = String(sp.get('q') || '').slice(0, 200).trim();
    const year = /^\d{4}$/.test(sp.get('year') || '') ? sp.get('year') : '';
    const tmdbId = /^\d+$/.test(sp.get('tmdb') || '') ? sp.get('tmdb') : '';
    const season = sp.get('season');
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': code === 200 ? 'public, max-age=3600' : 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (season != null) {
        if (!tmdbId || !/^\d+$/.test(season)) return send(400, { error: 'tmdb e season obrigatorios' });
        const ck = 'season|' + tmdbId + '|' + season;
        let v = metaCacheGet(ck);
        if (v === undefined) { v = await tmdbSeason(tmdbId, season); metaCacheSet(ck, v); }
        return send(200, v || { episodes: [] });
      }
      if (!q && !tmdbId) return send(400, { error: 'q obrigatorio' });
      const ck = kind + '|' + (tmdbId || normTitle(q) + '|' + year);
      let v = metaCacheGet(ck);
      if (v === undefined) {
        v = tmdbKey() ? await tmdbDetails(kind, q, year, tmdbId) : null;
        if (!v && kind === 'tv' && q) v = await tvmazeDetails(q, year).catch(() => null);
        metaCacheSet(ck, v);
      }
      return send(200, v ? Object.assign({ found: true, hasKey: !!tmdbKey() }, v) : { found: false, hasKey: !!tmdbKey() });
    } catch (e) {
      return send(502, { error: String(e && e.message || e) });
    }
  }

  /** detalhes pelo nome (capas da biblioteca local), com o mesmo cache */
  async function lookup(kind, q, year) {
    const ck = kind + '|' + normTitle(q) + '|' + (year || '');
    let v = metaCacheGet(ck);
    if (v === undefined) { v = await tmdbDetails(kind, q, year); metaCacheSet(ck, v); }
    return v;
  }

  // ids do titulo (TMDB / IMDb) para as legendas: mesmo cache do /api/meta
  async function resolveIds(kind, q, year, tmdbId) {
    const ck = kind + '|' + (tmdbId || normTitle(q) + '|' + year);
    let v = metaCacheGet(ck);
    if (v === undefined) {
      v = tmdbKey() ? await tmdbDetails(kind, q, year, tmdbId) : null;
      if (!v && kind === 'tv' && q) v = await tvmazeDetails(q, year).catch(() => null);
      metaCacheSet(ck, v);
    }
    if (!v) return tmdbId ? { tmdbId } : null;
    return { tmdbId: v.tmdbId || tmdbId || '', imdbId: v.imdbId || '' };
  }

  return { handleMeta, resolveIds, lookup, hasKey: () => !!tmdbKey() };
}

module.exports = { createMeta };
