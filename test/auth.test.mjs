import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { requireToken } from '../src/auth.js';
import { createApp } from '../src/app.js';

test('production refuses missing or blank tokens at startup', () => {
  for (const token of [undefined, null, '', '   ', '\n\t']) {
    assert.throws(() => requireToken(token, { environment: 'production' }), /Configure API_TOKEN/);
  }
  assert.equal(typeof requireToken('secret', { environment: 'production' }), 'function');
});

test('missing token is refused in any environment unless explicitly allowed', () => {
  for (const environment of [undefined, '', 'development', 'test', 'staging']) {
    assert.throws(() => requireToken('', { environment, allowNoToken: false }), /Configure API_TOKEN/);
  }
  // Mesmo com a liberação, produção continua exigindo o token.
  assert.throws(() => requireToken('', { environment: 'production', allowNoToken: true }), /Configure API_TOKEN/);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(typeof requireToken('', { environment: 'development', allowNoToken: true }), 'function');
  } finally {
    console.warn = warn;
  }
});

test('protected routes reject invalid tokens and accept both supported headers', async t => {
  const app = createApp({ apiToken: 'secret', manager: { getState: () => ({ connected: true }) } });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  for (const headers of [{}, { token: 'wrong' }, { Authorization: 'Bearer wrong' }]) {
    assert.equal((await fetch(`${base}/session/status/default`, { headers })).status, 404);
  }
  for (const headers of [{ token: 'secret' }, { Authorization: 'Bearer secret' }]) {
    const response = await fetch(`${base}/session/status/default`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).connected, true);
  }
});

test('body is only read after the token and errors expose nothing internal', async t => {
  const app = createApp({ apiToken: 'secret', manager: {} });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const logged = t.mock.method(console, 'error', () => {});
  const url = `http://127.0.0.1:${server.address().port}/api/messages/send`;
  const post = (body, token) => fetch(url, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(token ? { token } : {}) },
  });
  const malformed = '{"segredo-do-corpo"';
  const oversized = JSON.stringify({ body: 'x'.repeat(9 * 1024 * 1024) });

  // Sem token: sempre a página genérica, seja qual for o corpo.
  for (const body of [malformed, oversized, '{}']) {
    const response = await post(body);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('x-powered-by'), null);
    assert.match(await response.text(), /Não foi possível conectar/);
  }
  // Com token: erro em JSON, sem pilha nem trecho do corpo.
  for (const [body, status] of [[malformed, 400], [oversized, 413], ['{}', 400]]) {
    const response = await post(body, 'secret');
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-powered-by'), null);
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /segredo|SyntaxError|node_modules/);
  }
  const badPath = await fetch(new URL('/session/status/%E0%A4%A', url), { headers: { token: 'secret' } });
  assert.equal(badPath.status, 400);
  assert.equal((await badPath.json()).ok, false);
  assert.equal(logged.mock.callCount(), 0);
});
