'use strict';
/*
 * Anuncio mDNS/DNS-SD "_masterplay._tcp.local" (o app Android acha o servidor sem varrer a rede).
 * Responder minimo em JS puro: responde PTR/SRV/TXT/A e se anuncia ao iniciar. Se a porta 5353
 * estiver ocupada sem compartilhamento, so registra no log: o app ainda acha o servidor pela
 * varredura da rede.
 */
const dgram = require('dgram');
const os = require('os');

const GROUP = '224.0.0.251';
const PORT = 5353;
const T_A = 1, T_PTR = 12, T_TXT = 16, T_SRV = 33, T_ANY = 255;
const SERVICE = '_masterplay._tcp.local';

function encName(name) {
  const parts = name.replace(/\.$/, '').split('.');
  const bufs = parts.map((p) => { const b = Buffer.from(p, 'utf8'); return Buffer.concat([Buffer.from([b.length]), b]); });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function readName(buf, off) {
  const labels = [];
  let jumped = false, end = off, guard = 0;
  while (guard++ < 128) {
    const len = buf[off];
    if (len === undefined) throw new Error('nome truncado');
    if (len === 0) { off++; break; }
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | buf[off + 1];
      if (!jumped) end = off + 2;
      jumped = true; off = ptr; continue;
    }
    labels.push(buf.toString('utf8', off + 1, off + 1 + len));
    off += 1 + len;
  }
  return { name: labels.join('.'), next: jumped ? end : off };
}

function parseQuery(buf) {
  if (buf.length < 12) return null;
  const id = buf.readUInt16BE(0), flags = buf.readUInt16BE(2), qd = buf.readUInt16BE(4);
  if (flags & 0x8000) return null; // e resposta, nao pergunta
  const questions = [];
  let off = 12;
  for (let i = 0; i < qd; i++) {
    const { name, next } = readName(buf, off);
    const type = buf.readUInt16BE(next), cls = buf.readUInt16BE(next + 2);
    questions.push({ name: name.toLowerCase(), type, unicast: !!(cls & 0x8000) });
    off = next + 4;
  }
  return { id, questions };
}

function rr(name, type, ttl, data, flush) {
  const n = encName(name);
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(flush ? 0x8001 : 0x0001, 2);
  h.writeUInt32BE(ttl, 4);
  h.writeUInt16BE(data.length, 8);
  return Buffer.concat([n, h, data]);
}

function buildResponse({ id = 0, instance, host, port, ips, txt }, which) {
  const answers = [], extra = [];
  const ptr = rr(SERVICE, T_PTR, 4500, encName(instance));
  const srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, port >> 8, port & 255]), encName(host)]);
  const srv = rr(instance, T_SRV, 120, srvData, true);
  const txtData = Buffer.concat(Object.entries(txt).map(([k, v]) => { const b = Buffer.from(k + '=' + v); return Buffer.concat([Buffer.from([b.length]), b]); }));
  const txtR = rr(instance, T_TXT, 4500, txtData, true);
  const as = ips.map((ip) => rr(host, T_A, 120, Buffer.from(ip.split('.').map(Number)), true));
  if (which === 'ptr') { answers.push(ptr); extra.push(srv, txtR, ...as); }
  else if (which === 'instance') { answers.push(srv, txtR); extra.push(...as); }
  else if (which === 'host') answers.push(...as);
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0); h.writeUInt16BE(0x8400, 2); h.writeUInt16BE(0, 4);
  h.writeUInt16BE(answers.length, 6); h.writeUInt16BE(0, 8); h.writeUInt16BE(extra.length, 10);
  return Buffer.concat([h, ...answers, ...extra]);
}

function lanIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

function startMdns({ port, name }) {
  const label = String(os.hostname() || 'servidor').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'servidor';
  const info = () => ({ instance: (name || 'MasterPlay') + ' (' + label + ').' + SERVICE, host: 'masterplay-' + label + '.local', port, ips: lanIPv4(),
    txt: { app: 'masterplay', api: '2', path: '/' } });
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const send = (buf, addr, p) => sock.send(buf, 0, buf.length, p || PORT, addr || GROUP, () => {});
  sock.on('error', (e) => { console.warn('mDNS desligado (' + e.message + '); o app ainda acha o servidor pela varredura da rede'); try { sock.close(); } catch (_) {} });
  sock.on('message', (msg, rinfo) => {
    let q;
    try { q = parseQuery(msg); } catch (_) { return; }
    if (!q) return;
    const i = info();
    for (const qq of q.questions) {
      let which = null;
      if (qq.name === SERVICE.toLowerCase() && (qq.type === T_PTR || qq.type === T_ANY)) which = 'ptr';
      else if (qq.name === i.instance.toLowerCase() && [T_SRV, T_TXT, T_ANY].includes(qq.type)) which = 'instance';
      else if (qq.name === i.host.toLowerCase() && (qq.type === T_A || qq.type === T_ANY)) which = 'host';
      if (!which) continue;
      // pergunta "legada" (porta != 5353): responde direto, com o mesmo id
      if (rinfo.port !== PORT) send(buildResponse(Object.assign({ id: q.id }, i), which), rinfo.address, rinfo.port);
      else if (qq.unicast) send(buildResponse(i, which), rinfo.address, rinfo.port);
      else send(buildResponse(i, which));
    }
  });
  sock.bind(PORT, () => {
    try {
      sock.setMulticastTTL(255);
      sock.setMulticastLoopback(true);
      const ips = lanIPv4();
      if (!ips.length) sock.addMembership(GROUP);
      for (const ip of ips) { try { sock.addMembership(GROUP, ip); } catch (_) {} }
    } catch (e) { console.warn('mDNS: ' + e.message); }
    const announce = () => send(buildResponse(info(), 'ptr'));
    announce(); setTimeout(announce, 1000).unref(); setTimeout(announce, 3000).unref();
  });
  return { close: () => { try { sock.close(); } catch (_) {} }, info };
}

module.exports = { startMdns, buildResponse, parseQuery, encName, readName, SERVICE };
