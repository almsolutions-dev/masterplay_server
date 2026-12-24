'use strict';
/*
 * MKV para aparelhos da Apple: o Safari toca H.264/HEVC + AAC/AC-3, mas nao abre Matroska. Aqui o
 * mesmo video vira HLS (fMP4) sem recodificar: cada trecho e lido do arquivo e reembalado na hora
 * do pedido. Nada e gravado em disco e nao precisa de ffmpeg.
 *
 * Os trechos comecam num quadro-chave do indice (Cues) e vao, na ordem do arquivo, ate o proximo:
 * nenhum pacote se perde nem se repete na emenda.
 */
const fs = require('fs');

const SEG = 6;          // segundos (minimo) por trecho
const SHIFT = 0.25;     // folga entre decodificar e mostrar (quadros B), igual para video e audio
const VT = 90000;       // relogio do video
const MAX_READ = 200e6;
const ID = { EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Info: 0x1549a966, Tracks: 0x1654ae6b, Cues: 0x1c53bb6b, Cluster: 0x1f43b675 };
const no = (m) => Object.assign(new Error(m), { unsupported: true });

// ---------- EBML ----------
function vint(b, p, id) {
  const f = b[p]; if (!f) return null; // 0 ou fim do buffer
  const n = Math.clz32(f) - 23;
  if (p + n > b.length) return null;
  let v = id ? f : f & (0xff >> n), ones = !id && v === (0xff >> n);
  for (let i = 1; i < n; i++) { v = v * 256 + b[p + i]; if (b[p + i] !== 0xff) ones = false; }
  return { v: ones ? -1 : v, n }; // -1: tamanho desconhecido
}
function head(b, p) {
  const i = vint(b, p, true); if (!i) return null;
  const s = vint(b, p + i.n); if (!s) return null;
  return { id: i.v, size: s.v, data: p + i.n + s.n };
}
function* kids(b, from = 0, to = b.length) {
  for (let p = from; p < to;) { const h = head(b, p); if (!h || h.size < 0 || h.data + h.size > to) return; yield Object.assign(h, { b: b.subarray(h.data, h.data + h.size) }); p = h.data + h.size; }
}
const uint = (b) => b.reduce((v, x) => v * 256 + x, 0);
const float = (b) => (b.length === 4 ? b.readFloatBE(0) : b.length === 8 ? b.readDoubleBE(0) : 0);

async function read(fh, pos, len) {
  if (len < 0 || len > MAX_READ) throw no('trecho grande demais');
  const b = Buffer.allocUnsafe(len);
  let n = 0;
  while (n < len) { const r = await fh.read(b, n, len - n, pos + n); if (!r.bytesRead) break; n += r.bytesRead; }
  return b.subarray(0, n);
}

