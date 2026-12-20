import "./runtime-resources.js";
import { createApp } from "./app.js";
import { BaileysSessionManager } from "./baileys-manager.js";
import { sessionStorageDirectory } from './session-storage.js';

// A libsignal escreve o estado criptográfico das sessões diretamente em
// console.info/warn. Esses objetos incluem chaves privadas e não podem ir para
// os logs da hospedagem. Suprime somente as mensagens que carregam esse estado.
const LOGS_PRIVADOS_LIBSIGNAL = [
  /^Closing session:/,
  /^Opening session:/,
  /^Session already closed(?:\s|$)/,
  /^Removing old closed session:/,
  /^Closing open session in favor of incoming prekey bundle/,
  /^Deleting session closed at/,
  /^Deleting old closed session/,
];
for (const method of ["log", "info", "warn"]) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    if (
      typeof args[0] === "string" &&
      LOGS_PRIVADOS_LIBSIGNAL.some((pattern) => pattern.test(args[0]))
    ) return;
    original(...args);
  };
}

const port = Number(process.env.PORT || 3001);
const apiToken = process.env.API_TOKEN || process.env.WA_SESSION_API_TOKEN || "";
const manager = new BaileysSessionManager({
  sessionsDir: sessionStorageDirectory(process.env.SESSIONS_DIR || 'sessions'),
  defaultCountry: process.env.WA_DEFAULT_COUNTRY || "55",
  defaultSession: process.env.SESSION_NAME || process.env.WA_SESSION_NAME_DEFAULT || "default",
  deliveryWebhookUrl: process.env.DELIVERY_WEBHOOK_URL || "",
  incomingWebhookUrl: process.env.INCOMING_WEBHOOK_URL || "",
  deliveryWebhookToken: apiToken,
});

const app = createApp({
  manager,
  apiToken,
});

const server = app.listen(port, (error) => {
  // No Express 5, a falha ao abrir a porta chega aqui. Seguir em frente criaria
  // uma segunda instância disputando as mesmas sessões do WhatsApp.
  if (error) {
    console.error(`Não foi possível abrir a porta ${port}: ${error.code || error.message}`);
    process.exit(1);
  }
  console.log(`Gestor WhatsApp API rodando em http://localhost:${port}`);
  manager.restoreSessions()
    .then((names) => { if (names.length) console.log(`Sessões restauradas no boot: ${names.join(", ")}`); })
    .catch(() => {});
});

// Encerramento no deploy/reinício: termina os envios em andamento, fecha as
// conexões do WhatsApp sem logout e espera as credenciais serem gravadas.
const DRAIN_TIMEOUT_MS = 20_000;
const FORCE_EXIT_MS = 25_000;
let shuttingDown = false;
// Uma falha assíncrona numa sessão não pode derrubar os outros aparelhos. Grava
// só código e mensagem: o objeto do erro pode carregar dados da sessão.
process.on("unhandledRejection", (reason) => {
  console.error("[whatsapp-api] Falha assíncrona não tratada:", reason?.code || "", reason instanceof Error ? reason.message : "");
});
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} recebido: encerrando a API do WhatsApp sem desconectar as sessões.`);
  setTimeout(() => {
    console.warn("Encerramento demorou demais; saindo assim mesmo.");
    process.exit(1);
  }, FORCE_EXIT_MS).unref();
  app.locals.draining = true;
  // close() para de aceitar conexões e espera as requisições em andamento.
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
    server.close(() => { clearTimeout(timer); resolve(); });
    server.closeIdleConnections();
  });
  try {
    await manager.shutdown();
  } catch (error) {
    console.error("Falha ao encerrar as sessões do WhatsApp:", error instanceof Error ? error.message : error);
  }
  console.log("API do WhatsApp encerrada.");
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void shutdown(signal));
