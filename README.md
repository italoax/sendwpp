# sendwpp: API de WhatsApp do Gestor IXTV

Serviço Node.js que mantém as conexões de WhatsApp Web (biblioteca **Baileys**) e expõe uma API HTTP usada pelo **gestor**: envio de texto, mídia, áudio, cobrança Pix, Status (stories), vinculação de aparelho e consulta de números.

Este documento descreve o funcionamento, todas as rotas e as funções.

---

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Como rodar](#2-como-rodar)
3. [Variáveis de ambiente](#3-variáveis-de-ambiente)
4. [Rotas da API](#4-rotas-da-api)
5. [Arquivos e funções](#5-arquivos-e-funções)
6. [Fluxos importantes](#6-fluxos-importantes)
7. [Dados gravados em disco](#7-dados-gravados-em-disco)
8. [Testes](#8-testes)

---

## 1. Visão geral

```
 Gestor (painel)  ──HTTP + token──►  sendwpp  ──WebSocket──►  WhatsApp
       ▲                                │
       └──── webhook de entrega ◄───────┘   (✓ enviado, ✓✓ entregue, lido)
```

- **Uma sessão por aparelho.** Cada aparelho cadastrado no gestor tem um nome de sessão, por exemplo `u1-principal`. As credenciais ficam em `sessions/<sessão>/`.
- **Fila de envio por sessão.** Um envio de cada vez, com intervalo aleatório de 1 a 3 s, para reduzir o risco de banimento.
- **Confirmação de envio.** Toda mensagem espera o ACK do servidor do WhatsApp (um tique). Sem ACK, a resposta é `202 pending`, para o gestor não repetir às cegas.
- **Avisos de entrega.** Os eventos ✓✓ entregue, lido e reproduzido são repassados ao gestor por webhook.
- **Reconexão automática**, com espera crescente (2 s, 4 s, 8 s… até 30 s). As sessões salvas são restauradas quando o serviço sobe.

Stack: Node.js 22, Express 5, `@whiskeysockets/baileys` 7.0.2, `pino`, `qrcode`, `mupdf` (miniatura de PDF), `link-preview-js`.

---

## 2. Como rodar

```powershell
npm install
# .env com pelo menos API_TOKEN (obrigatório)
npm start        # node --v8-pool-size=1 src/server.js
npm test         # node --test  (todos os arquivos em test/)
```

- Sem `API_TOKEN`, **o serviço não inicia**. Para desenvolvimento local sem token, use `ALLOW_NO_TOKEN=1`. Essa liberação é ignorada em produção.
- Porta padrão: `3001`. **Atenção:** o backend do gestor em modo dev também usa a 3001. Para rodar os dois no mesmo PC, use `PORT=3005` (ou outra porta livre) no sendwpp.
- Encerramento (`SIGTERM`/`SIGINT`): o serviço para de aceitar envios novos (responde `503`), termina os que estão em andamento, fecha as conexões **sem logout** e espera as credenciais serem gravadas. Se passar de 25 s, encerra à força.

---

## 3. Variáveis de ambiente

| Variável | Padrão | Para que serve |
|---|---|---|
| `API_TOKEN` | — | **Obrigatória.** Token exigido em todas as rotas, exceto `/health`. Aceito no cabeçalho `token` ou em `Authorization: Bearer`. Também autentica o webhook de entrega enviado ao gestor. |
| `WA_SESSION_API_TOKEN` | — | Nome antigo de `API_TOKEN`, usado se ele faltar. |
| `ALLOW_NO_TOKEN` | — | `1` permite subir sem token **fora de produção**. |
| `NODE_ENV` | — | `production` torna o token obrigatório mesmo com `ALLOW_NO_TOKEN`. |
| `PORT` | `3001` | Porta HTTP. |
| `SESSIONS_DIR` | `sessions` | Pasta das credenciais. Na hospedagem Hostinger, é movida automaticamente para `<site>/.sendwpp/sessions`, fora da pasta de versões, para sobreviver aos deploys. |
| `SESSION_NAME` / `WA_SESSION_NAME_DEFAULT` | `default` | Sessão usada quando a requisição não informa uma. |
| `WA_DEFAULT_COUNTRY` | `55` | DDI usado quando o número vem sem ele. |
| `DELIVERY_WEBHOOK_URL` | — | Endereço do gestor que recebe os avisos de entrega (`/webhook/whatsapp/delivery`). Vazio desliga o repasse. |
| `PIX_BUTTON_FORMAT` | `botoesSimples` | Formato do botão Pix: `botoesSimples` (padrão), `botoesSoQualidade`, `botoesSemQualidade`, `botoesHospedado`, `hospedado` ou `atual`. Ver [6.3](#63-cobrança-pix-e-reserva-em-texto). |
| `PIX_FALLBACK_DELAY_MS` | `300000` (5 min) | Tempo de espera pela entrega do botão Pix antes de reenviar em texto. `0` desliga a reserva. |
| `PIX_MERCHANT_CITY` | `NAO INFORMADO` | Cidade gravada no código Pix, quando o gestor não envia. |
| `MEDIA_ALLOW_PRIVATE_NETWORK` | — | `1` permite baixar mídia de endereços internos. **Não use em produção.** |
| `LOG_LEVEL` | `silent` | Nível do logger (`pino`). |

Os limites de threads (`UV_THREADPOOL_SIZE=2`, `RAYON_NUM_THREADS=1`, `VIPS_CONCURRENCY=1`) são definidos em `src/runtime-resources.js` para caber no plano da hospedagem.

---

## 4. Rotas da API

Todas exigem o token, exceto `/health`. Sem token válido, a resposta é uma **página 404 genérica**, que não revela qual serviço está rodando.

### Saúde
| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | `{ ok: true }`. Público, para monitoramento. |

### Sessões (aparelhos)
| Método | Rota | Descrição |
|---|---|---|
| GET | `/session/status/:session` | Estado da sessão: `status`, `connected`, `number`, `qr`, `qrImage`, `pairingCode`, `lastError`, `rejectCalls`. |
| GET | `/session/qr/:session` | Igual ao status (mantida por compatibilidade). |
| POST | `/session/start/:session` | Inicia a conexão. Gera QR Code se a sessão ainda não estiver vinculada. |
| POST | `/session/restart/:session` | Reinicia a conexão sem desvincular. |
| POST | `/session/logout/:session` | Desvincula o aparelho e apaga as credenciais. |
| POST | `/session/pair/:session` | Vinculação por **código de 8 dígitos** em vez de QR. Corpo: `{ number }`. |
| POST | `/session/calls-block/:session` | Liga ou desliga a recusa automática de ligações. Corpo: `{ enabled }`. |

### Lista "Pix em texto"
| Método | Rota | Descrição |
|---|---|---|
| GET | `/session/pix-text/:session` | Números que recebem o Pix só em texto. |
| POST | `/session/pix-text/:session/add` | Inclui um número. Corpo: `{ number }` (telefone com DDD) ou `{ jid }`. |
| POST | `/session/pix-text/:session/remove` | Remove um número. Corpo: `{ jid }`. Remove também a forma com ou sem o nono dígito. |

### Mensagens
| Método | Rota | Corpo | Descrição |
|---|---|---|---|
| POST | `/api/messages/send` | `session, number, body` | Texto. Simula "digitando" antes de enviar. |
| POST | `/api/messages/send/pix` | `session, number, amount, body, pix{key,keyType,merchantName,merchantCity?}` | Cobrança Pix com botão "Copiar código Pix" e reserva em texto (ver [6.3](#63-cobrança-pix-e-reserva-em-texto)). |
| POST | `/api/messages/send/pix-test` | os mesmos da cobrança Pix | Teste: a mesma cobrança nas variações da mensagem de botões (`botoesHospedado`, `botoesSemQualidade`, `botoesSimples`, `botoesSoQualidade`), sem reserva em texto. Devolve o resultado de cada um. |
| POST | `/api/messages/send/media` | `session, number, mediaUrl, caption?, type?, fileName?` | Imagem, vídeo, documento ou figurinha. `mediaUrl` pode ser http(s) ou `data:`. |
| POST | `/api/messages/send/audio-forward` | `session, number, mediaUrl` | Áudio como mensagem de voz. |
| POST | `/api/numbers/check` | `session, numbers[]` | Verifica até 100 números de uma vez: quais têm WhatsApp. |

Os campos aceitam nomes alternativos, para clientes antigos: `sessao`/`sessionName`, `to`/`telefone`, `text`/`mensagem`, `url`/`media`.

### Status (stories)
| Método | Rota | Descrição |
|---|---|---|
| POST | `/api/status/send` | Publica um Status de texto (com cor e fonte), imagem ou vídeo. `recipients` opcional; sem ele, vai para os contatos conhecidos da sessão. |
| POST | `/api/status/delete` | Apaga um Status publicado. Exige `session, messageId, key, recipients, ownerJid`. |

### Códigos de resposta (contrato com o gestor)
| Código | Significado | O gestor pode repetir? |
|---|---|---|
| 200 | Enviado e confirmado pelo servidor do WhatsApp (um tique). | — |
| 202 | Enviado, mas sem confirmação a tempo: **pode ter saído**. | Não |
| 400 | Dados inválidos. | Não (corrigir) |
| 422 | Recusado (ex.: número sem WhatsApp). | Não |
| 429 | Fila cheia ou espera longa demais. **Nada foi enviado.** | Sim |
| 503 | Serviço reiniciando ou sessão indisponível. **Nada foi enviado.** | Sim |
| 500 | Erro inesperado: pode ter saído. | Não |

---

## 5. Arquivos e funções

### `src/server.js`: ponto de entrada
- Filtra do console os logs da libsignal que carregam **chaves privadas**, para não irem aos logs da hospedagem.
- Cria o `BaileysSessionManager` e a aplicação, escuta na porta e restaura as sessões salvas.
- `shutdown(signal)`: encerramento sem perder envios nem credenciais.

### `src/app.js`: rotas HTTP
| Função | Descrição |
|---|---|
| `createApp({ manager, apiToken })` | Monta o Express: corpo até 8 MB, `/health`, token, bloqueio durante encerramento e todas as rotas da seção 4. |
| `field(body, names)` | Lê um campo aceitando nomes alternativos. |
| `route(handler)` | Converte erros em resposta JSON com o código certo (`httpStatusOf`). |
| `sendResult(res, result)` | 200, 202 ou 422 conforme o resultado do envio. |

### `src/auth.js`
| Função | Descrição |
|---|---|
| `requireToken(token, { environment, allowNoToken })` | Recusa iniciar sem token (exceto com `ALLOW_NO_TOKEN=1` fora de produção). Compara o token recebido com `timingSafeEqual`. Responde 404 genérico se não bater. |

### `src/baileys-manager.js`: núcleo
Funções soltas:
| Função | Descrição |
|---|---|
| `lookupJid(socket, jid)` / `lookupJids(socket, jids)` | Consulta no WhatsApp se o número existe, testando com e sem o nono dígito. Cache de 24 h para positivos e 1 h para negativos. |
| `gerarThumbnailPdf(buffer)` | Miniatura da 1ª página de um PDF (mupdf). |
| `simularDigitacao(socket, jid, texto)` | Mostra "digitando…" por um tempo proporcional ao texto. |
| `buildMediaPayload(kind, buffer, mimetype, caption, fileName)` | Monta a mensagem de imagem, vídeo, áudio, documento ou figurinha. |
| `rememberMessage(session, id, message)` | Guarda até 1500 mensagens por sessão para responder a pedidos de reenvio do destinatário. |
| `fetchWhatsappVersion()` | Escolhe a versão do WhatsApp Web (com plano B pela versão do Baileys). |

Classe `BaileysSessionManager`:
| Método | Descrição |
|---|---|
| `getState(session)` | Estado público da sessão. |
| `start` / `restart` / `stop` / `logout` | Ciclo de vida da conexão. `logout` apaga as credenciais. |
| `startPairing(session, phone)` | Vinculação por código de 8 dígitos. |
| `restoreSessions()` | Reconecta, ao subir, todas as sessões com `creds.json`. |
| `shutdown()` | Encerra sem logout e espera as gravações de credenciais. Descarta as reservas de Pix pendentes. |
| `enqueueSend(session, task)` | Fila por sessão: um envio por vez, intervalo de 1 a 3 s, até 20 na fila e espera máxima de 15 s (senão, 429). |
| `sendText(session, number, body)` | Texto com "digitando" e confirmação. |
| `sendMedia(session, number, url, caption, kind, fileName)` | Baixa a mídia com segurança (`downloadBuffer`) e envia. |
| `sendPixPayment(session, number, payload)` | Valida os dados do Pix e enfileira a cobrança. |
| `relayPixPayment(...)` | Envia a cobrança com o botão `cta_copy` no formato de `PIX_BUTTON_FORMAT` (`relayPixButton`). Se o número estiver na lista "Pix em texto", usa `relayPixAsText`. |
| `relayPixAsText(...)` | Envia o texto da cobrança e, 1 s depois, o código Pix sozinho. |
| `schedulePixFallback` / `runPixFallback` / `cancelPixFallbacks` | Reserva em texto quando o botão não é entregue (ver 6.3). |
| `listPixTextOnly` / `addPixTextOnly` / `removePixTextOnly` / `isPixTextOnly` / `setPixTextOnly` | Lista "Pix em texto", gravada em `sessions/<sessão>/pix-texto.json`. Trata com e sem o nono dígito como o mesmo número. |
| `sendStatus` / `publishStatus` / `deleteStatus` | Status (stories). |
| `checkNumbers(session, numbers)` | Até 100 números por chamada. `incerto: true` quando a consulta falha, para não descartar um número por engano. |
| `resolveJid(socket, number)` | Telefone → JID. Retorna 422 se o número não tem WhatsApp. |
| `setRejectCalls` / `loadRejectCalls` / `saveRejectCalls` | Recusa de ligações, gravada em `bloqueio.json`. |
| `rememberStatusContacts` / `loadStatusContacts` | Contatos que recebem os Status (`status-contacts.json`). |
| `forwardDeliveryUpdates(session, updates)` | Repassa os status 2 a 5 ao gestor, em lotes de 100, com até 3 tentativas. |
| `requireConnectedSocket(session)` | Garante a conexão. Se a sessão salva estiver desligada (hospedagem ociosa), religa e espera. |
| `createSocket(session)` | Cria a conexão Baileys e registra os eventos (credenciais, mensagens, entregas, ligações, reconexão). |
| `scheduleReconnect(session)` | Reconexão com espera crescente até 30 s. |
| `clearCredentials(session)` | Apaga a pasta da sessão (no logout). |

### `src/send-confirmation.js`
| Função | Descrição |
|---|---|
| `sendWithConfirmation(socket, jid, payload, remember)` | Envia e espera o ACK por até 20 s. Retorna `ok`, `pending` ou recusado, com `retrySafe` só quando é certo que nada saiu. |

### `src/pix-payment.js` e `src/pix-br-code.js`
| Função | Descrição |
|---|---|
| `pixPaymentParameters(payload)` | Valida o valor (decimal exato, sem arredondar), o tipo e a chave Pix (CPF, CNPJ alfanumérico, celular com 9, e-mail, aleatória) e o titular. Gera o código "copia e cola" com `txid` único. |
| `createPixCode({ key, merchantName, merchantCity, amountCents, txid })` | Monta o BR Code (padrão EMV) com CRC16. |

### `src/media-download.js`
| Função | Descrição |
|---|---|
| `downloadBuffer(url, opções)` | Baixa a mídia com limite de 32 MB e 30 s. Aceita só http, https e `data:`. **Bloqueia endereços internos** (localhost, redes privadas, metadados da nuvem) e confere cada redirecionamento (máx. 5). |
| `isPrivateAddress(ip)` | Verifica IPv4/IPv6, incluindo IPv4 escrito como IPv6. |

### `src/session-storage.js`
| Função | Descrição |
|---|---|
| `sessionStorageDirectory(configured)` | Na Hostinger, fixa a pasta de sessões fora das versões de deploy e recupera sessões deixadas em versões antigas. |
| `recoverSessions(destination, sources)` | Copia sessões vinculadas (permissões 700/600) sem sobrescrever as existentes. |

### Outros
| Arquivo | Função | Descrição |
|---|---|---|
| `utils.js` | `toJid(phone, country)` | Telefone → `55…@s.whatsapp.net`. |
| | `resolveSessionName(name, default)` | Limpa o nome da sessão (`a-z0-9_-`, até 64): impede usar o nome para sair da pasta de sessões. |
| | `brazilJidCandidates(jid)` | Forma com e sem o nono dígito. |
| `shared/index.js` | `normalizeBrazilPhone(phone, country)` | Só dígitos, com DDI. |
| `http-error.js` | `HttpError`, `httpStatusOf(error)` | Erro com código HTTP. |
| `unavailable-page.js` | `unavailablePage` | Página 404 genérica. |
| `runtime-resources.js` | — | Carrega o `.env` e limita threads. |

---

## 6. Fluxos importantes

### 6.1 Envio de mensagem
1. O gestor chama a rota com o token.
2. A requisição entra na fila da sessão (até 20; espera máx. 15 s, senão 429).
3. `resolveJid` confere se o número tem WhatsApp. Se não tiver, responde 422.
4. Simula "digitando" (no texto) e envia.
5. Espera o ACK do servidor do WhatsApp (até 20 s): `200` com ACK, `202` sem ACK.
6. Depois, os avisos ✓✓ e lido chegam por `messages.update` e vão para o gestor pelo webhook.

### 6.2 Conexão e reconexão
- `start` gera um QR Code (ou código de 8 dígitos com `pair`).
- Se a conexão cai, a reconexão tenta de novo com espera crescente até 30 s.
- Se o aparelho desvincula pelo celular, o status vira `desconectado` e as credenciais são apagadas.
- Na hospedagem, o processo pode ser encerrado por ociosidade. A primeira requisição o acorda, e `requireConnectedSocket` espera a sessão salva reconectar antes de enviar.

### 6.3 Cobrança Pix e reserva em texto
Desde dezembro de 2026, o WhatsApp comum descarta o botão interativo (`native_flow`) vindo de uma conta Business pelo WhatsApp Web: toca a notificação, mas não mostra nada. Com o nome de fluxo `cta_copy`, o servidor recusa (405). O formato que aparece é a **mensagem de botões** com o botão nativo `cta_copy`. Com a marcação de empresa hospedada (`botoesHospedado`, como no Baileys 7.2), quem recebe vê um aviso de serviço da Meta; sem ela (`botoesSimples`, o padrão), o botão aparece sem aviso. Outros aparelhos ainda podem não abrir a mensagem com botão. Ela fica em **um tique** para sempre e o cliente não vê nada.

1. **Cliente normal:** recebe a mensagem com o botão "Copiar código Pix".
2. Se o aviso ✓✓ não chegar em `PIX_FALLBACK_DELAY_MS` (5 min), a API **reenvia o texto da cobrança e o código Pix sozinho**, como mensagens comuns. Em caso de falha, tenta mais 2 vezes, com 1 min de intervalo.
3. O número entra na lista **"Pix em texto"** (`pix-texto.json`). As próximas cobranças vão **direto em texto**, sem espera e sem duplicar.
4. Se o botão daquela cobrança chegar depois (o celular só estava sem internet), o número sai da lista sozinho.
5. O gestor mostra a lista em **Sistema → Pix em texto**, onde dá para adicionar, editar e apagar números.

Limitações: a reserva pendente fica só na memória, então um reinício dentro dos 5 minutos a cancela. O histórico do gestor continua mostrando a mensagem com botão como "não entregue".

---

## 7. Dados gravados em disco

Tudo em `sessions/<sessão>/` (no `.gitignore`):

| Arquivo | Conteúdo | Sensível? |
|---|---|---|
| `creds.json` e chaves `*.json` | Credenciais e chaves Signal do WhatsApp. | **Sim: quem tiver estes arquivos controla o número.** |
| `bloqueio.json` | Recusa de ligações ligada ou desligada. | Não |
| `status-contacts.json` | Contatos que recebem os Status. | Dados pessoais (telefones) |
| `pix-texto.json` | Números que recebem o Pix só em texto. | Dados pessoais (telefones) |

---

## 8. Testes

`npm test` roda 76 testes (`node --test`), sem WhatsApp real (sockets falsos):

| Arquivo | O que cobre |
|---|---|
| `auth.test.mjs` | Token obrigatório, `ALLOW_NO_TOKEN`, cabeçalhos aceitos, 404 genérico. |
| `api-reliability.test.mjs` | Fila (um envio por vez), códigos 400/422/429/500/503, limite da consulta de números, encerramento sem logout. |
| `send-confirmation.test.mjs` | ACK, timeout e recusa. |
| `pix-br-code.test.mjs` / `pix-payment.test.mjs` | Código Pix, validação de chave e valor, botão, reserva em texto, lista "Pix em texto" e suas rotas. |
| `media-download.test.mjs` | Bloqueio de rede interna, redirecionamentos e limites. |
| `jid-lookup.test.mjs` / `phone.test.mjs` | Nono dígito, número inexistente, normalização. |
| `reconnect.test.mjs` | Reconexão após falhas, cancelamento ao parar, tentativas antigas não atrapalham uma nova conexão. |
| `session-storage.test.mjs` | Pasta persistente na hospedagem e recuperação de sessões. |
| `status.test.mjs` / `status-api.test.mjs` | Publicar e apagar Status. |
