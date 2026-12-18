import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ENTRIES = 20;

// Vídeos longos vão para vários clientes em sequência. O Baileys guarda aqui a
// referência do vídeo já enviado ao WhatsApp: os próximos clientes recebem o
// mesmo arquivo sem baixar e subir tudo de novo. Guarda só a referência
// (poucos KB), nunca o vídeo.
export function createVideoCache({ ttlMs = TTL_MS, maxEntries = MAX_ENTRIES, now = Date.now } = {}) {
  const entries = new Map();
  return {
    async get(key) {
      return entries.get(key)?.value;
    },
    async set(key, value) {
      entries.delete(key);
      entries.set(key, { value, createdAt: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    async del(key) {
      entries.delete(key);
    },
    // Consultado antes de baixar: descarta a referência vencida.
    has(key) {
      const entry = entries.get(key);
      if (entry && now() - entry.createdAt >= ttlMs) entries.delete(key);
      return entries.has(key);
    },
  };
}

// O Baileys identifica o vídeo pelo caminho local: a mesma sessão e URL geram
// sempre o mesmo caminho, mesmo depois de o arquivo ser apagado.
export function videoFilePath(sessionName, url) {
  const id = createHash("sha256").update(`${sessionName}\n${url}`).digest("hex");
  return path.join(os.tmpdir(), `gestor-video-${process.pid}-${id}.mp4`);
}
