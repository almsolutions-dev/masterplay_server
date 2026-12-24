'use strict';
/*
 * Falhas em linguagem de gente: o que aconteceu, o que fazer e o detalhe tecnico (para suporte).
 * E a vigia do servidor: testa de verdade se a pasta de dados aceita gravacao, porque um disco com
 * erro continua respondendo leituras e mostrando espaco livre.
 */
const fs = require('fs');
const path = require('path');
const { space } = require('./disk');

const HOST = 'Se o servidor roda no Proxmox ou em outra máquina virtual, confira se o armazenamento do host não encheu: o espaço livre mostrado aqui pode não existir lá.';
const DISK = {
  EROFS: ['o disco está bloqueado para gravação', 'O sistema faz isso quando o disco dá erro, ou quando a pasta não foi liberada para o serviço (ReadWritePaths no systemd). ' + HOST],
  EIO: ['o disco deu erro ao gravar', HOST + ' Se não for isso, o disco pode estar com defeito.'],
  TRAVADO: ['o disco parou de responder', HOST + ' Se não for isso, o disco pode estar com defeito.'],
  ENOSPC: ['o disco está cheio', 'Exclua algo em Arquivos ou aumente o disco, e tente de novo.'],
  EDQUOT: ['o limite de espaço deste usuário acabou', 'Exclua algo em Arquivos ou aumente o limite.'],
  EACCES: ['o servidor não tem permissão para gravar nesta pasta', 'Dê permissão de escrita ao usuário do serviço ou escolha outra pasta.'],
  EPERM: ['o servidor não tem permissão para gravar nesta pasta', 'Dê permissão de escrita ao usuário do serviço ou escolha outra pasta.'],
  ENOENT: ['a pasta não foi encontrada', 'Ela pode ter sido movida ou apagada, ou o disco não está conectado.'],
  ENOTDIR: ['o caminho não é uma pasta', 'Confira o caminho.'], EEXIST: ['já existe algo com esse nome', 'Use outro nome.'],
};
const AGAIN = 'O que já foi baixado foi mantido. Toque em "Tentar de novo" para continuar.';
const NET = [
  [/^(ENOTFOUND|EAI_AGAIN|EAI_FAIL)$/, 'o endereço do site não foi encontrado', 'Confira se o link está certo e se o servidor tem internet.'],
  [/^ECONNREFUSED$/, 'o site recusou a conexão', 'Ele pode estar fora do ar. Tente mais tarde.'],
  [/^(ENETUNREACH|EHOSTUNREACH)$/, 'o servidor não conseguiu chegar ao site', 'Confira a internet do servidor.'],
  [/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/, 'a conexão caiu durante o download', AGAIN],
  [/^(ETIMEDOUT|UND_ERR_\w*TIMEOUT)$/, 'o site demorou demais para responder', AGAIN],
  [/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/, 'o certificado de segurança do site é inválido', 'O site pode estar com problema. Procure outro link.'],
];
const HTTP = { 401: ['o site exige usuário e senha', 'Use um link que não peça login.'], 403: ['o site não autorizou o download', 'O link pode ter expirado ou exigir login. Gere um link novo.'], 404: ['o arquivo não existe mais nesse link', 'Procure outro link.'],
  410: ['o arquivo foi removido do site', 'Procure outro link.'], 429: ['o site limitou os downloads por enquanto', 'Espere alguns minutos e tente de novo.'] };
// codigos de saida do aria2 (https://aria2.github.io/manual/en/html/aria2c.html#exit-status)
const ARIA2 = { 2: 'ETIMEDOUT', 6: 'ECONNRESET', 9: 'ENOSPC', 15: 'EIO', 16: 'EIO', 17: 'EIO', 18: 'EIO', 19: 'ENOTFOUND' };

