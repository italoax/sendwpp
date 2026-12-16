import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { proto } from '@whiskeysockets/baileys';
import { pixPaymentParameters } from '../src/pix-payment.js';
import { BaileysSessionManager } from '../src/baileys-manager.js';
import { createApp } from '../src/app.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const payment = {
  amount: '30.01', body: 'Mensalidade',
  pix: { key: 'recebimentos@example.com', keyType: 'Email', merchantName: 'Titular' },
};

function fields(code) {
  const result = {};
  for (let offset = 0; offset < code.length;) {
    const id = code.slice(offset, offset + 2), length = Number(code.slice(offset + 2, offset + 4));
    assert.ok(Number.isInteger(length) && length > 0 && offset + 4 + length <= code.length);
    result[id] = code.slice(offset + 4, offset + 4 + length);
    offset += 4 + length;
  }
  return result;
}

test('gera Pix Copia e Cola com o valor exato e identificador distinto sem resumo de pedido', () => {
  const first = pixPaymentParameters(payment);
  assert.notEqual(first.referenceId, pixPaymentParameters(payment).referenceId);
  for (const [amount, expected] of [['0.01', '0.01'], ['30.01', '30.01'], [30, '30.00']]) {
    const result = pixPaymentParameters({ ...payment, amount });
    assert.equal(result.parameters.display_text, 'Copiar código Pix');
    const code = fields(result.parameters.copy_code);
    assert.equal(code['54'], expected);
    assert.equal(fields(code['62'])['05'], result.referenceId);
    assert.match(result.referenceId, /^[a-zA-Z0-9]{25}$/);
  }
});

test('normaliza os tipos de chave usados em Minha Conta sem alterar email ou EVP', () => {
  for (const [keyType, key, expectedKey] of [
    ['Celular', '(11) 99999-9999', '+5511999999999'],
    ['PHONE', '+55 11 99999-9999', '+5511999999999'],
    ['CPF', '123.456.789-01', '12345678901'],
    ['CNPJ', '12.345.678/0001-90', '12345678000190'],
    ['Email', 'a@example.com', 'a@example.com'],
    ['Email', 'Titular@EXAMPLE.COM', 'titular@example.com'],
    ['CNPJ', '12.ABC.345/01DE-35', '12ABC34501DE35'],
    ['Aleatória', '12345678-1234-1234-1234-123456789abc', '12345678-1234-1234-1234-123456789abc'],
  ]) {
    const params = pixPaymentParameters({ ...payment, pix: { ...payment.pix, keyType, key } }).parameters;
    assert.equal(fields(fields(params.copy_code)['26'])['01'], expectedKey);
  }
});

test('rejeita valores imprecisos e chaves incompletas antes de conectar', async () => {
  const manager = new BaileysSessionManager();
  manager.requireConnectedSocket = () => assert.fail('não deve conectar');
  for (const amount of ['0', '-1', 'NaN', 'Infinity', '', '30,00', '0.001', '1e2', true, {}, '10000000000']) {
    await assert.rejects(manager.sendPixPayment('test', '11999999999', { ...payment, amount }), { statusCode: 400 });
  }
  for (const pix of [{}, { ...payment.pix, keyType: 'Outro' }, { ...payment.pix, key: 'inválida' }, { ...payment.pix, key: 'a'.repeat(66) + '@example.com' }]) {
    await assert.rejects(manager.sendPixPayment('test', '11999999999', { ...payment, pix }), { statusCode: 400 });
  }
  await assert.rejects(manager.sendPixPayment('test', '123@g.us', payment), { statusCode: 400 });
});

test('bloqueia chave de celular sem nono dígito sem tentar adivinhar o recebedor', async () => {
  const manager = new BaileysSessionManager();
  manager.requireConnectedSocket = () => assert.fail('não deve conectar nem enviar');
  for (const key of ['(11) 8888-7777', '1188887777', '551188887777', '+551188887777', '(11) 88888-7777']) {
    await assert.rejects(manager.sendPixPayment('test', '11999999999', {
      ...payment, pix: { ...payment.pix, keyType: 'Celular', key },
    }), error => error.statusCode === 400 && /9 dígitos/.test(error.message));
  }
});

