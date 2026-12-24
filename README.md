# MasterPlayServer

O servidor da casa para o MasterPlay. Roda num PC com Windows ou Linux (ou num container), com
**Node.js 18 ou mais novo e nenhuma dependência**. Tudo se configura pelo navegador, em
`http://<ip-do-servidor>:8787/admin`.

O app Android funciona sem ele. Quando o app encontra o servidor na rede, passa a guardar perfis,
progresso, listas, fontes e controle parental aqui e sincroniza tudo entre os aparelhos.

## O que ele faz

| Recurso | Onde |
|---|---|
| PWA (o MasterPlay no navegador da TV, celular ou PC) | `/` |
| Painel: configuração, uso e saúde do servidor (senha criada no primeiro acesso) | `/admin` |
| Casa: fontes, perfis, histórico, favoritos/listas e controle parental | `/api/account`, `/api/watch`, `/api/prefs` |
| Chaves do TMDB e das legendas (Wyzie, OpenSubtitles, SubDL) | painel → Chaves |
| Identidade do aparelho (headers enviados ao provedor IPTV) | painel → Casas |
| Listas M3U e portais Stalker como API Xtream (para o PWA) | `/src/<casa>/<fonte>/player_api.php` |
| Guia de programação (XMLTV, inclusive `.gz`) | `POST /api/epg` |
| Biblioteca local de filmes e séries (MP4/MKV…) | `/vod` (usuário e senha `local`) |
| Downloads para a biblioteca (link direto e torrent), arquivos e espaço em disco | painel → Downloads, Arquivos |
| Anúncio na rede (o app acha o servidor sozinho) | mDNS `_masterplay._tcp` |

## Instalação

```sh
git clone <este repositório> masterplay-server
cd masterplay-server
npm run pwa      # copia o PWA de ../masterplay_app/public (ou: npm run pwa -- /caminho/public)
npm start        # http://localhost:8787  e  http://localhost:8787/admin
```

- **Windows:** dê dois cliques em `start.bat`.
- **Linux:** `./start.sh`. Para iniciar junto com o sistema, use `deploy/masterplay-server.service` (instruções no arquivo).

### Variáveis

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `8787` | porta HTTP (o app procura nesta) |
| `HOST` | `0.0.0.0` | interface |
| `MASTERPLAY_DATA` | `./data` | pasta dos dados |
| `MASTERPLAY_PUBLIC` | `./public` | pasta do PWA |
| `MASTERPLAY_MEDIA` | `<dados>/midia` | onde o painel sugere criar pastas novas |
| `MASTERPLAY_ARIA2` | `aria2c` | programa usado nos torrents |
| `MASTERPLAY_MDNS` | ligado | `0` desliga o anúncio mDNS |
| `TMDB_API_KEY`, `WYZIE_API_KEY`, `OPENSUBTITLES_API_KEY`, `SUBDL_API_KEY` | | chaves (têm prioridade sobre o painel) |

## Dados

Tudo fica em `data/`:

- `db.json`: as casas. É o mesmo formato do servidor antigo (`sa-player`), então dá para apontar
  `MASTERPLAY_DATA` para a pasta de dados de uma instalação existente, sem converter nada.
  Se o arquivo estiver ilegível, ele é copiado para `db.json.corrompido-*` antes de começar vazio.
- `config.json`: as chaves, a senha do painel (scrypt), o nome do servidor e as bibliotecas de VOD.
- `downloads.json`: a fila de downloads. `aria2/`: configuração e rede DHT dos torrents. `midia/`: pastas criadas pelo painel.
- `metrics.json`: tempo assistido, pico e tráfego por hora, dos últimos 31 dias (visão geral do painel).
- `subs/`: legendas já convertidas. `sources/`: cópias das listas M3U. `diag.log`: diagnósticos do player.

## Biblioteca local

No painel → Biblioteca, adicione as pastas. As regras de leitura são:

- **Filmes:** o nome e o ano vêm do arquivo ou da pasta (`Matrix (1999)/Matrix.1999.1080p.mkv` → *Matrix (1999)*).
- **Séries:** pelo `S01E02` (ou `1x02`) no nome. A série é a primeira pasta dentro da biblioteca.
- **Capas que faltam:** com a chave do TMDB, o servidor procura pelo nome e ano e salva junto do vídeo.
- **Capas:** `poster.jpg`, `folder.jpg`, `cover.jpg` ou um `.jpg` com o mesmo nome do vídeo.

No app, adicione a fonte **Servidor local**. Em outros apps Xtream, use
`http://<ip>:8787/vod` com usuário e senha `local`. A lista completa em M3U está em `/vod/get.php`.

Os arquivos são servidos como estão, e o aparelho precisa saber tocar o formato. A exceção é o MKV em
iPhone, iPad e Safari, que não abrem esse formato: o servidor o entrega em HLS, sem recodificar, quando o vídeo
é H.264/HEVC e o áudio é AAC, AC-3, E-AC-3 ou MP3 (uma faixa: a em português, senão a padrão). O ffmpeg é
opcional: o painel só informa se ele existe.

## Downloads e arquivos

- **Criar pasta:** painel → Biblioteca → *Criar pasta nova*. A pasta é criada no servidor e já entra na biblioteca.
- **Link direto (http/https):** não precisa de nada instalado. Se a conexão cair, continua de onde parou quando o site permite.
- **Torrent (magnet, link ou arquivo `.torrent`):** precisa do aria2 (`apt install aria2`). Ao terminar, não continua semeando.
- **Arquivos:** renomeia e exclui o que está na biblioteca. A extensão é mantida; excluir não tem volta.

São até 3 downloads por vez, e a fila continua depois de reiniciar. O que está incompleto fica numa pasta
oculta `.masterplay-*` e só aparece no app quando termina. O servidor sempre deixa 500 MB livres no disco.

Se algo falhar, o painel mostra o que aconteceu, o que fazer e o detalhe técnico. Ele também testa a cada minuto
se a pasta de dados aceita gravação e avisa em todas as telas quando não aceita.

Em máquinas virtuais e containers com disco *thin* (o padrão do Proxmox), o espaço livre mostrado é o do disco
virtual: o armazenamento do host pode encher antes, e o servidor não tem como ver isso.

O serviço precisa poder gravar nas pastas da biblioteca. Com `ProtectSystem=strict` no systemd, inclua as que
ficam fora da pasta de dados em `ReadWritePaths`.

## Testes

```sh
npm test
```

Os testes sobem o servidor numa pasta temporária e numa porta livre. Nunca usam a porta 8787 nem
os dados reais.

## Limites conhecidos

- No PWA, portais Stalker entram só com os canais ao vivo. Filmes e séries do portal ficam no app Android.
- Uma lista M3U importada de um arquivo do aparelho só existe naquele aparelho. Para usá-la no
  navegador, cadastre a lista por URL.
- As rotas `/api/subs/keys` e `/api/subs/test` continuam abertas na rede, como no servidor antigo,
  porque a tela de Configurações do PWA as usa.
