import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { downloadBuffer, isPrivateAddress } from '../src/media-download.js';

// Os servidores de teste rodam em 127.0.0.1, que a API bloqueia por padrão.
const download = (url, options = {}) => downloadBuffer(url, { allowPrivateNetwork: true, ...options });

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}/media`;
}

test('downloads media preserving bytes and content type', async t => {
  const url = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end('hello');
  });
  const media = await download(url, { maxBytes: 5 });
  assert.equal(media.buffer.toString(), 'hello');
  assert.equal(media.contentType, 'image/png');
});

test('rejects oversized declared bodies before downloading them', async t => {
  const url = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Length': '1000000' });
    res.flushHeaders();
  });
  await assert.rejects(download(url, { maxBytes: 5 }), /excede o limite/);
});

test('limits streamed bodies without content length', async t => {
  const url = await serve(t, (_req, res) => {
    res.writeHead(200);
    res.write('hello');
    res.end('world');
  });
  await assert.rejects(download(url, { maxBytes: 5 }), /excede o limite/);
});

test('limits decompressed media as well as compressed transfers', async t => {
  const compressed = gzipSync('x'.repeat(1024));
  const url = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': compressed.length });
    res.end(compressed);
  });
  await assert.rejects(download(url, { maxBytes: 128 }), /excede o limite/);
});

test('times out both unresponsive servers and stalled response bodies', async t => {
  for (const sendHeaders of [false, true]) {
    const url = await serve(t, (_req, res) => {
      if (sendHeaders) { res.writeHead(200); res.flushHeaders(); }
    });
    await assert.rejects(download(url, { timeoutMs: 100 }), /Tempo limite/);
  }
});

test('supports bounded data URLs and rejects unsupported URLs and HTTP errors', async t => {
  const media = await download('data:image/png;base64,aGVsbG8=', { maxBytes: 5 });
  assert.equal(media.buffer.toString(), 'hello');
  assert.equal(media.contentType, 'image/png');
  await assert.rejects(download('data:image/png;base64,aGVsbG8=', { maxBytes: 4 }), /excede o limite/);
  await assert.rejects(download(`data:;base64,${'A'.repeat(1000)}`, { maxBytes: 5 }), /excede o limite/);
  await assert.rejects(download('data:,hello%20world', { maxBytes: 5 }), /excede o limite/);
  await assert.rejects(download('file:///secret.txt'), /URL de mídia inválida/);
  const url = await serve(t, (_req, res) => { res.writeHead(404); res.end(); });
  await assert.rejects(download(url), /HTTP 404/);
});

test('classifies loopback, private, link-local and mapped addresses as internal', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip'])
    assert.equal(isPrivateAddress(address), true, address);
  // IPv4 interno embutido em IPv6: compatível, traduzido, NAT64 e 6to4.
  for (const address of ['::7f00:1', '::ffff:0:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'fec0::1', '::ffff:a9fe:a9fe'])
    assert.equal(isPrivateAddress(address), true, address);
  for (const address of ['8.8.8.8', '93.184.216.34', '2606:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(isPrivateAddress(address), false, address);
});

test('blocks internal addresses by default, including names that resolve to them', async t => {
  let requests = 0;
  const url = await serve(t, (_req, res) => { requests++; res.end('secret'); });
  await assert.rejects(downloadBuffer(url), error => error.statusCode === 400 && /endereço interno/.test(error.message));
  await assert.rejects(downloadBuffer('http://[::1]/x'), /endereço interno/);
  const resolve = async () => [{ address: '8.8.8.8' }, { address: '10.0.0.5' }];
  await assert.rejects(downloadBuffer('http://intranet.example/x', { resolve }), /endereço interno/);
  assert.equal(requests, 0);
});

test('checks every redirect target, not only the first URL', async t => {
  let leaked = 0;
  const internal = await serve(t, (_req, res) => { leaked++; res.end('secret'); });
  const redirect = await serve(t, (_req, res) => { res.writeHead(302, { Location: internal }); res.end(); });
  // "localhost" passa pela checagem como se fosse público; o redirecionamento
  // para 127.0.0.1 precisa ser barrado mesmo assim.
  const resolve = async () => [{ address: '93.184.216.34' }];
  const start = redirect.replace('127.0.0.1', 'localhost');
  await assert.rejects(downloadBuffer(start, { resolve }), /endereço interno/);
  assert.equal(leaked, 0);
});

test('follows redirects between allowed addresses and reports media errors as 4xx/5xx', async t => {
  const target = await serve(t, (_req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end('ok'); });
  const redirect = await serve(t, (_req, res) => { res.writeHead(301, { Location: target }); res.end(); });
  assert.equal((await download(redirect)).buffer.toString(), 'ok');
  const missing = await serve(t, (_req, res) => { res.writeHead(404); res.end(); });
  await assert.rejects(download(missing), error => error.statusCode === 502);
  await assert.rejects(download('data:image/png;base64,aGVsbG8=', { maxBytes: 4 }), error => error.statusCode === 413);
  await assert.rejects(download('ftp://example.com/x'), error => error.statusCode === 400);
});
