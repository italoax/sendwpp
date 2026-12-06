import "./runtime-resources.js";
import { createApp } from "./app.js";
import { BaileysSessionManager } from "./baileys-manager.js";
import { sessionStorageDirectory } from './session-storage.js';

// A libsignal escreve o estado criptogrÃ¡fico das sessÃµes diretamente em
// console.info/warn. Esses objetos incluem chaves privadas e nÃ£o podem ir para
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
  deliveryWebhookToken: apiToken,
});

const app = createApp({
  manager,
  apiToken,
});

app.listen(port, () => {
  console.log(`Gestor WhatsApp API rodando em http://localhost:${port}`);
  manager.restoreSessions()
    .then((names) => { if (names.length) console.log(`Sessões restauradas no boot: ${names.join(", ")}`); })
    .catch(() => {});
});
