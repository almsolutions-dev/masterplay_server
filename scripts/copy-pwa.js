#!/usr/bin/env node
'use strict';
// Copia o PWA do projeto masterplay_app para ./public (rode de novo a cada versao nova do PWA).
// Uso: npm run pwa [-- caminho/do/masterplay_app/public]
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const from = path.resolve(process.argv[2] || process.env.MASTERPLAY_APP_PUBLIC || path.join(root, '..', 'masterplay_app', 'public'));
const to = path.join(root, 'public');
if (!fs.existsSync(path.join(from, 'index.html'))) {
  console.error('Não achei o PWA em ' + from + '\nInforme a pasta: npm run pwa -- /caminho/masterplay_app/public');
  process.exit(1);
}
fs.rmSync(to + '.new', { recursive: true, force: true });
fs.cpSync(from, to + '.new', { recursive: true });
fs.rmSync(to, { recursive: true, force: true });
fs.renameSync(to + '.new', to);
console.log('PWA copiado de ' + from + ' para ' + to);