/** erro -> { text, hint, detail } */
function explain(e) {
  const c = (e && e.cause) || {}, code = String((e && e.code) || c.code || ''), raw = [code, (e && e.message) || String(e), c.message].filter(Boolean).join(' · ').slice(0, 300);
  const out = (text, hint, detail = raw) => ({ text, hint: hint || '', detail });
  if (e && e.fatal) return out(e.message, e.hint, e.detail || '');
  if (e && e.http) { const h = HTTP[e.http]; return h ? out(h[0], h[1]) : e.http >= 500 ? out('o site está com problema', 'Tente de novo mais tarde.') : out('o site recusou o download', 'Confira se o link ainda funciona no navegador.'); }
  if (DISK[code]) return out(DISK[code][0], DISK[code][1]);
  for (const [re, t, h] of NET) if (re.test(code)) return out(t, h);
  if (e && e.name === 'TimeoutError') return out('o programa de torrents (aria2) parou de responder', AGAIN);
  return out('o download falhou por um motivo inesperado', AGAIN);
}

/** grava e confirma no disco (fsync) um arquivo pequeno; -> null ou o erro. Nunca espera mais que "ms" */
const running = new Map(); // pasta -> teste em andamento (disco travado prende a thread: um por vez)
function probe(dir, ms = 10e3) {
  if (!running.has(dir)) {
    const f = path.join(dir, '.masterplay-teste');
    running.set(dir, (async () => {
      let fh;
      try { fh = await fs.promises.open(f, 'w'); await fh.writeFile('ok'); await fh.sync(); await fh.close(); fh = null; await fs.promises.unlink(f); return null; }
      catch (e) { if (fh) await fh.close().catch(() => {}); return e; }
    })().finally(() => running.delete(dir)));
  }
  let t;
  const late = new Promise((r) => { t = setTimeout(() => r(Object.assign(new Error('sem resposta em ' + ms / 1000 + ' s'), { code: 'TRAVADO' })), ms); });
  return Promise.race([running.get(dir), late]).finally(() => clearTimeout(t));
}

function createHealth({ dataDir, config, test = probe }) {
  let bad = null, since = 0, at = 0, checking = null;
  function check() {
    checking = checking || (async () => {
      try { fs.mkdirSync(dataDir, { recursive: true }); } catch (_) {}
      const e = await test(dataDir);
      if (e && !bad) { since = Date.now(); console.error('a pasta de dados não aceita gravação:', e.code || e.message); }
      if (!e && bad) console.log('a pasta de dados voltou a aceitar gravação');
      bad = e; at = Date.now(); checking = null;
    })();
    return checking;
  }
  check();
  const timer = setInterval(check, 60e3); timer.unref();

  async function report() {
    // com problema, confere mais vezes: o aviso some logo que o disco voltar
    if (!at || (bad && Date.now() - at > 10e3)) await check();
    const problems = [];
    if (bad) {
      const x = explain(bad);
      problems.push({ level: 'err', title: 'O servidor não está conseguindo salvar', text: x.text.charAt(0).toUpperCase() + x.text.slice(1) + '. Downloads não funcionam, e o que mudar agora (perfis, histórico, ajustes) pode se perder se o servidor reiniciar.', hint: x.hint, detail: x.detail, since });
    } else {
      const s = await space(dataDir);
      if (s && s.free < 1e9) problems.push({ level: 'warn', title: 'Pouco espaço em disco', text: 'Restam ' + Math.round(s.free / 1e6) + ' MB. Downloads novos podem ser recusados.', hint: 'Exclua algo em Arquivos para liberar espaço.', detail: '', since: 0 });
    }
    for (const l of config.read().vodLibraries || []) {
      try { if (fs.statSync(l.path).isDirectory()) continue; } catch (_) {}
      problems.push({ level: 'warn', title: 'A pasta "' + (l.name || l.path) + '" não foi encontrada', text: 'Os vídeos dela não aparecem no app.', hint: 'Confira se o disco está conectado, ou corrija o caminho em Biblioteca.', detail: l.path, since: 0 });
    }
    return { problems };
  }
  return { check, report, close() { clearInterval(timer); } };
}

module.exports = { explain, probe, createHealth, ARIA2 };