test('celular copiado do banco mantém todos os dígitos no código Pix', () => {
  for (const key of ['11988887777', '(11) 98888-7777', '+55 (11) 98888-7777']) {
    const result = pixPaymentParameters({ ...payment, pix: { ...payment.pix, keyType: 'Celular', key } });
    assert.equal(fields(fields(result.parameters.copy_code)['26'])['01'], '+5511988887777');
  }
});

function fixture() {
  const manager = new BaileysSessionManager();
  const session = manager.getOrCreateState('test');
  const sends = [];
  session.status = 'conectado';
  session.socket = {
    user: { id: '5511999999999:7@s.whatsapp.net' },
    waitForMessage: async () => ({ tag: 'ack', attrs: { class: 'message' } }),
    relayMessage: async (...args) => {
      assert.ok(session.msgStore.has(args[2].messageId), 'mensagem disponível para reenvio antes do relay');
      sends.push(args);
    },
  };
  manager.resolveJid = async () => '5511888888888@s.whatsapp.net';
  return { manager, session, sends };
}

test('envia mensagem e botão de copiar o código Pix, sem resumo ou marcação de IA', async () => {
  const { manager, sends } = fixture();
  const result = await manager.sendPixPayment('test', '11999999999', payment);
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  const decoded = proto.Message.decode(proto.Message.encode(sends[0][1]).finish());
  // Padrão: mensagem de botões com o botão nativo de copiar (formato D).
  const buttons = decoded.buttonsMessage.buttons;
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].type, proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW);
  assert.equal(buttons[0].nativeFlowInfo.name, 'cta_copy');
  assert.equal(buttons[0].buttonText.displayText, 'Copiar código Pix');
  const params = JSON.parse(buttons[0].nativeFlowInfo.paramsJson);
  assert.equal(params.display_text, 'Copiar código Pix');
  assert.match(params.copy_code, /^000201/);
  const code = fields(params.copy_code);
  assert.equal(fields(code['26'])['01'], payment.pix.key);
  assert.equal(code['54'], '30.01');
  assert.equal(fields(code['62'])['05'], result.referenceId);
  assert.equal(decoded.buttonsMessage.contentText, payment.body);
  assert.equal(decoded.buttonsMessage.headerType, proto.Message.ButtonsMessage.HeaderType.EMPTY);
  assert.doesNotMatch(JSON.stringify(decoded), /order_details|review_and_pay|payment_info|total_amount|retailer_id|quantity/);
  const biz = sends[0][2].additionalNodes.find(node => node.tag === 'biz');
  assert.equal(sends[0][2].additionalNodes.some(node => node.tag === 'bot'), false, 'Modelo Pix não recebe a marcação de IA');
  assert.equal(decoded.messageContextInfo?.botMetadata, undefined);
  assert.equal(decoded.buttonsMessage.contextInfo?.forwardedAiBotMessageInfo, undefined);
  assert.equal(biz.attrs.native_flow_name, undefined);
  // Marcada como serviço hospedado: sem isso o celular de quem recebe não mostra.
  assert.equal(biz.attrs.host_storage, '2');
  assert.equal(biz.content[1].attrs.source_type, 'third_party');
  assert.equal(biz.content[0].attrs.type, 'native_flow');
  assert.equal(biz.content[0].content[0].attrs.name, 'mixed');
});

test('preserva o valor, a formatação e as quebras de linha do modelo sem acrescentar cabeçalho', async () => {
  const { manager, sends } = fixture();
  const body = 'Olá, *Maria*!\n\n💰 Valor: R$ 30,00\n\nEnvie o comprovante para confirmar.';
  await manager.sendPixPayment('test', '11999999999', { ...payment, amount: '30.00', body });
  const params = JSON.parse(sends[0][1].buttonsMessage.buttons[0].nativeFlowInfo.paramsJson);
  assert.equal(sends[0][1].buttonsMessage.contentText, body);
  assert.equal(fields(params.copy_code)['54'], '30.00');
  assert.equal(fields(fields(params.copy_code)['26'])['01'], payment.pix.key);
  assert.equal(params.order, undefined);
  assert.equal(params.total_amount, undefined);
});

