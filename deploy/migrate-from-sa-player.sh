#!/bin/sh
# Troca o servidor antigo (sa-player) pelo MasterPlayServer no mesmo container, reaproveitando os dados.
# Rodar como root no servidor, depois de copiar este repositorio (com public/) para /opt/masterplay-server.
#   - db.json e config.json ficam onde estao (/opt/sa-player/data): nada e convertido nem sobrescrito
#   - antes, copia a pasta de dados para /opt/sa-player/data.bak-<data>
#   - volta atras: systemctl disable --now masterplay-server && systemctl enable --now sa-player
set -eu
DATA=/opt/sa-player/data
APP=/opt/masterplay-server
[ -f "$APP/src/server.js" ] || { echo "faltou copiar o servidor para $APP"; exit 1; }
[ -f "$APP/public/index.html" ] || { echo "faltou o PWA em $APP/public (npm run pwa antes de copiar)"; exit 1; }
BAK="$DATA.bak-$(date +%Y%m%d-%H%M%S)"
cp -a "$DATA" "$BAK"
echo "copia dos dados: $BAK"
chown -R saplayer:saplayer "$APP"
cat > /etc/systemd/system/masterplay-server.service <<UNIT
[Unit]
Description=MasterPlayServer
After=network-online.target
Wants=network-online.target

[Service]
User=saplayer
WorkingDirectory=$APP
Environment=NODE_ENV=production HOST=0.0.0.0 PORT=8787 MASTERPLAY_DATA=$DATA MASTERPLAY_MDNS=0
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl disable --now sa-player
systemctl enable --now masterplay-server
sleep 2
if curl -fsS http://127.0.0.1:8787/api/health | grep -q '"api":3'; then
  echo "MasterPlayServer no ar."
else
  echo "nao respondeu: voltando para o servidor antigo"
  systemctl disable --now masterplay-server
  systemctl enable --now sa-player
  exit 1
fi
