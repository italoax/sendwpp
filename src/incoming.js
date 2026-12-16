// Mensagens de texto recebidas de clientes, repassadas ao gestor para a
// resposta automática ("pix", "renovar", "vencimento"). Só conversas
// individuais: grupos, Status, canais e mensagens próprias ficam de fora.
import {
  isLidUser,
  isPnUser,
  jidDecode,
  normalizeMessageContent,
} from "@whiskeysockets/baileys";

// Textos maiores que isto são conversa, não um pedido de cobrança.
export const INCOMING_TEXT_MAX = 200;
// Ao reconectar, o WhatsApp reentrega mensagens antigas: estas não são respondidas.
export const INCOMING_MAX_AGE_MS = 5 * 60_000;

export function incomingText(message) {
  const content = normalizeMessageContent(message?.message);
  const text =
    content?.conversation ??
    content?.extendedTextMessage?.text ??
    content?.buttonsResponseMessage?.selectedDisplayText ??
    content?.templateButtonReplyMessage?.selectedDisplayText ??
    "";
  return String(text).trim();
}

const phoneOf = (jid) => (isPnUser(jid) ? jidDecode(jid)?.user || "" : "");

// Número do remetente. Contatos novos chegam como LID (sem telefone): usa o
// telefone alternativo da mensagem ou o mapa LID → telefone da sessão.
export async function incomingPhone(key, lidToPn = async () => null) {
  const jid = String(key?.remoteJid || "");
  if (isPnUser(jid)) return phoneOf(jid);
  if (!isLidUser(jid)) return "";
  const alt = phoneOf(String(key?.remoteJidAlt || ""));
  if (alt) return alt;
  const pn = await lidToPn(jid).catch(() => null);
  return pn ? phoneOf(String(pn)) : "";
}

// Converte o lote do messages.upsert nos eventos que o gestor recebe.
export async function incomingEvents(messages, { now = Date.now(), lidToPn } = {}) {
  const events = [];
  for (const message of messages || []) {
    const key = message?.key;
    if (!key?.id || key.fromMe) continue;
    const jid = String(key.remoteJid || "");
    if (!isPnUser(jid) && !isLidUser(jid)) continue;
    const text = incomingText(message);
    if (!text || text.length > INCOMING_TEXT_MAX) continue;
    const timestamp = Number(message.messageTimestamp || 0) * 1000;
    if (timestamp && now - timestamp > INCOMING_MAX_AGE_MS) continue;
    const phone = await incomingPhone(key, lidToPn);
    if (!/^\d{8,15}$/.test(phone)) continue;
    // Nome do perfil: usado na resposta a quem ainda não é cliente.
    const pushName = String(message.pushName || "").trim().slice(0, 60);
    events.push({ id: String(key.id), phone, text, timestamp: timestamp || now, ...(pushName ? { pushName } : {}) });
  }
  return events;
}

// Sem endereço próprio, usa o do aviso de entrega trocando /delivery por /incoming.
export function incomingWebhookUrl(explicit, deliveryUrl) {
  const url = String(explicit || "").trim();
  if (url) return url;
  const delivery = String(deliveryUrl || "").trim();
  return /\/delivery\/?$/.test(delivery) ? delivery.replace(/\/delivery\/?$/, "/incoming") : "";
}
