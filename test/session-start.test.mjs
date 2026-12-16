import test from 'node:test';
import assert from 'node:assert/strict';
import { BaileysSessionManager, lookupJids, jidCacheSize } from '../src/baileys-manager.js';

for (const status of ['qr', 'pairing']) {
  test(`start com ${status} na tela não abre outra conexão`, async () => {
    const manager = new BaileysSessionManager();
    const session = manager.getOrCreateState(`tela-${status}`);
    session.socket = {};
    session.status = status;
    let created = 0;
    manager.createSocket = async () => { created++; };
    const state = await manager.start(session.name);
    assert.equal(created, 0);
    assert.equal(state.status, status);
  });
}

test('cache de números não cresce sem limite', async () => {
  const socket = {
    user: { id: 'cache-limite' },
    onWhatsApp: async (...jids) => jids.map(jid => ({ jid, exists: true })),
  };
  const jids = Array.from({ length: 5200 }, (_, i) => `55319${String(i).padStart(8, '0')}@s.whatsapp.net`);
  await lookupJids(socket, jids);
  assert.ok(jidCacheSize() <= 5000);
  const [last] = await lookupJids(socket, [jids.at(-1)]);
  assert.equal(last.exists, true);
});