function track(b) {
  const t = { num: 0, type: 0, codec: '', priv: null, dur: 0, def: true, lang: '', w: 0, h: 0, dw: 0, dh: 0, rate: 8000, ch: 1, prefix: null, bad: '' };
  let unit = 0;
  for (const e of kids(b)) switch (e.id) {
    case 0xd7: t.num = uint(e.b); break;
    case 0x83: t.type = uint(e.b); break;
    case 0x86: t.codec = e.b.toString('latin1').replace(/\0+$/, ''); break;
    case 0x63a2: t.priv = Buffer.from(e.b); break;
    case 0x23e383: t.dur = uint(e.b) / 1e9; break;
    case 0x88: t.def = !!uint(e.b); break;
    case 0x22b59c: case 0x22b59d: t.lang = e.b.toString('latin1'); break;
    case 0xe0: for (const v of kids(e.b)) { if (v.id === 0xb0) t.w = uint(v.b); if (v.id === 0xba) t.h = uint(v.b); if (v.id === 0x54b0) t.dw = uint(v.b); if (v.id === 0x54ba) t.dh = uint(v.b); if (v.id === 0x54b2) unit = uint(v.b); } break;
    case 0xe1: for (const a of kids(e.b)) { if (a.id === 0xb5) t.rate = float(a.b); if (a.id === 0x9f) t.ch = uint(a.b); } break;
    case 0x6d80: // compressao: so a de cabecalho (prefixo fixo) e comum e barata
      for (const enc of kids(e.b)) for (const c of kids(enc.b)) {
        if (c.id === 0x5035) t.bad = 'arquivo criptografado';
        if (c.id === 0x5034) { let algo = 0, set = Buffer.alloc(0); for (const x of kids(c.b)) { if (x.id === 0x4254) algo = uint(x.b); if (x.id === 0x4255) set = Buffer.from(x.b); } if (algo === 3) t.prefix = set; else t.bad = 'faixa comprimida'; }
      }
  }
  if (unit > 2) t.dw = t.dh = 0;
  return t;
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
/** prepara a faixa de audio: relogio e amostras por pacote (AC-3 depende do 1o pacote) */
function audioSetup(t, first) {
  if (t.codec.startsWith('A_AAC')) {
    if (!t.priv || t.priv.length < 2) throw no('AAC sem configuração');
    const i = ((t.priv[0] & 7) << 1) | (t.priv[1] >> 7);
    return { rate: AAC_RATES[i] || Math.round(t.rate), per: 1024, entry: ['mp4a', esds(0x40, t.priv)] };
  }
  if (t.codec === 'A_MPEG/L3') return { rate: Math.round(t.rate), per: t.rate < 32000 ? 576 : 1152, entry: ['mp4a', esds(0x6b)] };
  const f = first;
  if (!f || f.length < 8 || f.readUInt16BE(0) !== 0x0b77) throw no('áudio ' + t.codec);
  if (t.codec.startsWith('A_AC3')) {
    const fscod = f[4] >> 6, code = (f[4] & 63) >> 1, bsid = f[5] >> 3, bsmod = f[5] & 7, acmod = f[6] >> 5;
    let bit = 3 + (acmod & 1 && acmod !== 1 ? 2 : 0) + (acmod & 4 ? 2 : 0) + (acmod === 2 ? 2 : 0);
    const lfe = (f.readUInt16BE(6) >> (15 - bit)) & 1, v = (fscod << 22) | (bsid << 17) | (bsmod << 14) | (acmod << 11) | (lfe << 10) | (code << 5);
    return { rate: [48000, 44100, 32000][fscod] || 48000, per: 1536, entry: ['ac-3', box('dac3', Buffer.from([v >> 16, (v >> 8) & 255, v & 255]))] };
  }
  const fscod = f[4] >> 6, nb = fscod === 3 ? 3 : (f[4] >> 4) & 3, acmod = (f[4] >> 1) & 7, lfe = f[4] & 1, bsid = f[5] >> 3;
  const per = 256 * [1, 2, 3, 6][nb], rate = fscod === 3 ? [24000, 22050, 16000][(f[4] >> 4) & 3] || 24000 : [48000, 44100, 32000][fscod];
  const kbps = Math.min(8191, Math.round(f.length * 8 * rate / per / 1000));
  return { rate, per, entry: ['ec-3', box('dec3', Buffer.from([kbps >> 5, (kbps & 31) << 3, (fscod << 6) | (bsid << 1), (acmod << 1) | lfe, 0]))] };
}

// ---------- MP4 ----------
const u16 = (...v) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeUInt16BE(x & 0xffff, i * 2)); return b; };
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(v)))); return b; };
function box(type, ...parts) { const n = parts.reduce((s, p) => s + p.length, 8); return Buffer.concat([u32(n), Buffer.from(type, 'latin1'), ...parts], n); }
const full = (type, ver, flags, ...parts) => box(type, u32((ver << 24) | flags), ...parts);
function esds(oti, dsi) {
  const d = (tag, ...p) => { const b = Buffer.concat(p); return Buffer.concat([Buffer.from([tag, 0x80, 0x80, 0x80 | (b.length >> 7), b.length & 127]), b]); };
  return full('esds', 0, 0, d(3, Buffer.from([0, 2, 0]), d(4, Buffer.from([oti, 0x15, 0, 0, 0]), u32(0, 0), ...(dsi ? [d(5, dsi)] : [])), d(6, Buffer.from([2]))));
}
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
function initSegment(m) {
  const { video: v, audio: a } = m;
  const trak = (id, ts, isV, entry) => box('trak',
    full('tkhd', 0, 3, u32(0, 0, id, 0, 0, 0, 0), u16(0, 0, isV ? 0 : 0x100, 0), MATRIX, u32(isV ? Math.round((v.par || 1) * v.w) * 65536 : 0, isV ? v.h * 65536 : 0)),
    box('mdia', full('mdhd', 0, 0, u32(0, 0, ts, 0), u16(0x55c4, 0)), full('hdlr', 0, 0, u32(0), Buffer.from(isV ? 'vide' : 'soun'), u32(0, 0, 0), Buffer.from('MasterPlay\0')),
      box('minf', isV ? full('vmhd', 0, 1, u16(0, 0, 0, 0)) : full('smhd', 0, 0, u32(0)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
        box('stbl', full('stsd', 0, 0, u32(1), entry), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0, 0)), full('stco', 0, 0, u32(0))))));
  const hevc = v.codec === 'V_MPEGH/ISO/HEVC';
  const vEntry = box(hevc ? 'hvc1' : 'avc1', u32(0), u16(0, 1), Buffer.alloc(16), u16(v.w, v.h), u32(0x480000, 0x480000, 0), u16(1), Buffer.alloc(32), u16(24, 0xffff), box(hevc ? 'hvcC' : 'avcC', v.priv),
    ...(v.par ? [box('pasp', u32(Math.round(v.par * 10000), 10000))] : []));
  const traks = [trak(1, VT, true, vEntry)], trex = [full('trex', 0, 0, u32(1, 1, 0, 0, 0))];
  if (a) { traks.push(trak(2, a.set.rate, false, box(a.set.entry[0], u32(0), u16(0, 1), u32(0, 0), u16(a.ch, 16, 0, 0), u32(a.set.rate * 65536), a.set.entry[1]))); trex.push(full('trex', 0, 0, u32(2, 1, 0, 0, 0))); }
  return Buffer.concat([box('ftyp', Buffer.from('iso6'), u32(0), Buffer.from('iso5iso6mp41')),
    box('moov', full('mvhd', 0, 0, u32(0, 0, 1000, 0, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, Buffer.alloc(24), u32(3)), ...traks, box('mvex', ...trex))]);
}

