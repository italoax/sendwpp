import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { BaileysSessionManager, PIX_TEST_FORMATS } from '../src/baileys-manager.js';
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
const bizOf = ([, , options]) => options.additionalNodes[0];
const flowOf = relay => bizOf(relay).content[0].content[0].attrs;

test('o teste manda a mensagem de botões em cada variação da marcação', async () => {
  const { manager, relays, sessionsDir } = fixture();
  const result = await manager.sendPixFormatTest('test', '11988888888', payment);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(item => item.format), PIX_TEST_FORMATS);
  assert.deepEqual(PIX_TEST_FORMATS, ['botoesHospedado', 'botoesSemQualidade', 'botoesSimples', 'botoesSoQualidade']);
  assert.ok(result.results.every(item => item.ok && item.messageId));
  assert.equal(relays.length, 4);
  const marks = relays.map(relay => {
    const biz = bizOf(relay);
    return { hosted: biz.attrs.host_storage === '2', quality: biz.content.some(node => node.tag === 'quality_control') };
  });
  assert.deepEqual(marks, [
    { hosted: true, quality: true },
    { hosted: true, quality: false },
    { hosted: false, quality: false },
    { hosted: false, quality: true },
  ]);
  const messages = relays.map(([, message]) => decode(message).buttonsMessage);
  const codes = messages.map(m => JSON.parse(m.buttons[0].nativeFlowInfo.paramsJson).copy_code);
  assert.equal(new Set(codes).size, 1, 'o mesmo código em todos');
  messages.forEach((m, i) => {
    assert.equal(m.buttons[0].nativeFlowInfo.name, 'cta_copy');
    assert.match(m.contentText, new RegExp(`^\\*Teste formato ${'DEFG'[i]}[\\s\\S]*Mensalidade$`));
  });
  for (const relay of relays) assert.deepEqual(flowOf(relay), { v: '9', name: 'mixed' });
  // Não agenda a reserva em texto nem mexe na lista.
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(manager.pixFallbacks.size, 0);
  assert.equal(existsSync(join(sessionsDir, 'test', 'pix-texto.json')), false);
});

test('um formato recusado não impede os outros', async () => {
  const { manager, session } = fixture();
  let call = 0;
  session.socket.waitForMessage = async () =>
    (++call === 2 ? { tag: 'ack', attrs: { class: 'message', error: '405' } } : { tag: 'ack', attrs: { class: 'message' } });
  const result = await manager.sendPixFormatTest('test', '11988888888', payment);
  assert.deepEqual(result.results.map(item => item.ok), [true, false, true, true]);
  assert.match(result.results[1].error, /405/);
});

test('a cobrança normal vai no formato F (sem aviso da Meta), e PIX_BUTTON_FORMAT troca', async () => {
  const { manager, relays } = fixture();
  await manager.sendPixPayment('test', '11988888888', payment);
  assert.equal(decode(relays[0][1]).buttonsMessage.buttons[0].nativeFlowInfo.name, 'cta_copy');
  assert.deepEqual(bizOf(relays[0]).attrs, {});
  assert.equal(bizOf(relays[0]).content.length, 1);
  manager.shutdown?.();
  assert.equal(new BaileysSessionManager({ pixButtonFormat: 'atual' }).pixButtonFormat, 'atual');
  assert.equal(new BaileysSessionManager({ pixButtonFormat: 'xyz' }).pixButtonFormat, 'botoesSimples');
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
  assert.equal((await response.json()).results.length, 4);
});