test('não repete o envio nem informa sucesso em falha, timeout ou recusa do servidor', async () => {
  for (const node of [undefined, { tag: 'receipt', attrs: {} }, { tag: 'ack', attrs: { class: 'message', error: '479' } }]) {
    const { manager, session, sends } = fixture();
    session.socket.waitForMessage = async () => node;
    await assert.rejects(manager.sendPixPayment('test', '11999999999', payment), /confirmou|recusou/);
    assert.equal(sends.length, 1);
  }
  const { manager, session, sends } = fixture();
  session.socket.waitForMessage = async () => { throw new Error('socket fechado'); };
  await assert.rejects(manager.sendPixPayment('test', '11999999999', payment), /confirmou/);
  assert.equal(sends.length, 1);
});

test('rota exige autenticação e retorna erro 400 para dados inválidos', async t => {
  const { manager, sends } = fixture();
  const server = createServer(createApp({ manager, apiToken: 'test-token' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/api/messages/send/pix`;
  const request = (body, auth = true) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer test-token' } : {}) },
    body: JSON.stringify(body),
  });
  const payload = { session: 'test', number: '11999999999', ...payment };
  assert.equal((await request(payload, false)).status, 404);
  assert.equal((await request({ ...payload, amount: '-30' })).status, 400);
  assert.equal((await request({})).status, 400);
  assert.equal(sends.length, 0);
  const response = await request(payload);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accepted, true);
  assert.equal(sends.length, 1);
});

// Reserva em texto: quando o botão do Pix não é entregue, o texto e o código
// vão de novo como mensagens comuns.
function fallbackFixture(delay = 20, sessionsDir = mkdtempSync(join(tmpdir(), 'sendwpp-pix-'))) {
  const manager = new BaileysSessionManager({ pixFallbackDelayMs: delay, sendGapMs: [0, 0], sessionsDir });
  const session = manager.getOrCreateState('test');
  const relays = [], texts = [];
  session.status = 'conectado';
  session.socket = {
    user: { id: '5511999999999:7@s.whatsapp.net' },
    waitForMessage: async () => ({ tag: 'ack', attrs: { class: 'message' } }),
    relayMessage: async (...args) => { relays.push(args); },
    sendMessage: async (jid, payload, { messageId }) => {
      texts.push([jid, payload.text]);
      return { key: { id: messageId }, message: { conversation: payload.text } };
    },
  };
  manager.resolveJid = async () => '5511888888888@s.whatsapp.net';
  return { manager, relays, texts, sessionsDir };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const codeOf = relays =>
  JSON.parse(relays[0][1].buttonsMessage.buttons[0].nativeFlowInfo.paramsJson).copy_code;

test('sem entrega do botão, reenvia o texto e depois o código Pix sozinho', async () => {
  const { manager, relays, texts } = fallbackFixture();
  const result = await manager.sendPixPayment('test', '11999999999', payment);
  assert.equal(result.fallbackScheduled, true);
  // Só o aviso do servidor (um tique) não cancela a reserva.
  manager.cancelPixFallbacks([{ key: { id: result.messageId, fromMe: true }, update: { status: 2 } }]);
  await wait(1_400);
  assert.deepEqual(texts, [
    ['5511888888888@s.whatsapp.net', payment.body],
    ['5511888888888@s.whatsapp.net', codeOf(relays)],
  ]);
  assert.equal(manager.pixFallbacks.size, 0);
});

test('botão entregue (✓✓) cancela a reserva e nada é reenviado', async () => {
  const { manager, texts } = fallbackFixture(50);
  const result = await manager.sendPixPayment('test', '11999999999', payment);
  manager.cancelPixFallbacks([{ key: { id: result.messageId, fromMe: true }, update: { status: 3 } }]);
  await wait(150);
  assert.equal(texts.length, 0);
  assert.equal(manager.pixFallbacks.size, 0);
});

test('reserva desligada com prazo 0 e cancelada no encerramento', async () => {
  const off = fallbackFixture(0);
  assert.equal((await off.manager.sendPixPayment('test', '11999999999', payment)).fallbackScheduled, false);
  const { manager, texts } = fallbackFixture(50);
  await manager.sendPixPayment('test', '11999999999', payment);
  manager.stop = async () => {};
  await manager.shutdown({ settleMs: 0 });
  await wait(150);
  assert.equal(texts.length, 0);
});

test('cliente que precisou da reserva recebe as próximas cobranças direto em texto', async () => {
  const { manager, relays, texts, sessionsDir } = fallbackFixture();
  await manager.sendPixPayment('test', '11999999999', payment);
  await wait(1_400);
  assert.equal(relays.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(sessionsDir, 'test', 'pix-texto.json'), 'utf8')),
    ['5511888888888@s.whatsapp.net']);
  texts.length = 0;
  const result = await manager.sendPixPayment('test', '11999999999', payment);
  assert.equal(result.textOnly, true);
  assert.equal(result.fallbackScheduled, false);
  assert.equal(relays.length, 1, 'sem novo botão');
  assert.equal(texts.length, 2);
  assert.equal(texts[0][1], payment.body);
  assert.match(texts[1][1], /^000201/);
  // A anotação sobrevive a um reinício da API.
  const restarted = fallbackFixture(20, sessionsDir);
  assert.equal((await restarted.manager.sendPixPayment('test', '11999999999', payment)).textOnly, true);
  assert.equal(restarted.relays.length, 0);
});

test('botão entregue depois da reserva devolve o cliente ao envio com botão', async () => {
  const { manager, relays, sessionsDir } = fallbackFixture();
  const first = await manager.sendPixPayment('test', '11999999999', payment);
  await wait(1_400);
  manager.cancelPixFallbacks([{ key: { id: first.messageId, fromMe: true }, update: { status: 3 } }]);
  assert.deepEqual(JSON.parse(readFileSync(join(sessionsDir, 'test', 'pix-texto.json'), 'utf8')), []);
  const next = await manager.sendPixPayment('test', '11999999999', payment);
  assert.equal(next.textOnly, undefined);
  assert.equal(relays.length, 2);
});

test('rotas listam e removem clientes do Pix em texto, com token', async t => {
  const { manager } = fallbackFixture();
  manager.setPixTextOnly('test', '5511888888888@s.whatsapp.net', true);
  const server = createServer(createApp({ manager, apiToken: 'test-token' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${base}/session/pix-text/test`)).status, 404, 'sem token');
  assert.deepEqual((await (await fetch(`${base}/session/pix-text/test`, { headers })).json()).numbers,
    ['5511888888888@s.whatsapp.net']);
  const invalid = await fetch(`${base}/session/pix-text/test/remove`, { method: 'POST', headers, body: JSON.stringify({ jid: '../x' }) });
  assert.equal(invalid.status, 400);
  const removed = await fetch(`${base}/session/pix-text/test/remove`, {
    method: 'POST', headers, body: JSON.stringify({ jid: '5511888888888@s.whatsapp.net' }),
  });
  assert.deepEqual((await removed.json()).numbers, []);
  assert.equal(manager.isPixTextOnly('test', '5511888888888@s.whatsapp.net'), false);
});