// ---------- leitura ----------
/** cabecalho, faixas e indice -> plano dos trechos */
async function open(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const el = async (p) => { const h = head(await read(fh, p, 16), 0); return h && Object.assign(h, { pos: p, data: p + h.data }); };
    const eb = await el(0);
    if (!eb || eb.id !== ID.EBML) throw no('não é um arquivo MKV');
    const seg = await el(eb.data + eb.size);
    if (!seg || seg.id !== ID.Segment) throw no('MKV danificado');
    const at = {}; let first = 0;
    for (let p = seg.data, i = 0; p < size && i < 100; i++) {
      const h = await el(p); if (!h) break;
      if (h.id === ID.Cluster) { first = h.pos; break; }
      if (h.size < 0) break;
      if (!at[h.id]) at[h.id] = h;
      if (h.id === ID.SeekHead) for (const s of kids(await read(fh, h.data, h.size))) { let id = 0, pos = -1; for (const x of kids(s.b)) { if (x.id === 0x53ab) id = uint(x.b); if (x.id === 0x53ac) pos = uint(x.b); } if (id === ID.Cues && pos >= 0) at.cues = seg.data + pos; }
      p = h.data + h.size;
    }
    const cuesEl = at[ID.Cues] || (at.cues && await el(at.cues));
    if (!first || !at[ID.Info] || !at[ID.Tracks]) throw no('MKV incompleto');
    if (!cuesEl || cuesEl.id !== ID.Cues) throw no('MKV sem índice');
    let scale = 1e6, dur = 0;
    for (const e of kids(await read(fh, at[ID.Info].data, at[ID.Info].size))) { if (e.id === 0x2ad7b1) scale = uint(e.b); if (e.id === 0x4489) dur = float(e.b); }
    const tracks = [...kids(await read(fh, at[ID.Tracks].data, at[ID.Tracks].size))].filter((e) => e.id === 0xae).map((e) => track(e.b));
    const video = tracks.find((t) => t.type === 1);
    if (!video || !['V_MPEG4/ISO/AVC', 'V_MPEGH/ISO/HEVC'].includes(video.codec) || !video.priv) throw no('vídeo ' + (video ? video.codec : 'ausente'));
    if (video.dw && video.dh) { const par = video.dw / video.w / (video.dh / video.h); if (Math.abs(par - 1) > 0.01) video.par = par; }
    const all = tracks.filter((t) => t.type === 2), can = all.filter((t) => /^A_(AAC|AC3|EAC3|MPEG\/L3)/.test(t.codec) && !t.bad);
    if (all.length && !can.length) throw no('áudio ' + all[0].codec);
    // uma faixa so: a dublada/portuguesa, senao a padrao do arquivo
    const audio = can.find((t) => /^(por|pt)/i.test(t.lang)) || can.find((t) => t.def) || can[0] || null;
    if (video.bad) throw no(video.bad);
    const cues = [];
    for (const c of kids(await read(fh, cuesEl.data, cuesEl.size))) {
      if (c.id !== 0xbb) continue;
      let t = -1;
      for (const x of kids(c.b)) {
        if (x.id === 0xb3) t = uint(x.b);
        if (x.id === 0xb7) { let n = 0, pos = -1; for (const y of kids(x.b)) { if (y.id === 0xf7) n = uint(y.b); if (y.id === 0xf1) pos = uint(y.b); } if (n === video.num && pos >= 0 && t >= 0) cues.push({ t, pos: seg.data + pos }); }
      }
    }
    cues.sort((a, b) => a.t - b.t);
    if (!cues.length) throw no('MKV sem índice de vídeo');
    const sec = scale / 1e9, cuts = [cues[0]];
    for (const c of cues) if ((c.t - cuts[cuts.length - 1].t) * sec >= SEG) cuts.push(c);
    const m = { file, size, sec, first, video, audio, cuts, dur: Math.max(dur * sec, cues[cues.length - 1].t * sec + 0.1) };
    if (audio) {
      const s = await collect(fh, m, 0);
      if (!s.a.length) throw no('áudio não encontrado no início');
      audio.t0 = s.a[0].t * sec;
      audio.set = audioSetup(audio, s.a[0].d);
    }
    m.init = initSegment(m);
    return m;
  } finally { await fh.close(); }
}

