import test from 'node:test';
import assert from 'node:assert/strict';
import { brazilJidCandidates } from '../src/utils.js';
import { lookupJid } from '../src/baileys-manager.js';

const fakeSocket = (id, reply) => ({ user: { id }, calls: [], async onWhatsApp(...jids) { this.calls.push(jids); return reply(jids); } });

test('lists Brazilian mobile numbers with and without the ninth digit', () => {
  assert.deepEqual(brazilJidCandidates('5531999998888@s.whatsapp.net'),
    ['5531999998888@s.whatsapp.net', '553199998888@s.whatsapp.net']);
  assert.deepEqual(brazilJidCandidates('553199998888@s.whatsapp.net'),
    ['553199998888@s.whatsapp.net', '5531999998888@s.whatsapp.net']);
  assert.deepEqual(brazilJidCandidates('553133334444@s.whatsapp.net'), ['553133334444@s.whatsapp.net']);
  assert.deepEqual(brazilJidCandidates('14155552671@s.whatsapp.net'), ['14155552671@s.whatsapp.net']);
});

test('uses the registered form when the account lacks the ninth digit', async () => {
  const socket = fakeSocket('a1', () => [{ jid: '553199998888@s.whatsapp.net', exists: true }]);
  assert.deepEqual(await lookupJid(socket, '5531999998888@s.whatsapp.net'),
    { jid: '553199998888@s.whatsapp.net', exists: true });
  assert.equal(socket.calls[0].length, 2);
});

test('an empty Baileys 7 answer means the number has no WhatsApp', async () => {
  const socket = fakeSocket('a2', () => []);
  assert.equal((await lookupJid(socket, '5531988887777@s.whatsapp.net')).exists, false);
});

test('a failed lookup stays uncertain and keeps the typed number', async () => {
  const socket = fakeSocket('a3', () => { throw new Error('timeout'); });
  assert.deepEqual(await lookupJid(socket, '5531977776666@s.whatsapp.net'),
    { jid: '5531977776666@s.whatsapp.net', exists: null });
  const missing = fakeSocket('a4', () => undefined);
  assert.equal((await lookupJid(missing, '5531977776666@s.whatsapp.net')).exists, null);
});

test('prefers the typed number when both forms are separate accounts', async () => {
  const socket = fakeSocket('a5', (jids) => jids.map((jid) => ({ jid, exists: true })).reverse());
  assert.equal((await lookupJid(socket, '5531966665555@s.whatsapp.net')).jid, '5531966665555@s.whatsapp.net');
});
