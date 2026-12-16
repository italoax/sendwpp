// Expõe a normalização de telefone incluída neste serviço.
export { normalizeBrazilPhone } from "./shared/index.js";
import { normalizeBrazilPhone } from "./shared/index.js";

export function toJid(phone, defaultCountry = "55") {
  const value = String(phone ?? "").trim();
  if (value.includes("@")) return value;
  return `${normalizeBrazilPhone(value, defaultCountry)}@s.whatsapp.net`;
}

export function resolveSessionName(sessionName, defaultSession = "default") {
  const raw = String(sessionName || defaultSession || "default").trim().toLowerCase();
  const safe = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return safe || "default";
}

// Celulares brasileiros antigos podem estar no WhatsApp sem o nono dígito (e
// números digitados sem ele podem ter ganho o 9). Devolve o JID informado e a
// outra forma, para consultar as duas no WhatsApp. Fixos não têm variação.
export function brazilJidCandidates(jid) {
  const match = /^55(\d{2})(\d{8,9})@s\.whatsapp\.net$/.exec(String(jid ?? ""));
  if (!match) return [jid];
  const [, ddd, local] = match;
  if (local.length === 9 && local.startsWith("9"))
    return [jid, `55${ddd}${local.slice(1)}@s.whatsapp.net`];
  if (local.length === 8 && /^[6-9]/.test(local))
    return [jid, `55${ddd}9${local}@s.whatsapp.net`];
  return [jid];
}