/** pacotes de um bloco (com ou sem "lacing") */
function frames(b, p, flags) {
  const mode = (flags >> 1) & 3;
  if (!mode) return [b.subarray(p)];
  const n = b[p++] + 1, sizes = [];
  if (mode === 2) { const s = Math.floor((b.length - p) / n); for (let i = 0; i < n; i++) sizes.push(s); }
  else {
    let sum = 0;
    for (let i = 0; i < n - 1; i++) {
      let s = 0;
      if (mode === 1) { let x; do { x = b[p++]; s += x; } while (x === 255); }
      else { const v = vint(b, p); if (!v) return []; p += v.n; s = i ? sizes[i - 1] + v.v - (2 ** (7 * v.n - 1) - 1) : v.v; }
      sizes.push(s); sum += s;
    }
    sizes.push(b.length - p - sum);
  }
  return sizes.map((s) => { const f = b.subarray(p, p + s); p += s; return f; });
}

/** le o trecho k -> { v: [{ t, key, d }], a: [{ t, d }] } na ordem do arquivo */
async function collect(fh, m, k) {
  const from = k ? m.cuts[k].pos : Math.min(m.first, m.cuts[0].pos), next = m.cuts[k + 1];
  let to = m.size;
  if (next) { const h = head(await read(fh, next.pos, 16), 0); to = Math.min(m.size, next.pos + (h && h.size > 0 ? h.data + h.size : 8e6)); }
  const b = await read(fh, from, to - from), out = { v: [], a: [] };
  let ct = 0, on = !k, stop = false;
  const block = (d, key) => {
    const n = vint(d, 0); if (!n) return;
    const t = ct + d.readInt16BE(n.n), flags = d[n.n + 2], isV = n.v === m.video.num;
    if (isV && next && t === next.t && (key ?? !!(flags & 0x80))) { stop = true; return; }
    if (isV && !on && t === m.cuts[k].t) on = true;
    if (!on || (!isV && !(m.audio && n.v === m.audio.num))) return;
    const fix = isV ? m.video.prefix : m.audio.prefix;
    for (let f of frames(d, n.n + 3, flags)) { if (fix && fix.length) f = Buffer.concat([fix, f]); if (isV) { if (out.v.length || t === m.cuts[k].t) out.v.push({ t, key: key ?? !!(flags & 0x80), d: f }); } else out.a.push({ t, d: f }); }
  };
  for (let p = 0; p < b.length && !stop;) {
    const h = head(b, p); if (!h) break;
    if (h.id === ID.Cluster) { p = h.data; continue; } // entra no cluster
    if (h.size < 0 || h.data + h.size > b.length) break;
    const d = b.subarray(h.data, h.data + h.size);
    if (h.id === 0xe7) ct = uint(d);
    else if (h.id === 0xa3) block(d);
    else if (h.id === 0xa0) { let blk = null, ref = false; for (const x of kids(d)) { if (x.id === 0xa1) blk = x.b; if (x.id === 0xfb) ref = true; } if (blk) block(blk, !ref); }
    p = h.data + h.size;
  }
  if (!out.v.length) throw new Error('trecho ' + k + ' sem vídeo');
  return out;
}

