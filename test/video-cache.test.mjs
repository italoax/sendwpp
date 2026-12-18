import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareWAMessageMedia } from '@whiskeysockets/baileys';
import { BaileysSessionManager } from '../src/baileys-manager.js';
import { createVideoCache } from '../src/video-cache.js';

const url = 'https://gestor.example/envios/midia/1/video.mp4';

function setup(t, sent = []) {
  const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sendwpp-video-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const manager = new BaileysSessionManager({ sessionsDir, sendGapMs: [0, 0] });
  const socket = { waUploadToServer: async () => ({ mediaUrl: 'https://mmg.example/v', directPath: '/v' }) };
  manager.requireConnectedSocket = async () => socket;
  manager.enqueueMedia = async (_session, number, payload) => { sent.push({ number, payload }); return { ok: true }; };
  return { manager, sent };
}

test('o mesmo vídeo é baixado e subido uma vez só', async t => {
  const { manager } = setup(t);
  let downloads = 0;
  const options = {
    download: async (_url, limits) => {
      downloads++;
      assert.equal(limits.maxBytes, 64 * 1024 * 1024);
      return { buffer: Buffer.from('video') };
    },
    prepare: async (message, { mediaCache }) => {
      assert.equal(readFileSync(message.video.url, 'utf8'), 'video');
      await mediaCache.set(`video:${message.video.url}`, Buffer.from('ref'));
    },
  };
  const [first, second] = await Promise.all([manager.prepareVideo('a', url, options), manager.prepareVideo('a', url, options)]);
  assert.equal(first, second);
  assert.equal(await manager.prepareVideo('a', url, options), first);
  assert.equal(downloads, 1);
  assert.equal(existsSync(first), false);
  // Outra sessão é outro número: sobe o próprio arquivo.
  await manager.prepareVideo('b', url, options);
  assert.equal(downloads, 2);
});

test('o cache do Baileys reconhece o vídeo preparado e troca só a legenda', async t => {
  const { manager } = setup(t);
  const file = await manager.prepareVideo('a', url, { download: async () => ({ buffer: Buffer.from('video') }) });
  const { videoCache } = manager.getOrCreateState('a');
  const message = await prepareWAMessageMedia({ video: { url: file }, mimetype: 'video/mp4', caption: 'Olá Ana' }, {
    mediaCache: videoCache,
    upload: async () => { throw new Error('não deveria subir de novo'); },
  });
  assert.equal(message.videoMessage.caption, 'Olá Ana');
  assert.equal(message.videoMessage.directPath, '/v');
});

test('falha ao subir o vídeo não envia nada e pode ser repetida', async t => {
  const { manager, sent } = setup(t);
  const options = { download: async () => ({ buffer: Buffer.from('video') }), prepare: async () => { throw new Error('sem rede'); } };
  await assert.rejects(manager.prepareVideo('a', url, options), error => error.statusCode === 502);
  assert.equal(sent.length, 0);
  assert.equal(manager.getOrCreateState('a').videoUploads.size, 0);
});

test('a referência vence e o cache tem tamanho limitado', async () => {
  let time = 0;
  const cache = createVideoCache({ ttlMs: 10, maxEntries: 2, now: () => time });
  for (const key of ['1', '2', '3']) await cache.set(key, key);
  assert.deepEqual(['1', '2', '3'].map(key => cache.has(key)), [false, true, true]);
  time = 10;
  assert.equal(cache.has('3'), false);
});