test('inclusão manual aceita telefone e reconhece o número com ou sem o nono dígito', async () => {
  const { manager, relays, texts } = fallbackFixture();
  // O WhatsApp devolve o JID sem o 9; o admin digitou com o 9.
  manager.resolveJid = async () => '553199998888@s.whatsapp.net';
  assert.deepEqual(manager.addPixTextOnly('test', '(31) 99999-8888'), ['5531999998888@s.whatsapp.net']);
  assert.throws(() => manager.addPixTextOnly('test', 'abc'), { statusCode: 400 });
  const result = await manager.sendPixPayment('test', '31999998888', payment);
  assert.equal(result.textOnly, true);
  assert.equal(relays.length, 0);
  assert.equal(texts.length, 2);
  // Apagar pela outra forma também tira da lista.
  assert.deepEqual(manager.removePixTextOnly('test', '553199998888@s.whatsapp.net'), []);
});

test('rota de inclusão manual exige número válido', async t => {
  const { manager } = fallbackFixture();
  const server = createServer(createApp({ manager, apiToken: 'test-token' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const post = body => fetch(`${base}/session/pix-text/test/add`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ number: 'abc' })).status, 400);
  const ok = await post({ number: '11 98888-7777' });
  assert.deepEqual((await ok.json()).numbers, ['5511988887777@s.whatsapp.net']);
});
