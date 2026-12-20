import fs from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import qrcode from "qrcode";
import mime from "mime-types";
import pino from "pino";
import {
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateWAMessage,
  generateWAMessageFromContent,
  generateMessageIDV2,
  makeWASocket,
  fetchLatestWaWebVersion,
  prepareWAMessageMedia,
  jidNormalizedUser,
  proto,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { brazilJidCandidates, normalizeBrazilPhone, resolveSessionName, toJid } from "./utils.js";
import { downloadBuffer, VIDEO_DOWNLOAD } from "./media-download.js";
import { createVideoCache, videoFilePath } from "./video-cache.js";
import { pixPaymentParameters } from './pix-payment.js';
import { sendWithConfirmation } from './send-confirmation.js';
import { incomingEvents, incomingWebhookUrl } from './incoming.js';
import { HttpError } from './http-error.js';
export { downloadBuffer } from "./media-download.js";

const logger = pino({ level: process.env.LOG_LEVEL || "silent" });

// Nome legivel de cada statusCode de desconexao do Baileys, pra o log dizer
// "440 connectionReplaced" em vez de so um numero. Montado invertendo o enum
// DisconnectReason (resiliente se a lib trocar os valores numa atualizacao).
const DISCONNECT_REASON_NAMES = Object.fromEntries(
  Object.entries(DisconnectReason).map(([nome, codigo]) => [codigo, nome]),
);
function nomeMotivoDesconexao(statusCode) {
  return DISCONNECT_REASON_NAMES[statusCode]
    || (statusCode === 405 ? "connectionFailure" : "desconhecido");
}

async function fetchWhatsappVersion() {
  const webVersion = await fetchLatestWaWebVersion();
  if (webVersion.isLatest) {
    logger.info({ version: webVersion.version, source: "whatsapp-web" }, "Versao do WhatsApp Web selecionada");
    return webVersion.version;
  }

  // Mantem o endpoint atual do Baileys como fallback se o WhatsApp bloquear
  // ou estiver indisponivel durante o boot.
  const baileysVersion = await fetchLatestBaileysVersion();
  const selected = baileysVersion.isLatest ? baileysVersion : webVersion;
  logger.warn(
    {
      version: selected.version,
      source: baileysVersion.isLatest ? "baileys-master-fallback" : "bundled-fallback",
      whatsappWebError: webVersion.error?.message || String(webVersion.error || ""),
      baileysVersionError: baileysVersion.error?.message || String(baileysVersion.error || ""),
    },
    "Nao foi possivel consultar a versao ao vivo do WhatsApp Web",
  );
  return selected.version;
}

// Rejeita chamada usando a API nativa do Baileys quando disponivel; caso a
// versao em uso nao exponha rejectCall, monta o stanza manualmente. Isso
// torna o bloqueio resiliente a mudancas internas da lib.
async function rejectCallSafe(socket, callId, callFrom) {
  if (typeof socket?.rejectCall === "function") {
    return socket.rejectCall(callId, callFrom);
  }
  const me = socket?.user?.id || socket?.authState?.creds?.me?.id;
  if (!me) throw new Error("Sessao sem usuario autenticado");
  if (typeof socket?.sendNode !== "function") throw new Error("sendNode indisponivel");
  return socket.sendNode({
    tag: "call",
    attrs: { from: me, to: callFrom },
    content: [{ tag: "reject", attrs: { "call-id": callId, "call-creator": callFrom, count: "0" } }],
  });
}

// Cache de JID resolvido por onWhatsApp(). 24h pra positivos, 1h pra negativos.
// Compartilhado entre todas as sessões — chave inclui o id do usuário do socket
// pra evitar colisão se outra sessão consultar o mesmo número.
const jidCache = new Map();
const JID_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Limite do cache: ao passar dele, tira as entradas vencidas e, se ainda
// estiver cheio, as mais antigas. Sem isso o Map só crescia.
const JID_CACHE_MAX = 5000;
function cacheJid(key, value) {
  jidCache.delete(key);
  jidCache.set(key, value);
  if (jidCache.size <= JID_CACHE_MAX) return;
  const now = Date.now();
  for (const [k, entry] of jidCache) if (entry.expiresAt <= now) jidCache.delete(k);
  for (const k of jidCache.keys()) {
    if (jidCache.size <= JID_CACHE_MAX) break;
    jidCache.delete(k);
  }
}
export const jidCacheSize = () => jidCache.size;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// Guarda as ultimas mensagens (enviadas/recebidas) por id, por sessao. Serve pro
// getMessage do Baileys responder a "retry receipts": quando o aparelho do
// destinatario nao consegue descriptografar, ele pede reenvio; sem a mensagem
// original guardada, ela fica eternamente como "Aguardando mensagem" no WhatsApp
// dele. Cap de tamanho (LRU simples) pra nao vazar memoria.
const MSG_STORE_MAX = 1500;
function rememberMessage(session, id, message) {
  if (!session || !id || !message) return;
  const store = session.msgStore || (session.msgStore = new Map());
  if (store.has(id)) store.delete(id); // reordena pro fim (mais recente)
  store.set(id, message);
  if (store.size > MSG_STORE_MAX) {
    const oldest = store.keys().next().value;
    store.delete(oldest);
  }
}

// Consulta o JID canônico no WhatsApp, testando também a forma com/sem o nono
// dígito. No Baileys 7, onWhatsApp OMITE os números inexistentes: lista vazia
// quer dizer "sem WhatsApp". Antes esse caso caía num envio às cegas para o
// número digitado; o servidor aceitava (um tique) e a mensagem nunca chegava.
// exists: true/false, ou null quando a própria consulta falhou (rede/sessão).
export async function lookupJid(socket, jid) {
  return (await lookupJids(socket, [jid]))[0];
}

// Mesma consulta para vários números, em lotes: cada lote é UMA chamada ao
// onWhatsApp em vez de uma por número.
const LOOKUP_BATCH_SIZE = 50;
export async function lookupJids(socket, jids) {
  const owner = socket.user?.id || "session";
  const results = new Map();
  const pending = [];
  for (const jid of new Set(jids)) {
    const cached = jidCache.get(`${owner}:${jid}`);
    if (cached && cached.expiresAt > Date.now())
      results.set(jid, { jid: cached.naoExiste ? jid : cached.jid, exists: !cached.naoExiste });
    else pending.push(jid);
  }
  for (let i = 0; i < pending.length; i += LOOKUP_BATCH_SIZE) {
    const batch = pending.slice(i, i + LOOKUP_BATCH_SIZE);
    let answers;
    try {
      answers = await socket.onWhatsApp(...new Set(batch.flatMap(brazilJidCandidates)));
    } catch {
      answers = undefined;
    }
    if (!Array.isArray(answers)) {
      for (const jid of batch) results.set(jid, { jid, exists: null });
      continue;
    }
    const hits = answers.filter((item) => item?.exists && typeof item.jid === "string");
    const registered = new Set(hits.map((item) => item.jid));
    for (const jid of batch) {
      // Se as duas formas existirem (contas diferentes), vale o número
      // informado: ele é o primeiro candidato.
      const found = brazilJidCandidates(jid).find((candidate) => registered.has(candidate))
        // Consulta de um número só: qualquer resposta positiva é dele.
        ?? (batch.length === 1 ? hits[0]?.jid : undefined);
      const cacheKey = `${owner}:${jid}`;
      if (found) {
        cacheJid(cacheKey, { jid: found, naoExiste: false, expiresAt: Date.now() + JID_CACHE_TTL_MS });
        results.set(jid, { jid: found, exists: true });
      } else {
        // Negativa vai pro cache por 1h: o número pode passar a ter WhatsApp depois.
        cacheJid(cacheKey, { jid, naoExiste: true, expiresAt: Date.now() + 60 * 60 * 1000 });
        results.set(jid, { jid, exists: false });
      }
    }
  }
  return jids.map((jid) => results.get(jid));
}

const MAX_NUMBERS_PER_CHECK = 100;
export const SHUTTING_DOWN_MESSAGE = "Serviço do WhatsApp reiniciando. Tente novamente em instantes.";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Formatos da mensagem com o botão "Copiar código Pix". Desde dezembro de
// 2026 o WhatsApp comum descarta o botão interativo vindo de conta Business
// (notificação, mas nada na conversa) e recusa o fluxo "cta_copy" (405). Só
// aparece a mensagem de botões (D, E, F e G). A marcação de empresa hospedada
// (D e E) faz aparecer o aviso de serviço da Meta; F e G mostram o botão sem
// aviso (teste de 16/12/2026). O padrão é o F, sem marcação nenhuma.
//   kind: interactive (botão interativo) ou buttons (mensagem de botões)
//   hosted: atributos de empresa hospedada no <biz>
//   quality: nó <quality_control source_type="third_party">
//   test: entra no teste do botão
const FORMATS = {
  atual: { label: 'formato A (atual)', kind: 'interactive', hosted: false, quality: false, test: false },
  hospedado: { label: 'formato C (botão, serviço hospedado)', kind: 'interactive', hosted: true, quality: true, test: false },
  botoesHospedado: { label: 'formato D (com aviso da Meta)', kind: 'buttons', hosted: true, quality: true, test: true },
  botoesSemQualidade: { label: 'formato E (sem controle de qualidade)', kind: 'buttons', hosted: true, quality: false, test: true },
  botoesSimples: { label: 'formato F (sem marcação)', kind: 'buttons', hosted: false, quality: false, test: true },
  botoesSoQualidade: { label: 'formato G (só controle de qualidade)', kind: 'buttons', hosted: false, quality: true, test: true },
};
export const PIX_BUTTON_FORMATS = Object.fromEntries(
  Object.entries(FORMATS).map(([name, format]) => [name, format.label]));
export const PIX_TEST_FORMATS = Object.keys(FORMATS).filter(name => FORMATS[name].test);

function pixFormat(name) {
  const format = FORMATS[name];
  if (!format) throw new HttpError(400, 'Formato de botão Pix desconhecido.');
  return format;
}

export function pixBizNode(name) {
  const format = pixFormat(name);
  const content = [{
    tag: 'interactive', attrs: { type: 'native_flow', v: '1' },
    content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
  }];
  if (format.quality) content.push({ tag: 'quality_control', attrs: { source_type: 'third_party' } });
  const attrs = format.hosted
    ? { actual_actors: '2', host_storage: '2', privacy_mode_ts: String(Math.floor(Date.now() / 1000)) }
    : {};
  return { tag: 'biz', attrs, content };
}

export function pixButtonContent(body, parameters, name = 'atual') {
  const paramsJson = JSON.stringify(parameters);
  if (pixFormat(name).kind === 'buttons')
    return {
      buttonsMessage: {
        contentText: body,
        // Sem headerType o WhatsApp Web não mostra a mensagem de botões.
        headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY,
        buttons: [{
          buttonId: 'pix',
          buttonText: { displayText: parameters.display_text },
          type: proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW,
          nativeFlowInfo: { name: 'cta_copy', paramsJson },
        }],
      },
    };
  return {
    interactiveMessage: {
      body: { text: body },
      nativeFlowMessage: {
        // Copia o BR Code completo com valor, sem um resumo de pedido.
        buttons: [{ name: 'cta_copy', buttonParamsJson: paramsJson }],
        messageParamsJson: '{}',
        messageVersion: 1,
      },
    },
  };
}

export class BaileysSessionManager {
  constructor(options = {}) {
    this.sessionsDir = options.sessionsDir || path.resolve(process.cwd(), "sessions");
    this.defaultCountry = options.defaultCountry || "55";
    this.defaultSession = options.defaultSession || "default";
    this.deliveryWebhookUrl = String(options.deliveryWebhookUrl || "").trim();
    this.deliveryWebhookToken = String(options.deliveryWebhookToken || "").trim();
    // "off" desliga o repasse das mensagens recebidas (resposta automática).
    this.incomingWebhookUrl = String(options.incomingWebhookUrl || "").trim().toLowerCase() === "off"
      ? ""
      : incomingWebhookUrl(options.incomingWebhookUrl, this.deliveryWebhookUrl);
    this.sessions = new Map();
    // Fila de envio por sessão: um envio de cada vez, com intervalo aleatório
    // entre eles. Rajadas de mensagens são um dos motivos de banimento.
    this.sendGapMs = options.sendGapMs ?? [1_000, 3_000];
    // O gestor espera 30s por envio: quem passaria tempo demais na fila recebe
    // 429 antes de enviar, e o gestor tenta de novo sem risco de duplicar.
    this.sendQueueMaxWaitMs = options.sendQueueMaxWaitMs ?? 15_000;
    this.sendQueueMaxSize = options.sendQueueMaxSize ?? 20;
    // Formato do botão nas cobranças; valor desconhecido volta ao padrão.
    const format = options.pixButtonFormat ?? process.env.PIX_BUTTON_FORMAT;
    this.pixButtonFormat = Object.hasOwn(PIX_BUTTON_FORMATS, format || '') ? format : 'botoesSimples';
    // Pausa entre os formatos do teste do botão, para chegarem em ordem.
    this.pixTestPauseMs = options.pixTestPauseMs ?? 3_000;
    this.shuttingDown = false;
    // Trocados nos testes, para não abrir conexão com o WhatsApp.
    this.makeSocket = options.makeSocket ?? makeWASocket;
    this.fetchVersion = options.fetchVersion ?? fetchWhatsappVersion;
  }

  async forwardDeliveryUpdates(session, updates) {
    if (!this.deliveryWebhookUrl || !this.deliveryWebhookToken) return;
    const events = (updates || [])
      .filter((event) =>
        event?.key?.fromMe === true &&
        event.key.id &&
        [2, 3, 4, 5].includes(Number(event.update?.status)),
      )
      .map((event) => ({
        key: { id: String(event.key.id), fromMe: true },
        update: { status: Number(event.update.status) },
      }));
    if (!events.length) return;
    await this.postToGestor(this.deliveryWebhookUrl, session, events, "confirmação de entrega");
  }

  // Repassa ao gestor as mensagens de texto dos clientes (resposta automática).
  async forwardIncomingMessages(session, socket, messages) {
    if (!this.incomingWebhookUrl || !this.deliveryWebhookToken) return;
    const lidMapping = socket?.signalRepository?.lidMapping;
    const events = await incomingEvents(messages, {
      lidToPn: async (lid) => (lidMapping ? lidMapping.getPNForLID(lid) : null),
    });
    if (!events.length) return;
    await this.postToGestor(this.incomingWebhookUrl, session, events, "mensagem recebida");
  }

  async postToGestor(url, session, events, label) {
    for (let offset = 0; offset < events.length; offset += 100) {
      const batch = events.slice(offset, offset + 100);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.deliveryWebhookToken}`,
            },
            body: JSON.stringify({ session: session.name, events: batch }),
            signal: AbortSignal.timeout(5000),
          });
          const result = await response.json().catch(() => null);
          if (!response.ok || result?.ok !== true || result.processed < batch.length)
            throw new Error(`Gestor recusou (HTTP ${response.status})`);
          break;
        } catch (error) {
          if (attempt === 2) {
            logger.warn(
              { session: session.name, error: error?.message || String(error) },
              `Falha ao encaminhar ${label} ao Gestor`,
            );
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
        }
      }
    }
  }

  // Reconecta no boot todas as sessões que já têm credenciais salvas em disco,
  // para sobreviver a reinícios do servidor sem precisar reler o QR Code.
  async restoreSessions() {
    let names = [];
    try {
      names = fs.readdirSync(this.sessionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((name) => fs.existsSync(path.join(this.sessionsDir, name, "creds.json")));
    } catch {
      return [];
    }
    for (const name of names) {
      // Não bloqueia o boot; se uma falhar, o reconnect automático assume.
      this.start(name).catch(() => {});
    }
    return names;
  }

  // Executa um envio na fila da sessão. O tempo de espera só é verificado antes
  // de enviar; depois que o envio começa, ele vai até o fim.
  async enqueueSend(sessionName, task) {
    const session = this.getOrCreateState(sessionName);
    const queue = session.sendQueue ??= { tail: Promise.resolve(), size: 0, lastSentAt: 0 };
    if (queue.size >= this.sendQueueMaxSize) {
      throw new HttpError(429, "Fila de envio cheia. Tente novamente em alguns segundos.");
    }
    queue.size++;
    const enqueuedAt = Date.now();
    const run = queue.tail.then(async () => {
      try {
        const [min, max] = this.sendGapMs;
        const gap = min + Math.random() * Math.max(0, max - min);
        const wait = Math.max(0, queue.lastSentAt + gap - Date.now());
        if (Date.now() - enqueuedAt + wait > this.sendQueueMaxWaitMs) {
          throw new HttpError(429, "Fila de envio ocupada. Tente novamente em alguns segundos.");
        }
        if (wait) await sleep(wait);
        try {
          return await task();
        } finally {
          queue.lastSentAt = Date.now();
        }
      } finally {
        queue.size--;
      }
    });
    queue.tail = run.catch(() => {});
    return run;
  }

  // Encerramento do processo (deploy/reinício): fecha as conexões SEM logout,
  // para o aparelho continuar vinculado, e espera as credenciais terminarem de
  // ser gravadas. Matar o processo no meio dessa gravação pode deixar o
  // creds.json pela metade, e aí a sessão pede QR Code de novo.
  async shutdown({ settleMs = 500 } = {}) {
    this.shuttingDown = true;
    const sessions = [...this.sessions.values()];
    const writes = () => sessions.flatMap((session) => [...session.credsWrites]);
    const before = writes();
    await Promise.all(sessions.map((session) => this.stop(session.name)));
    await Promise.allSettled([...before, ...writes()]);
    // As chaves de sinal são gravadas pelo próprio Baileys, fora do nosso
    // alcance: um intervalo curto deixa terminar as gravações já iniciadas.
    if (settleMs) await sleep(settleMs);
  }

  getState(sessionName) {
    const session = this.getOrCreateState(sessionName);
    // Número conectado (JID do aparelho, ex.: "5531999998888:7@s.whatsapp.net").
    // Pega só os dígitos antes de ":" ou "@".
    const rawJid = session.socket?.user?.id || "";
    const number = rawJid ? rawJid.split(/[:@]/)[0].replace(/\D+/g, "") : "";
    return {
      session: session.name,
      status: session.status,
      qr: session.qr,
      qrImage: session.qrImage,
      pairingCode: session.pairingCode || "",
      lastError: session.lastError,
      connected: session.status === "conectado",
      number,
      rejectCalls: Boolean(session.rejectCalls),
    };
  }

  async start(sessionName) {
    if (this.shuttingDown) throw new HttpError(503, SHUTTING_DOWN_MESSAGE);
    const session = this.getOrCreateState(sessionName);
    if (session.starting) {
      await session.starting;
      return this.getState(session.name);
    }
    // Já conectado, conectando ou com QR Code/código na tela: abrir outra conexão
    // deixaria a primeira viva, e uma derrubaria a outra ("aberta em outro
    // lugar"). Se a conexão atual falhar, o evento de fechamento reconecta.
    if (session.socket && session.status !== "erro") return this.getState(session.name);
    this.closeSocket(session);

    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    session.reconnectAttempts = 0;
    session.replaced = false;
    session.status = "iniciando";
    session.lastError = "";

    const generation = session.connectionGeneration;
    session.starting = this.createSocket(session)
      .catch((error) => {
        if (session.connectionGeneration === generation) {
          session.status = "reconectando";
          session.lastError = error instanceof Error ? error.message : String(error);
        }
        throw error;
      })
      .finally(() => {
        if (session.connectionGeneration !== generation) return;
        session.starting = null;
        if (session.status === "reconectando" && !session.socket) this.scheduleReconnect(session);
      });

    await session.starting;
    return this.getState(session.name);
  }

  async restart(sessionName) {
    await this.stop(sessionName);
    return this.start(sessionName);
  }

  // Desconecta o aparelho (logout) e apaga as credenciais, liberando a
  // vinculação de outro celular. Diferente de stop(), não reconecta sozinho.
  async logout(sessionName) {
    const session = this.getOrCreateState(sessionName);
    try {
      await session.socket?.logout?.();
    } catch {
      // Sessão já caída — segue para encerrar e limpar mesmo assim.
    }
    // Espera a gravação em andamento: apagar a pasta no meio dela falharia.
    await Promise.allSettled([...session.credsWrites]);
    await this.stop(sessionName);
    this.clearCredentials(session);
    return this.getState(session.name);
  }

  // Conecta vinculando por CÓDIGO de 8 dígitos (sem QR Code), útil quando o
  // usuário tem só um celular e não consegue escanear o QR na própria tela.
  async startPairing(sessionName, phoneNumber) {
    const number = normalizeBrazilPhone(phoneNumber, this.defaultCountry);
    if (!number || number.length < 10) {
      throw new HttpError(400, "Informe um número de telefone válido com DDD (ex.: 11999998888).");
    }
    const session = this.getOrCreateState(sessionName);
    await Promise.allSettled([...session.credsWrites]);
    await this.stop(sessionName);
    // Apaga creds antigas no disco. Sem isso, se a sessão já tinha sido pareada
    // antes, useMultiFileAuthState carrega state.creds.registered === true e o
    // bloco do requestPairingCode (em createSocket) é pulado — resposta volta sem
    // pairingCode e o painel fica preso em "Conectando...".
    this.clearCredentials(session);
    session.usePairingCode = true;
    session.pairingNumber = number;
    session.pairingCode = "";
    session.reconnectAttempts = 0;
    session.status = "iniciando";
    session.lastError = "";

    const generation = session.connectionGeneration;
    session.starting = this.createSocket(session)
      .catch((error) => {
        if (session.connectionGeneration === generation) {
          session.status = "erro";
          session.lastError = error instanceof Error ? error.message : String(error);
        }
        throw error;
      })
      .finally(() => {
        if (session.connectionGeneration !== generation) return;
        session.starting = null;
        if (session.status === "reconectando" && !session.socket) this.scheduleReconnect(session);
      });

    await session.starting;
    return this.getState(session.name);
  }

  async stop(sessionName) {
    const session = this.getOrCreateState(sessionName);
    session.connectionGeneration++;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    session.reconnectAttempts = 0;
    this.closeSocket(session);
    session.starting = null;
    session.replaced = false;
    session.status = "desconectado";
    session.qr = "";
    session.qrImage = "";
    session.usePairingCode = false;
    session.pairingNumber = "";
    session.pairingCode = "";
    return this.getState(session.name);
  }

  // Solta a referência antes de fechar: os eventos do socket antigo passam a ser
  // ignorados e não alteram o estado da sessão.
  closeSocket(session) {
    const socket = session.socket;
    session.socket = null;
    try {
      // end() é assíncrono no Baileys: a falha dele também precisa de destino.
      Promise.resolve(socket?.end?.(undefined)).catch(() => {});
      socket?.ws?.close?.();
    } catch {
      // Ignora erros ao encerrar conexão antiga.
    }
  }

  async sendText(sessionName, number, body) {
    await this.requireConnectedSocket(sessionName);
    return this.enqueueSend(sessionName, async () => {
      const socket = await this.requireConnectedSocket(sessionName);
      const session = this.getOrCreateState(sessionName);
      const jid = await this.resolveJid(socket, number);
      await simularDigitacao(socket, jid, String(body || ""));
      return sendWithConfirmation(socket, jid, { text: String(body || "") },
        response => rememberMessage(session, response?.key?.id, response?.message));
    });
  }

  async sendPixPayment(sessionName, number, payload) {
    const { body, parameters, referenceId } = pixPaymentParameters(payload);
    if (!/^\+?[\d().\s-]{10,24}$/.test(String(number ?? ''))) {
      throw new HttpError(400, 'Informe o telefone do destinatário com DDD.');
    }
    await this.requireConnectedSocket(sessionName);
    return this.enqueueSend(sessionName,
      () => this.relayPixPayment(sessionName, number, body, parameters, referenceId));
  }

  async relayPixPayment(sessionName, number, body, parameters, referenceId) {
    const socket = await this.requireConnectedSocket(sessionName);
    const session = this.getOrCreateState(sessionName);
    const jid = await this.resolveJid(socket, number);
    const messageId = await this.relayPixButton(socket, session, jid, body, parameters, this.pixButtonFormat);
    // Confirmação de transporte; não representa pagamento nem exibição no celular.
    return { ok: true, messageId, referenceId, accepted: true, confirmed: true };
  }

  // Envia a cobrança com o botão "Copiar código Pix" num dos formatos de
  // PIX_BUTTON_FORMATS e devolve o id quando o servidor do WhatsApp confirma.
  async relayPixButton(socket, session, jid, body, parameters, format) {
    const bizNode = pixBizNode(format);
    const content = pixButtonContent(body, parameters, format);
    const message = generateWAMessageFromContent(jid, content,
      { userJid: socket.user.id, messageId: generateMessageIDV2(socket.user.id) });
    // Salva antes de enviar para atender pedidos de reenvio do destinatário.
    rememberMessage(session, message.key.id, message.message);
    const confirmation = socket.waitForMessage(message.key.id, 20_000)
      .then(node => ({ node }), error => ({ error }));
    await socket.relayMessage(jid, message.message, {
      messageId: message.key.id,
      additionalNodes: [bizNode],
    });
    const { node, error } = await confirmation;
    if (error || node?.tag !== 'ack' || node.attrs?.class !== 'message')
      throw new Error('O WhatsApp não confirmou o envio da cobrança. Confira a conversa antes de tentar novamente.');
    if (node.attrs?.error)
      throw new Error(`O WhatsApp recusou a cobrança Pix (código ${node.attrs.error}).`);
    return message.key.id;
  }

  // Teste: a mesma cobrança em cada formato de botão, uma depois da outra, para
  // ver no celular do cliente qual aparece.
  async sendPixFormatTest(sessionName, number, payload) {
    const { body, parameters, referenceId } = pixPaymentParameters(payload);
    if (!/^\+?[\d().\s-]{10,24}$/.test(String(number ?? ''))) {
      throw new HttpError(400, 'Informe o telefone do destinatário com DDD.');
    }
    await this.requireConnectedSocket(sessionName);
    return this.enqueueSend(sessionName, async () => {
      const socket = await this.requireConnectedSocket(sessionName);
      const session = this.getOrCreateState(sessionName);
      const jid = await this.resolveJid(socket, number);
      const results = [];
      for (const [index, format] of PIX_TEST_FORMATS.entries()) {
        if (index) await sleep(this.pixTestPauseMs);
        const label = `Teste ${PIX_BUTTON_FORMATS[format]}`;
        try {
          const messageId = await this.relayPixButton(
            socket, session, jid, `*${label}*\n\n${body}`, parameters, format);
          results.push({ format, label, ok: true, messageId });
        } catch (error) {
          results.push({ format, label, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { ok: results.some(item => item.ok), referenceId, jid, results };
    });
  }

  // Publica um Status (story) do WhatsApp. Tipo:
  //   - "text":  { text, backgroundColor?, font? }
  //   - "image": { mediaUrl, caption? }
  //   - "video": { mediaUrl, caption? }
  // statusJidList: lista de JIDs que verão o status. Se vazio, envia pra todos
  // os contatos conhecidos da sessão.
  async sendStatus(sessionName, type, payload, statusJidList) {
    const normalized = String(type || "text").toLowerCase();
    if (!["text", "image", "video"].includes(normalized)) {
      throw new HttpError(400, `Tipo de status inválido: ${type}. Use "text", "image" ou "video".`);
    }
    if (normalized === "text" && !String(payload?.text || "").trim()) {
      throw new HttpError(400, "Texto do status é obrigatório.");
    }
    if (normalized !== "text" && !payload?.mediaUrl) throw new HttpError(400, "URL da mídia é obrigatória.");
    await this.requireConnectedSocket(sessionName);
    // Baixa a mídia fora da fila, para um download lento não segurar outros envios.
    const media = normalized === "text" ? null : await downloadBuffer(String(payload.mediaUrl));
    return this.enqueueSend(sessionName,
      () => this.publishStatus(sessionName, normalized, payload, statusJidList, media));
  }

  async publishStatus(sessionName, normalized, payload, statusJidList, media) {
    const socket = await this.requireConnectedSocket(sessionName);
    const session = this.getOrCreateState(sessionName);

    let message;
    if (normalized === "text") {
      const texto = String(payload?.text || "");
      message = {
        text: texto,
        ...(payload?.backgroundColor ? { backgroundColor: String(payload.backgroundColor) } : {}),
        ...(payload?.font != null ? { font: Number(payload.font) } : {}),
      };
    } else {
      const { buffer, contentType } = media;
      const mimetype = contentType || mime.lookup(String(payload.mediaUrl).split("?")[0]) ||
        (normalized === "video" ? "video/mp4" : "image/jpeg");
      message = normalized === "video"
        ? { video: buffer, mimetype, caption: String(payload.caption || "") }
        : { image: buffer, mimetype, caption: String(payload.caption || "") };
    }

    // Lista de quem verá. Se não informada, usa todos os contatos válidos da sessão.
    const normalizeRecipient = (jid) => {
      const raw = String(jid || "");
      return /^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(raw) ? jidNormalizedUser(raw) : "";
    };
    const knownContacts = [...(session.statusContacts || [])];
    const supplied = Array.isArray(statusJidList) && statusJidList.length ? statusJidList : knownContacts;
    let destinatarios = [...new Set(supplied.map(normalizeRecipient).filter(Boolean))];
    const selfJid = normalizeRecipient(socket.user?.id);
    const selfLid = normalizeRecipient(socket.user?.lid);
    if (!destinatarios.some(jid => jid !== selfJid && jid !== selfLid)) {
      throw new HttpError(409, "Os contatos do WhatsApp ainda não foram sincronizados. Reconecte o dispositivo e aguarde a sincronização antes de publicar status.");
    }
    // LID accounts must resolve phone aliases BEFORE device enumeration.
    // A mixed audience can produce empty device lists and ack 479.
    let skippedRecipientCount = 0;
    if (selfLid) {
      const phoneRecipients = destinatarios.filter(jid => jid.endsWith('@s.whatsapp.net') && jid !== selfJid);
      const mapped = new Map();
      const resolver = socket.signalRepository?.lidMapping;
      if (phoneRecipients.length && !resolver?.getLIDsForPNs) {
        throw new Error("API WhatsApp sem suporte para resolver os contatos do status.");
      }
      // Bound USync requests for large contact lists.
      for (let i = 0; i < phoneRecipients.length; i += 100) {
        const pairs = await resolver.getLIDsForPNs(phoneRecipients.slice(i, i + 100));
        for (const pair of pairs || []) {
          const lid = normalizeRecipient(pair.lid);
          if (lid.endsWith('@lid')) mapped.set(normalizeRecipient(pair.pn), lid);
        }
      }
      const unresolved = phoneRecipients.filter(jid => !mapped.has(jid));
      skippedRecipientCount = unresolved.length;
      // Keep unresolved contacts in the store: later publications can resolve
      // them again. Never relay PN aliases into an LID audience.
      destinatarios = [...new Set(destinatarios.map(jid =>
        jid === selfJid ? selfLid : jid.endsWith('@lid') ? jid : mapped.get(jid)
      ).filter(Boolean).concat(selfLid))];
      if (!destinatarios.some(jid => jid !== selfLid)) {
        throw new HttpError(409, `Não foi possível sincronizar ${unresolved.length} contato(s) para o status. Nenhum destinatário disponível além da própria conta.`);
      }
      if (skippedRecipientCount) logger.warn({ session: sessionName, skippedRecipientCount }, 'Status audience excludes unresolved contacts');
    } else {
      if (destinatarios.some(jid => jid.endsWith('@lid'))) {
        throw new HttpError(409, "A identidade do WhatsApp ainda precisa ser sincronizada. Reconecte o dispositivo.");
      }
      if (selfJid && !destinatarios.includes(selfJid)) destinatarios.push(selfJid);
    }

    const response = await generateWAMessage("status@broadcast", message, {
      userJid: socket.user.id, upload: socket.waUploadToServer, logger,
      messageId: generateMessageIDV2(socket.user.id),
      ...(normalized === "text" ? { backgroundColor: payload?.backgroundColor || "#075E54", font: Number(payload?.font ?? 1) } : {}),
    });
    rememberMessage(session, response.key.id, response.message);
    // Register before relay: the ack can arrive before sending returns.
    const confirmation = socket.waitForMessage(response.key.id, 120_000)
      .then(node => ({ node }), error => ({ error }));
    await socket.relayMessage("status@broadcast", response.message, {
      messageId: response.key.id, statusJidList: destinatarios,
    });
    const { node, error } = await confirmation;
    if (error || !node || node.tag !== "ack" || node.attrs?.class !== "message") {
      throw new Error("O WhatsApp não confirmou a publicação. Confira Meu status no celular antes de tentar novamente.");
    }
    if (node.attrs?.error) throw new Error(`O WhatsApp recusou a publicação do status (código ${node.attrs.error}).`);
    return {
      ok: true, messageId: response.key.id, recipientCount: destinatarios.length,
      skippedRecipientCount, confirmed: true,
      deleteContext: { key: response.key, recipients: destinatarios, ownerJid: jidNormalizedUser(socket.user.id) },
    };
  }

  async deleteStatus(sessionName, messageId, context) {
    if (!messageId || typeof messageId !== 'string' || messageId.length > 200 ||
        context?.key?.id !== messageId || context.key.remoteJid !== 'status@broadcast' ||
        context.key.fromMe !== true || !Array.isArray(context.recipients) || !context.recipients.length ||
        context.recipients.some(jid => typeof jid !== 'string' || !/^\d+@(s\.whatsapp\.net|lid)$/.test(jid)) ||
        !context.ownerJid) {
      throw new HttpError(400, 'Identificação do status inválida para exclusão.');
    }
    const socket = await this.requireConnectedSocket(sessionName);
    if (jidNormalizedUser(socket.user.id) !== context.ownerJid)
      throw new HttpError(409, 'Conecte a mesma conta WhatsApp que publicou este status para apagá-lo.');
    const response = await generateWAMessage('status@broadcast', { delete: context.key }, {
      userJid: socket.user.id, logger, messageId: generateMessageIDV2(socket.user.id),
    });
    const confirmation = socket.waitForMessage(response.key.id, 120_000)
      .then(node => ({ node }), error => ({ error }));
    await socket.relayMessage('status@broadcast', response.message, {
      messageId: response.key.id, statusJidList: context.recipients,
      additionalAttributes: { edit: '7' },
    });
    const { node, error } = await confirmation;
    if (error || !node || node.tag !== 'ack' || node.attrs?.class !== 'message' || node.attrs?.error)
      throw new Error('O WhatsApp não confirmou a exclusão do status. Tente novamente.');
    return { ok: true, confirmed: true, messageId };
  }

  // Baixa o vídeo e o sobe ao WhatsApp antes de entrar na fila: um vídeo longo
  // não segura as outras mensagens, e uma falha aqui ainda não enviou nada.
  // Devolve o caminho que identifica o vídeo no cache da sessão.
  async prepareVideo(sessionName, mediaUrl, { download = downloadBuffer, prepare = prepareWAMessageMedia } = {}) {
    const session = this.getOrCreateState(sessionName);
    const filePath = videoFilePath(session.name, mediaUrl);
    if (session.videoCache.has(`video:${filePath}`)) return filePath;
    // Dois envios do mesmo vídeo ao mesmo tempo dividem um único upload.
    let upload = session.videoUploads.get(filePath);
    if (!upload) {
      upload = (async () => {
        const { buffer } = await download(mediaUrl, VIDEO_DOWNLOAD);
        const socket = await this.requireConnectedSocket(sessionName);
        try {
          await writeFile(filePath, buffer, { mode: 0o600 });
          await prepare({ video: { url: filePath }, mimetype: "video/mp4" }, {
            upload: socket.waUploadToServer,
            mediaCache: session.videoCache,
            logger,
          });
        } catch (error) {
          throw new HttpError(502, `Falha ao enviar o vídeo ao WhatsApp: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          await unlink(filePath).catch(() => {});
        }
      })().finally(() => session.videoUploads.delete(filePath));
      session.videoUploads.set(filePath, upload);
    }
    await upload;
    return filePath;
  }

  async sendMedia(sessionName, number, mediaUrl, caption = "", kind = "image", fileName = "") {
    await this.requireConnectedSocket(sessionName);
    if (String(kind).toLowerCase() === "video" && /^https?:/i.test(String(mediaUrl))) {
      const url = await this.prepareVideo(sessionName, mediaUrl);
      return this.enqueueMedia(sessionName, number, { video: { url }, mimetype: "video/mp4", caption }, caption);
    }
    // Download e miniatura acontecem fora da fila: só o envio em si espera a vez.
    const { buffer, contentType } = await downloadBuffer(mediaUrl);
    const mimetype = contentType || mime.lookup(String(mediaUrl).split("?")[0]) || "application/octet-stream";
    const payload = buildMediaPayload(kind, buffer, mimetype, caption, fileName);
    // Documentos PDF: embute a miniatura da 1ª página para a prévia aparecer no celular.
    if (payload.document && String(mimetype).toLowerCase().includes("pdf")) {
      const thumb = await gerarThumbnailPdf(buffer);
      if (thumb) payload.jpegThumbnail = thumb;
    }
    return this.enqueueMedia(sessionName, number, payload, caption);
  }

  async enqueueMedia(sessionName, number, payload, caption) {
    return this.enqueueSend(sessionName, async () => {
      const socket = await this.requireConnectedSocket(sessionName);
      const session = this.getOrCreateState(sessionName);
      const jid = await this.resolveJid(socket, number);
      await simularDigitacao(socket, jid, caption || "");
      return sendWithConfirmation(socket, jid, payload,
        response => rememberMessage(session, response?.key?.id, response?.message));
    });
  }

  // Confirma que o número tem WhatsApp e devolve o JID canônico retornado pelo
  // próprio WhatsApp (resolve, por ex., o 9º dígito de números brasileiros antigos).
  // Cache 24h por sessão+número: cliente que recebe 4 msgs/mês não dispara 4
  // chamadas onWhatsApp ao WA (cada chamada pode contar contra rate limits).
  async resolveJid(socket, number) {
    const jid = toJid(number, this.defaultCountry);
    if (jid.endsWith("@g.us")) return jid; // grupos não passam por onWhatsApp
    if (/^\d{0,9}@s\.whatsapp\.net$/.test(jid)) throw new HttpError(400, `Número inválido: ${number}`);
    // Se a checagem em si falhar (rede/sessão), segue com o JID montado.
    const found = await lookupJid(socket, jid);
    if (found.exists === false) throw new HttpError(422, `Número sem WhatsApp: ${number}`);
    return found.jid;
  }

  // Checa em lote se cada número tem WhatsApp (via onWhatsApp), reaproveitando o
  // jidCache do resolveJid. Retorna [{ number, exists, jid, incerto? }].
  // incerto=true quando a checagem em si falhou (rede/sessão) — nesses casos NÃO
  // afirmamos que o número não existe, para não descartá-lo por engano.
  async checkNumbers(sessionName, numbers) {
    const lista = Array.isArray(numbers) ? numbers : [];
    if (lista.length > MAX_NUMBERS_PER_CHECK) {
      throw new HttpError(400, `Envie no máximo ${MAX_NUMBERS_PER_CHECK} números por consulta.`);
    }
    const socket = await this.requireConnectedSocket(sessionName);
    const entries = lista.map((raw) => {
      const number = normalizeBrazilPhone(raw, this.defaultCountry);
      return number && number.length >= 10
        ? { number, jid: toJid(number, this.defaultCountry) }
        : { number: String(raw || ""), jid: "" };
    });
    const valid = entries.filter((entry) => entry.jid);
    const found = await lookupJids(socket, valid.map((entry) => entry.jid));
    const byJid = new Map(valid.map((entry, index) => [entry.jid, found[index]]));
    return entries.map(({ number, jid }) => {
      if (!jid) return { number, exists: false, jid: "" };
      const result = byJid.get(jid);
      if (result.exists === null) return { number, exists: true, jid, incerto: true };
      return { number, exists: result.exists, jid: result.exists ? result.jid : "" };
    });
  }

  getOrCreateState(sessionName) {
    const name = resolveSessionName(sessionName, this.defaultSession);
    if (!this.sessions.has(name)) {
      this.sessions.set(name, {
        name,
        socket: null,
        starting: null,
        connectionGeneration: 0,
        status: "desconectado",
        qr: "",
        qrImage: "",
        lastError: "",
        reconnectTimer: null,
        reconnectAttempts: 0,
        // A sessão foi aberta em outro lugar: só volta quando o usuário reconectar.
        replaced: false,
        usePairingCode: false,
        pairingNumber: "",
        pairingCode: "",
        rejectCalls: this.loadRejectCalls(name),
        statusContacts: this.loadStatusContacts(name),
        credsWrites: new Set(),
        videoCache: createVideoCache(),
        videoUploads: new Map(),
      });
    }
    return this.sessions.get(name);
  }

  // Persiste em disco se a sessão deve recusar chamadas, para sobreviver a reinícios.
  loadStatusContacts(sessionName) {
    try {
      const contacts = JSON.parse(fs.readFileSync(path.join(this.sessionsDir, sessionName, "status-contacts.json"), "utf8"));
      return new Set(Array.isArray(contacts) ? contacts : []);
    } catch { return new Set(); }
  }

  rememberStatusContacts(session, contacts) {
    const known = session.statusContacts || (session.statusContacts = new Set());
    const previousSize = known.size;
    for (const contact of contacts || []) {
      const raw = String(contact.phoneNumber || contact.id || "");
      if (/^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(raw)) known.add(jidNormalizedUser(raw));
    }
    if (known.size === previousSize) return;
    try {
      fs.mkdirSync(path.join(this.sessionsDir, session.name), { recursive: true });
      fs.writeFileSync(path.join(this.sessionsDir, session.name, "status-contacts.json"), JSON.stringify([...known]));
    } catch (error) {
      logger.warn({ err: error?.message, session: session.name }, "Falha ao salvar contatos de status");
    }
  }

  rejectCallsFile(sessionName) {
    return path.join(this.sessionsDir, sessionName, "bloqueio.json");
  }

  loadRejectCalls(sessionName) {
    try {
      const raw = fs.readFileSync(this.rejectCallsFile(sessionName), "utf8");
      return Boolean(JSON.parse(raw)?.rejectCalls);
    } catch { return false; }
  }

  saveRejectCalls(sessionName, value) {
    try {
      fs.mkdirSync(path.join(this.sessionsDir, sessionName), { recursive: true });
      fs.writeFileSync(this.rejectCallsFile(sessionName), JSON.stringify({ rejectCalls: Boolean(value) }));
    } catch {
      // Se não conseguir gravar, ainda mantém em memória — sumirá no próximo restart.
    }
  }

  setRejectCalls(sessionName, value) {
    const session = this.getOrCreateState(sessionName);
    session.rejectCalls = Boolean(value);
    this.saveRejectCalls(session.name, session.rejectCalls);
    logger.info({ session: session.name, rejectCalls: session.rejectCalls }, "Bloqueio de chamadas atualizado");
    return session.rejectCalls;
  }

  async requireConnectedSocket(sessionName) {
    const session = this.getOrCreateState(sessionName);
    if (session.socket && session.status === "conectado") return session.socket;
    if (this.shuttingDown) throw new HttpError(503, SHUTTING_DOWN_MESSAGE);
    // Reconectar sozinho derrubaria a outra conexão, e as duas ficariam brigando.
    if (session.replaced) {
      throw new HttpError(503, "A sessão do WhatsApp foi aberta em outro lugar. Feche a outra conexão e clique em Reconectar.");
    }

    // A hospedagem encerra o processo ocioso e o primeiro envio é o que o
    // acorda: nesse momento a sessão salva em disco pode nem ter começado a
    // conectar. Inicia a reconexão aqui em vez de recusar o envio.
    const credenciais = path.join(this.sessionsDir, session.name, "creds.json");
    if (!session.socket && !session.starting && !session.reconnectTimer && fs.existsSync(credenciais))
      this.start(session.name).catch(() => {});

    // Estados transientes (reconectando/iniciando/pairing-em-andamento): espera
    // a sessao estabilizar antes de jogar erro. Cobre tanto o "primeiro envio
    // apos reconexao" quanto o boot a frio, que inclui buscar a versao do
    // WhatsApp Web e refazer o handshake.
    const podeEstabilizar = (s) => s === "reconectando" || s === "iniciando" || s === "pairing";
    const inicio = Date.now();
    while (Date.now() - inicio < 25_000 && (session.starting || session.reconnectTimer || podeEstabilizar(session.status))) {
      await new Promise((r) => setTimeout(r, 500));
      if (session.socket && session.status === "conectado") return session.socket;
      if (session.status === "desconectado" || session.status === "erro" || session.status === "qr") break;
    }
    throw new HttpError(503, "WhatsApp não conectado. Gere o QR Code, leia no celular e tente novamente.");
  }

  async createSocket(session) {
    const generation = session.connectionGeneration;
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const sessionDir = path.join(this.sessionsDir, session.name);
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const version = await this.fetchVersion();
    if (session.connectionGeneration !== generation) return null;

    const socket = this.makeSocket({
      version,
      auth: state,
      printQRInTerminal: false,
      browser: ["IXTV Gestor", "Chrome", "1.0.0"],
      // Não força "online" ao conectar — quem olha o chip vê "visto por último",
      // comportamento de chip humano que abre o app só pra mandar mensagem.
      markOnlineOnConnect: false,
      // Reaproveita o vídeo já enviado ao WhatsApp (ver prepareVideo).
      mediaCache: session.videoCache,
      // Gera a prévia rica de links (card com imagem do site) nas mensagens de
      // texto que contêm uma URL — usa a OG image/título do site. Requer a lib
      // link-preview-js instalada (dependência declarada). "true" sobe a imagem
      // em alta qualidade (card grande, como no WhatsApp normal).
      generateHighQualityLinkPreview: true,
      logger,
      // Responde aos "retry receipts": quando o aparelho do destinatario nao
      // consegue descriptografar e pede reenvio, o Baileys busca a mensagem
      // original aqui pra re-encriptar e reenviar. SEM isso, a mensagem fica
      // eternamente como "Aguardando mensagem. Essa acao pode levar alguns
      // instantes." no WhatsApp do cliente.
      getMessage: async (key) => {
        const stored = session.msgStore && key?.id ? session.msgStore.get(key.id) : null;
        return stored || undefined;
      },
    });

    session.msgStore = session.msgStore || new Map();
    session.socket = socket;
    socket.ev.on("creds.update", () => {
      if (session.socket !== socket) return;
      // Guarda a gravação em andamento para o shutdown esperar por ela.
      // Uma falha aqui (disco cheio, pasta apagada) não pode encerrar o processo:
      // ele cuida de todos os aparelhos. A próxima gravação salva tudo de novo.
      const write = Promise.resolve(saveCreds())
        .catch((error) => {
          if (session.socket !== socket) return; // sessão encerrada: nada a salvar
          console.error(`[whatsapp-api] Falha ao gravar as credenciais da sessão ${session.name}:`, error?.code || errorMessage(error));
        })
        .finally(() => session.credsWrites.delete(write));
      session.credsWrites.add(write);
      return write;
    });
    socket.ev.on("messaging-history.set", ({ contacts }) => this.rememberStatusContacts(session, contacts));
    socket.ev.on("contacts.upsert", contacts => this.rememberStatusContacts(session, contacts));
    socket.ev.on("contacts.update", contacts => this.rememberStatusContacts(session, contacts));

    // Memoriza toda mensagem (enviada e recebida) por id, pra o getMessage acima
    // conseguir reenviar quando o destinatario pedir retry (falha de descripto).
    socket.ev.on("messages.upsert", ({ messages, type }) => {
      for (const m of messages || []) {
        if (m?.key?.id && m.message) rememberMessage(session, m.key.id, m.message);
      }
      // "notify" = mensagem nova; "append" vem de sincronização de histórico.
      if (type === "notify" && session.socket === socket)
        void this.forwardIncomingMessages(session, socket, messages).catch((error) =>
          logger.warn({ session: session.name, error: errorMessage(error) }, "Falha ao ler mensagem recebida"));
    });
    socket.ev.on("messages.update", (updates) => {
      if (session.socket !== socket) return;
      void this.forwardDeliveryUpdates(session, updates);
    });

    // Recusa chamadas de voz/vídeo enquanto bloqueio_chamadas estiver ativo.
    // Rejeita em qualquer status nao-terminal: algumas versoes do Baileys
    // emitem so "ringing" antes de "offer", outras o contrario — bloqueando
    // so em "offer" perdiamos chamadas. Status terminais (accept/reject/
    // timeout) sao ignorados pra evitar reenvio em loop.
    socket.ev.on("call", async (events) => {
      if (!session.rejectCalls) return;
      for (const ev of events || []) {
        if (!ev?.id || !ev?.from) continue;
        if (ev.status === "accept" || ev.status === "reject" || ev.status === "timeout") continue;
        try {
          await rejectCallSafe(socket, ev.id, ev.from);
          logger.info({ session: session.name, callId: ev.id, from: ev.from, status: ev.status }, "Chamada rejeitada");
        } catch (err) {
          logger.warn({ err: err?.message || String(err), session: session.name, callId: ev.id, from: ev.from }, "Falha ao rejeitar chamada");
        }
      }
    });

    // Não marca mensagens como lidas automaticamente — usuário prefere abrir
    // o WhatsApp no celular e ver o que é novo (indicador de não-lida intacto).

    socket.ev.on("connection.update", async (update) => {
      // Eventos atrasados de um socket encerrado não podem alterar a sessão atual.
      if (session.socket !== socket) return;
      const { connection, lastDisconnect, qr } = update;

      // No modo de pareamento por código, ignoramos o QR (mostramos só o código).
      if (qr && !session.usePairingCode) {
        const qrImage = await qrcode.toDataURL(qr);
        if (session.socket !== socket) return;
        session.qr = qr;
        session.qrImage = qrImage;
        session.status = "qr";
      }

      if (connection === "open") {
        session.status = "conectado";
        session.qr = "";
        session.qrImage = "";
        session.lastError = "";
        session.reconnectAttempts = 0;
        session.usePairingCode = false;
        session.pairingNumber = "";
        session.pairingCode = "";
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        // "Connection Failure" (405): o WhatsApp RECUSOU a conexão. Durante o
        // pareamento isso é quase sempre excesso de tentativas (rate limit).
        const recusado = statusCode === 405;
        // 440 (connectionReplaced): a MESMA sessão foi aberta em outro lugar —
        // outra instância do serviço lendo a mesma pasta ./sessions, ou WhatsApp
        // Web com este número. Reconectar aqui só faz as duas instâncias brigarem
        // em loop (cada reconexão derruba a outra), então NÃO reconecta.
        const substituido = statusCode === DisconnectReason.connectionReplaced;
        const emPareamento = session.usePairingCode; // ainda não abriu a conexão
        session.socket = null;
        session.lastError = lastDisconnect?.error?.message || "Conexão fechada.";

        // Loga SEMPRE o motivo (número + nome) pra dar pra diagnosticar depois
        // "por que o WhatsApp caiu" olhando o log da Hostinger (LOG_LEVEL=info).
        logger.warn(
          { session: session.name, statusCode, motivo: nomeMotivoDesconexao(statusCode), erro: session.lastError },
          "Conexão do WhatsApp fechada",
        );

        if (loggedOut) {
          // Sessão encerrada no celular: credenciais salvas ficam inválidas.
          // Apaga a pasta para o próximo start gerar um QR Code novo.
          session.status = "desconectado";
          session.qr = "";
          session.qrImage = "";
          this.clearCredentials(session);
        } else if (recusado && emPareamento) {
          // NÃO reconectar em loop: cada reconexão pede um novo código e piora o
          // bloqueio. Para, limpa o estado de pareamento e orienta o usuário.
          session.status = "erro";
          session.usePairingCode = false;
          session.pairingNumber = "";
          session.pairingCode = "";
          session.lastError =
            "O WhatsApp recusou a conexão (excesso de tentativas). Aguarde 10-15 minutos antes de tentar de novo e, se possível, use o QR Code em vez do código.";
          this.clearCredentials(session);
        } else if (substituido) {
          // Conflito de instâncias: parar aqui evita o loop de reconexão. NÃO
          // apaga credenciais (a sessão ainda é válida — só está sendo usada em
          // dois lugares); o usuário fecha a outra conexão e clica em Reconectar.
          session.status = "erro";
          session.replaced = true;
          session.lastError =
            "A sessão foi aberta em outro lugar (outra instância do serviço ou WhatsApp Web com este número). Feche a outra conexão e clique em Reconectar. Se você não abriu em lugar nenhum, um processo antigo do serviço pode ter ficado rodando depois de um deploy.";
        } else {
          // Quedas transitórias (515 restart, 428, 408...): reconecta sozinho.
          session.status = "reconectando";
          this.scheduleReconnect(session);
        }
      }
    });

    // Pareamento por código: se pedido e ainda não registrado, solicita o código
    // de 8 dígitos para o número informado (sem QR).
    // O requestPairingCode falha se chamado cedo demais (socket ainda abrindo),
    // então tentamos algumas vezes com intervalo crescente antes de desistir.
    if (session.usePairingCode && session.pairingNumber && !state.creds.registered) {
      // No máximo 2 tentativas: cada requestPairingCode é uma solicitação real ao
      // WhatsApp; pedir muitas em sequência também contribui para o rate limit.
      let code = "";
      let ultimoErro = null;
      for (let tentativa = 1; tentativa <= 2 && !code; tentativa++) {
        try {
          await new Promise((resolve) => setTimeout(resolve, tentativa === 1 ? 3000 : 4000));
          if (session.connectionGeneration !== generation || session.socket !== socket) return null;
          if (state.creds.registered) break; // pareou nesse meio-tempo (ex.: QR lido)
          code = await socket.requestPairingCode(session.pairingNumber);
        } catch (error) {
          ultimoErro = error;
        }
      }
      if (session.connectionGeneration !== generation || session.socket !== socket) return null;
      if (code) {
        session.pairingCode = code;
        session.status = "pairing";
        session.lastError = "";
      } else {
        session.status = "erro";
        session.lastError = ultimoErro
          ? `Não foi possível gerar o código: ${errorMessage(ultimoErro)}`
          : "Não foi possível gerar o código de pareamento. Tente novamente.";
      }
    }

    return socket;
  }

  // Reconecta com backoff exponencial (2s, 4s, 8s... até 30s), sem dar overlap
  // com um start manual nem com outro reconnect em andamento.
  scheduleReconnect(session) {
    if (this.shuttingDown || session.reconnectTimer || session.starting) return;
    const attempt = (session.reconnectAttempts || 0) + 1;
    session.reconnectAttempts = attempt;
    const delay = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      if (session.starting || session.socket) return;
      const generation = session.connectionGeneration;
      session.starting = this.createSocket(session)
        .catch((error) => {
          if (session.connectionGeneration !== generation) return;
          session.status = "reconectando";
          session.lastError = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          if (session.connectionGeneration !== generation) return;
          session.starting = null;
          if (session.status === "reconectando" && !session.socket) this.scheduleReconnect(session);
        });
    }, delay);
  }

  clearCredentials(session) {
    session.statusContacts = new Set();
    try {
      fs.rmSync(path.join(this.sessionsDir, session.name), { recursive: true, force: true });
    } catch {
      // Ignora se a pasta não existir ou estiver em uso.
    }
  }
}

