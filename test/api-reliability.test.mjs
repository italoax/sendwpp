import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BaileysSessionManager } from '../src/baileys-manager.js';
import { createApp } from '../src/app.js';
import { HttpError } from '../src/http-error.js';

function managerWith(t, options = {}) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendwpp-'));
  t.after(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
  return new BaileysSessionManager({ sessionsDir, sendGapMs: [0, 0], ...options });
}

function connect(manager, socket, name = 'default') {
  const session = manager.getOrCreateState(name);
  session.socket = { user: { id: '5511900000000:1@s.whatsapp.net' }, ...socket };
  session.status = 'conectado';
  return session;
}

async function serve(t, manager) {
  const app = createApp({ manager, apiToken: 'token' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    body: JSON.stringify(body),
  });
  return { app, post, base };
}

test('the send queue runs one send at a time per session, spaced by the gap', async t => {
  const manager = managerWith(t, { sendGapMs: [40, 40] });
  let running = 0, overlap = false;
  const starts = [];
  const task = async () => {
    running++; overlap ||= running > 1; starts.push(Date.now());
    await new Promise(resolve => setTimeout(resolve, 10));
    running--;
    return 'sent';
  };
  const results = await Promise.all([1, 2, 3].map(() => manager.enqueueSend('a', task)));
  assert.deepEqual(results, ['sent', 'sent', 'sent']);
  assert.equal(overlap, false);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 45, `gap ${i}`);
  // Outra sessão tem a própria fila e não espera a primeira.
  const other = Date.now();
  await manager.enqueueSend('b', async () => {});
  assert.ok(Date.now() - other < 30);
});

test('a full or slow queue refuses with 429 before sending anything', async t => {
  const manager = managerWith(t, { sendQueueMaxSize: 1 });
  let release;
  const first = manager.enqueueSend('s', () => new Promise(resolve => { release = resolve; }));
  let sent = false;
  await assert.rejects(manager.enqueueSend('s', async () => { sent = true; }), error => error.statusCode === 429);
  release('done');
  assert.equal(await first, 'done');

  const slow = managerWith(t, { sendQueueMaxWaitMs: 20 });
  const blocker = slow.enqueueSend('s', () => new Promise(resolve => setTimeout(resolve, 60)));
  await assert.rejects(slow.enqueueSend('s', async () => { sent = true; }), error => error.statusCode === 429);
  await blocker;
  assert.equal(sent, false);
  // Um envio recusado ou com erro não trava a fila.
  assert.equal(await slow.enqueueSend('s', async () => 'next'), 'next');
});

test('errors before sending carry 400/422/503 and the API returns them', async t => {
  const manager = managerWith(t);
  const { post } = await serve(t, manager);

  // Sessão sem conexão e sem credenciais: 503, mensagem que o gestor reconhece.
  let response = await post('/api/messages/send', { session: 'off', number: '11999998888', body: 'oi' });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /^WhatsApp não conectado\./);

  let sends = 0;
  connect(manager, { onWhatsApp: async () => [], sendMessage: async () => { sends++; } });
  response = await post('/api/messages/send', { number: '11988887777', body: 'oi' });
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /Número sem WhatsApp/);

  response = await post('/api/messages/send', { number: '123', body: 'oi' });
  assert.equal(response.status, 400);
  assert.equal(sends, 0);

  response = await post('/api/status/send', { type: 'gif' });
  assert.equal(response.status, 400);
  response = await post('/api/messages/send', { number: '11999998888' });
  assert.equal(response.status, 400);
});

test('unexpected failures stay 500 so the gestor never resends them blindly', async t => {
  const manager = { sendText: async () => { throw new Error('socket exploded'); } };
  const { post } = await serve(t, manager);
  const response = await post('/api/messages/send', { number: '11999998888', body: 'oi' });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { ok: false, error: 'socket exploded' });
  const typed = { sendText: async () => { throw new HttpError(429, 'Fila de envio cheia.'); } };
  const second = await serve(t, typed);
  assert.equal((await second.post('/api/messages/send', { number: '11999998888', body: 'oi' })).status, 429);
});

test('number checks are capped and use one lookup per batch', async t => {
  const manager = managerWith(t);
  const calls = [];
  connect(manager, {
    async onWhatsApp(...jids) {
      calls.push(jids);
      return jids.filter(jid => jid.startsWith('5511977')).map(jid => ({ jid, exists: true }));
    },
  });
  const numbers = Array.from({ length: 60 }, (_, i) => `119770${String(i).padStart(5, '0')}`);
  const results = await manager.checkNumbers('default', [...numbers, '11966660000', 'abc']);
  assert.equal(calls.length, 2); // 61 números válidos: lotes de 50 + 11
  assert.equal(results.length, 62);
  assert.equal(results[0].exists, true);
  assert.equal(results[60].exists, false);
  assert.deepEqual(results[61], { number: 'abc', exists: false, jid: '' });

  // Repetir usa o cache: nenhuma consulta nova.
  await manager.checkNumbers('default', numbers.slice(0, 5));
  assert.equal(calls.length, 2);

  await assert.rejects(manager.checkNumbers('default', Array(101).fill('11999998888')),
    error => error.statusCode === 400);
  const { post } = await serve(t, manager);
  assert.equal((await post('/api/numbers/check', { numbers: Array(101).fill('11999998888') })).status, 400);
});

test('requests without a JSON body get a 400, not a crash', async t => {
  const { base } = await serve(t, managerWith(t));
  const response = await fetch(`${base}/api/messages/send/media`, {
    method: 'POST', headers: { Authorization: 'Bearer token' },
  });
  assert.equal(response.status, 400);
});

test('shutdown closes sessions without logout, waits for credential writes and stops reconnecting', async t => {
  const manager = managerWith(t);
  let loggedOut = false, ended = false, written = false;
  const session = connect(manager, {
    logout: async () => { loggedOut = true; },
    end: () => { ended = true; },
  });
  session.credsWrites.add(new Promise(resolve => setTimeout(() => { written = true; resolve(); }, 30)));
  await manager.shutdown({ settleMs: 0 });
  assert.equal(ended, true);
  assert.equal(loggedOut, false);
  assert.equal(written, true);
  manager.scheduleReconnect(session);
  assert.equal(session.reconnectTimer, null);
  await assert.rejects(manager.start('default'), error => error.statusCode === 503);
  await assert.rejects(manager.requireConnectedSocket('default'), error => error.statusCode === 503);
});

test('while draining, the API refuses new work with 503', async t => {
  const { app, post } = await serve(t, { sendText: async () => ({ ok: true }) });
  app.locals.draining = true;
  const response = await post('/api/messages/send', { number: '11999998888', body: 'oi' });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
});