async function segment(m, k) {
  if (!m.cuts[k]) return null;
  const fh = await fs.promises.open(m.file, 'r');
  let s; try { s = await collect(fh, m, k); } finally { await fh.close(); }
  const tick = (t) => Math.round(t * m.sec * VT), shift = SHIFT * VT;
  // decodifica na ordem do arquivo, em instantes crescentes; "cts" leva cada quadro ao instante de mostrar
  const show = s.v.map((x) => tick(x.t)), dts = [...show].sort((x, y) => x - y);
  const gaps = dts.slice(1).map((x, i) => x - dts[i]).sort((x, y) => x - y), usual = Math.round(m.video.dur * VT) || gaps[gaps.length >> 1] || VT / 25;
  const vRun = Buffer.alloc(s.v.length * 16);
  s.v.forEach((x, i) => { vRun.writeUInt32BE(i + 1 < dts.length ? dts[i + 1] - dts[i] : usual, i * 16); vRun.writeUInt32BE(x.d.length, i * 16 + 4); vRun.writeUInt32BE(x.key ? 0x02000000 : 0x01010000, i * 16 + 8); vRun.writeUInt32BE(Math.max(0, show[i] + shift - dts[i]), i * 16 + 12); });
  const data = s.v.map((x) => x.d), vBytes = data.reduce((n, d) => n + d.length, 0);
  let aRun = null, aStart = 0;
  if (m.audio && s.a.length) {
    const { rate, per } = m.audio.set, t0 = m.audio.t0;
    // o MKV arredonda para milissegundos: encaixa na grade exata de pacotes, sem buracos na emenda
    aStart = Math.round((t0 + SHIFT) * rate) + per * Math.round((s.a[0].t * m.sec - t0) * rate / per);
    aRun = Buffer.alloc(s.a.length * 8);
    s.a.forEach((x, i) => { aRun.writeUInt32BE(per, i * 8); aRun.writeUInt32BE(x.d.length, i * 8 + 4); data.push(x.d); });
  }
  const moof = (vo, ao) => box('moof', full('mfhd', 0, 0, u32(k + 1)),
    box('traf', full('tfhd', 0, 0x020000, u32(1)), full('tfdt', 1, 0, u64(dts[0])), full('trun', 0, 0xf01, u32(s.v.length, vo), vRun)),
    ...(aRun ? [box('traf', full('tfhd', 0, 0x020020, u32(2, 0x02000000)), full('tfdt', 1, 0, u64(aStart)), full('trun', 0, 0x301, u32(s.a.length, ao), aRun))] : []));
  const n = moof(0, 0).length + 8, body = data.reduce((x, d) => x + d.length, 0);
  return Buffer.concat([moof(n, n + vBytes), u32(body + 8), Buffer.from('mdat'), ...data]);
}

function playlist(m, base) {
  const at = m.cuts.map((c) => c.t * m.sec), len = at.map((t, i) => Math.max(0.1, (i + 1 < at.length ? at[i + 1] : m.dur) - t));
  return ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:' + Math.ceil(Math.max(...len)), '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="' + base + '/init.mp4"',
    ...len.flatMap((d, i) => ['#EXTINF:' + d.toFixed(5) + ',', base + '/' + i + '.m4s']), '#EXT-X-ENDLIST', ''].join('\n');
}

const cache = new Map(); // arquivo + tamanho + data -> plano (promessa)
function plan(file, st) {
  const key = file + '|' + st.size + '|' + st.mtimeMs;
  let p = cache.get(key);
  if (!p) {
    p = open(file);
    cache.set(key, p);
    p.catch((e) => { if (!e.unsupported) cache.delete(key); });
    if (cache.size > 8) cache.delete(cache.keys().next().value);
  }
  return p;
}

/** Safari (Mac) e qualquer navegador de iPhone/iPad */
const isApple = (ua) => /iPhone|iPad|iPod/.test(ua || '') || (/Macintosh.*Safari\//.test(ua || '') && !/Chrome|Chromium|Edg|Firefox/.test(ua || ''));

module.exports = { plan, playlist, segment, isApple };