// Carrega a mupdf (WASM) só uma vez. Import dinâmico: se a lib não estiver
// disponível, o erro fica contido aqui e o envio segue sem miniatura.
let _mupdfPromise = null;
function carregarMupdf() {
  if (!_mupdfPromise) _mupdfPromise = import("mupdf");
  return _mupdfPromise;
}

/**
 * Gera uma miniatura JPEG (base64) da 1ª página de um PDF, para o WhatsApp mostrar
 * a prévia do documento no celular. Defensivo: qualquer falha retorna "" e o
 * envio continua normalmente, só sem a prévia.
 */
export async function gerarThumbnailPdf(pdfBuffer) {
  try {
    const mupdf = await carregarMupdf();
    const doc = mupdf.Document.openDocument(pdfBuffer, "application/pdf");
    if (doc.countPages() < 1) return "";
    const page = doc.loadPage(0);
    const bounds = page.getBounds();
    const largura = Math.max(1, bounds[2] - bounds[0]);
    const escala = Math.min(2, 400 / largura); // alvo ~400px de largura
    const pix = page.toPixmap(mupdf.Matrix.scale(escala, escala), mupdf.ColorSpace.DeviceRGB, false);
    const jpeg = pix.asJPEG(70);
    return Buffer.from(jpeg).toString("base64");
  } catch (error) {
    logger.warn({ err: error?.message }, "falha ao gerar miniatura do PDF");
    return "";
  }
}

// Simula digitação antes do envio. Duração proporcional ao tamanho do texto,
// limitada entre 800ms e 3500ms. Mídia sem caption ainda mostra "digitando"
// um pouquinho — é como o WhatsApp normal faz quando você vai mandar foto.
// Qualquer falha é silenciosa: presence é cosmético, não pode bloquear o envio.
export async function simularDigitacao(socket, jid, texto) {
  try {
    const tamanho = String(texto || "").length;
    const durMs = Math.min(3500, Math.max(800, 250 + tamanho * 35));
    await socket.sendPresenceUpdate("composing", jid);
    await new Promise((resolve) => setTimeout(resolve, durMs));
    await socket.sendPresenceUpdate("paused", jid);
  } catch {
    // presence falhou — segue o envio normalmente.
  }
}

export function buildMediaPayload(kind, buffer, mimetype, caption = "", fileName = "") {
  const normalized = String(kind || "image").toLowerCase();
  if (normalized === "audio") return { audio: buffer, mimetype, ptt: true };
  if (normalized === "video") return { video: buffer, mimetype, caption };
  if (normalized === "document") return { document: buffer, mimetype, fileName: fileName || "arquivo", caption };
  return { image: buffer, mimetype, caption };
}
