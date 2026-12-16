import { test } from "node:test";
import assert from "node:assert/strict";
import { incomingEvents, incomingText, incomingWebhookUrl } from "../src/incoming.js";

const now = 1_800_000_000_000;
const msg = (key, message, seconds = now / 1000) => ({ key, message, messageTimestamp: seconds });

test("repassa texto de conversa individual com o telefone", async () => {
  const events = await incomingEvents([
    msg({ id: "A1", remoteJid: "5561999998888@s.whatsapp.net" }, { conversation: " Pix " }),
    msg({ id: "A2", remoteJid: "5561988887777@s.whatsapp.net" }, { extendedTextMessage: { text: "renovar" } }),
  ], { now });
  assert.deepEqual(events, [
    { id: "A1", phone: "5561999998888", text: "Pix", timestamp: now },
    { id: "A2", phone: "5561988887777", text: "renovar", timestamp: now },
  ]);
});

test("envia o nome do perfil quando existe", async () => {
  const [event] = await incomingEvents([
    { ...msg({ id: "N", remoteJid: "5561999998888@s.whatsapp.net" }, { conversation: "teste" }), pushName: " Bruno " },
  ], { now });
  assert.equal(event.pushName, "Bruno");
});

test("ignora grupo, status, próprias, antigas, longas e sem texto", async () => {
  const events = await incomingEvents([
    msg({ id: "G", remoteJid: "123@g.us" }, { conversation: "pix" }),
    msg({ id: "S", remoteJid: "status@broadcast" }, { conversation: "pix" }),
    msg({ id: "M", remoteJid: "5561999998888@s.whatsapp.net", fromMe: true }, { conversation: "pix" }),
    msg({ id: "O", remoteJid: "5561999998888@s.whatsapp.net" }, { conversation: "pix" }, now / 1000 - 600),
    msg({ id: "L", remoteJid: "5561999998888@s.whatsapp.net" }, { conversation: "x".repeat(201) }),
    msg({ id: "I", remoteJid: "5561999998888@s.whatsapp.net" }, { imageMessage: {} }),
  ], { now });
  assert.deepEqual(events, []);
});

test("contato LID usa o telefone alternativo ou o mapa da sessão", async () => {
  const events = await incomingEvents([
    msg({ id: "L1", remoteJid: "111@lid", remoteJidAlt: "5561999998888@s.whatsapp.net" }, { conversation: "pix" }),
    msg({ id: "L2", remoteJid: "222@lid" }, { conversation: "pix" }),
    msg({ id: "L3", remoteJid: "333@lid" }, { conversation: "pix" }),
  ], { now, lidToPn: async (lid) => (lid === "222@lid" ? "5561977776666@s.whatsapp.net" : null) });
  assert.deepEqual(events.map((e) => [e.id, e.phone]), [["L1", "5561999998888"], ["L2", "5561977776666"]]);
});

test("lê texto dentro de mensagem temporária", () => {
  assert.equal(incomingText({ message: { ephemeralMessage: { message: { conversation: "vencimento" } } } }), "vencimento");
});

test("endereço do webhook vem do aviso de entrega quando não informado", () => {
  assert.equal(incomingWebhookUrl("", "https://g.test/webhook/whatsapp/delivery"), "https://g.test/webhook/whatsapp/incoming");
  assert.equal(incomingWebhookUrl("https://x.test/in", "https://g.test/webhook/whatsapp/delivery"), "https://x.test/in");
  assert.equal(incomingWebhookUrl("", ""), "");
});
