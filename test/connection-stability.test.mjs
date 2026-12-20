import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { BaileysSessionManager } from '../src/baileys-manager.js';

function setup(t) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendwpp-test-'));
  const sockets = [];
  const manager = new BaileysSessionManager({
    sessionsDir,
    fetchVersion: async () => [2, 1, 1],
    makeSocket: () => {
      const socket = {
        ev: new EventEmitter(), ended: false, ws: { close() {} },
        async end() { this.ended = true; },
        update(event) { this.ev.emit('connection.update', event); },
        close(statusCode) {
          this.update({ connection: 'close', lastDisconnect: { error: Object.assign(new Error('caiu'), { output: { statusCode } }) } });
        },
      };
      sockets.push(socket);
      return socket;
    },
  });
  t.after(async () => {
    await manager.shutdown({ settleMs: 0 });
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });
  return { manager, sockets, sessionsDir };
}

test('start repetido enquanto conecta usa a mesma conexão', async t => {
  const { manager, sockets } = setup(t);
  await manager.start('a');
  await Promise.all([manager.start('a'), manager.start('a')]);
  assert.equal(sockets.length, 1);
  sockets[0].update({ connection: 'open' });
  await manager.start('a');
  assert.equal(sockets.length, 1);
  assert.equal(manager.getState('a').connected, true);
});

test('reconexão em andamento não abre uma segunda conexão, e uma nova queda volta a reconectar', async t => {
  const { manager, sockets } = setup(t);
  await manager.start('a');
  const session = manager.getOrCreateState('a');
  sockets[0].close(428);
  assert.ok(session.reconnectTimer);
  await sleep(2_200);
  await session.starting;
  assert.equal(sockets.length, 2);
  // Conectando ainda: nem o start nem outro temporizador abrem mais uma.
  await manager.start('a');
  assert.equal(sockets.length, 2);
  assert.equal(session.reconnectTimer, null);
  sockets[1].close(428);
  assert.ok(session.reconnectTimer);
});

test('start depois de um erro encerra a conexão antiga antes de abrir outra', async t => {
  const { manager, sockets } = setup(t);
  await manager.start('a');
  manager.getOrCreateState('a').status = 'erro';
  await manager.start('a');
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].ended, true);
  assert.equal(sockets[1].ended, false);
});

test('sessão aberta em outro lugar só volta quando o usuário reconecta', async t => {
  const { manager, sockets, sessionsDir } = setup(t);
  await manager.start('a');
  fs.writeFileSync(path.join(sessionsDir, 'a', 'creds.json'), '{}');
  sockets[0].update({ connection: 'open' });
  sockets[0].close(440);
  await assert.rejects(manager.sendText('a', '11999998888', 'oi'),
    error => error.statusCode === 503 && /outro lugar/.test(error.message));
  assert.equal(sockets.length, 1);
  await manager.start('a');
  assert.equal(sockets.length, 2);
  sockets[1].update({ connection: 'open' });
  assert.ok(await manager.requireConnectedSocket('a'));
});

test('falha ao gravar credenciais não derruba o processo nem as outras sessões', async t => {
  const { manager, sockets, sessionsDir } = setup(t);
  const logged = t.mock.method(console, 'error', () => {});
  await manager.start('a');
  await manager.start('b');
  sockets[1].update({ connection: 'open' });
  fs.rmSync(path.join(sessionsDir, 'a'), { recursive: true });
  sockets[0].ev.emit('creds.update', {});
  await Promise.all(manager.getOrCreateState('a').credsWrites);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(logged.mock.calls[0].arguments.join(' '), /sessão a: ENOENT/);
  assert.equal(manager.getState('b').connected, true);
});

test('logout espera a gravação em andamento e apaga as credenciais', async t => {
  const { manager, sockets, sessionsDir } = setup(t);
  const logged = t.mock.method(console, 'error', () => {});
  await manager.start('a');
  sockets[0].update({ connection: 'open' });
  sockets[0].logout = async () => { sockets[0].ev.emit('creds.update', {}); };
  await manager.logout('a');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'a')), false);
  assert.equal(logged.mock.callCount(), 0);
});

test('porta ocupada encerra o serviço em vez de disputar as sessões', async t => {
  const blocker = createServer().listen(0);
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendwpp-test-'));
  t.after(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: String(blocker.address().port), API_TOKEN: 'teste', SESSIONS_DIR: sessionsDir,
      DELIVERY_WEBHOOK_URL: '', INCOMING_WEBHOOK_URL: 'off' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(output, /EADDRINUSE/);
  assert.doesNotMatch(output, /rodando/);
});
