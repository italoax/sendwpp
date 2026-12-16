import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { BaileysSessionManager, PIX_BUTTON_FORMATS } from '../src/baileys-manager.js';
import { createApp } from '../src/app.js';

const payment = {
  amount: '25.00', body: 'Mensalidade',
  pix: { key: 'recebimentos@example.com', keyType: 'Email', merchantName: 'Titular' },
};

function fixture() {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'sendwpp-pix-test-'));
  const manager = new BaileysSessionManager({ pixFallbackDelayMs: 20, pixTestPauseMs: 0, sendGapMs: [0, 0], sessionsDir });
  const session = manager.getOrCreateState('test');
  const relays = [];
  session.status = 'conectado';
  session.socket = {
    user: { id: '5511999999999:7@s.whatsapp.net' },
    waitForMessage: async () => ({ tag: 'ack', attrs: { class: 'message' } }),
    relayMessage: async (...args) => { relays.push(args); },
    sendMessage: async () => { throw new Error('o teste não manda texto'); },
  };
  manager.resolveJid = async () => '5511888888888@s.whatsapp.net';
  return { manager, session, relays, sessionsDir };
}

const decode = message => proto.Message.decode(proto.Message.encode(message).finish());
const interactiveOf = message => message.interactiveMessage || message.viewOnceMessage.message.interactiveMessage;

test('o teste manda a cobrança nos três formatos, com o mesmo código Pix', async () => {
  const { manager, relays, sessionsDir } = fixture();
  const result = await manager.sendPixFormatTest('test', '11988888888', payment);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(item => item.format), Object.keys(PIX_BUTTON_FORMATS));
  assert.ok(result.results.every(item => item.ok && item.messageId));
  assert.equal(relays.length, 3);
  const [a, b, c] = relays.map(([, message]) => decode(message));
  assert.equal(a.interactiveMessage.header, null);
  assert.equal(b.interactiveMessage.header.hasMediaAttachment, false);
  assert.match(b.interactiveMessage.footer.text, /copiar/);
  assert.equal(c.viewOnceMessage.message.messageContextInfo.deviceListMetadataVersion, 2);
  const codes = [a, b, c].map(m => JSON.parse(interactiveOf(m).nativeFlowMessage.buttons[0].buttonParamsJson).copy_code);
  assert.equal(new Set(codes).size, 1, 'o mesmo código nos três formatos');
  [a, b, c].forEach((m, i) => {
    assert.match(interactiveOf(m).body.text, new RegExp(`^\\*Teste formato ${'ABC'[i]}`));
    assert.match(interactiveOf(m).body.text, /Mensalidade$/);
  });
  for (const [, , options] of relays)
    assert.equal(options.additionalNodes[0].content[0].content[0].attrs.name, 'mixed');
  // Não agenda a reserva em texto nem mexe na lista.
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(manager.pixFallbacks.size, 0);
  assert.equal(existsSync(join(sessionsDir, 'test', 'pix-texto.json')), false);
});

test('um formato recusado não impede os outros', async () => {
  const { manager, session } = fixture();
  let call = 0;
  session.socket.waitForMessage = async () =>
    (++call === 2 ? { tag: 'ack', attrs: { class: 'message', error: '479' } } : { tag: 'ack', attrs: { class: 'message' } });
  const result = await manager.sendPixFormatTest('test', '11988888888', payment);
  assert.deepEqual(result.results.map(item => item.ok), [true, false, true]);
  assert.match(result.results[1].error, /479/);
});

test('a cobrança normal continua no formato atual', async () => {
  const { manager, relays } = fixture();
  await manager.sendPixPayment('test', '11988888888', payment);
  const message = decode(relays[0][1]);
  assert.equal(message.interactiveMessage.header, null);
  assert.equal(message.viewOnceMessage, null);
  manager.shutdown?.();
});

test('rota do teste exige token e número', async t => {
  const { manager, relays } = fixture();
  const server = createServer(createApp({ manager, apiToken: 'test-token' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/api/messages/send/pix-test`;
  const request = (body, auth = true) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer test-token' } : {}) },
    body: JSON.stringify(body),
  });
  const payload = { session: 'test', number: '11988888888', ...payment };
  assert.equal((await request(payload, false)).status, 404);
  assert.equal((await request({ ...payment, session: 'test' })).status, 400);
  assert.equal(relays.length, 0);
  const response = await request(payload);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).results.length, 3);
});
