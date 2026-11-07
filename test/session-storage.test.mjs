import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recoverSessions } from '../src/session-storage.js';

test('recovers registered credentials, keys and contacts without overwriting or removing originals', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sendwpp-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = path.join(root, 'old');
  const newer = path.join(root, 'newer');
  const persistent = path.join(root, 'persistent');
  for (const [directory, marker] of [[old, 'old-key'], [newer, 'new-key']]) {
    fs.mkdirSync(path.join(directory, 'owner'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'owner', 'creds.json'), JSON.stringify({ registered: true, marker }));
    fs.writeFileSync(path.join(directory, 'owner', 'session-key.json'), marker);
    fs.writeFileSync(path.join(directory, 'owner', 'status-contacts.json'), '["contact"]');
  }
  fs.mkdirSync(path.join(newer, 'unpaired'));
  fs.writeFileSync(path.join(newer, 'unpaired', 'creds.json'), '{"registered":false}');
  fs.mkdirSync(path.join(old, 'qr-paired'));
  fs.writeFileSync(path.join(old, 'qr-paired', 'creds.json'), JSON.stringify({ registered: false, me: { id: 'owner@s.whatsapp.net' } }));
  assert.equal(recoverSessions(persistent, [newer, old]), 2);
  assert.equal(fs.existsSync(path.join(persistent, 'qr-paired', 'creds.json')), true);
  assert.equal(fs.readFileSync(path.join(persistent, 'owner', 'session-key.json'), 'utf8'), 'new-key');
  assert.equal(fs.readFileSync(path.join(persistent, 'owner', 'status-contacts.json'), 'utf8'), '["contact"]');
  assert.equal(fs.existsSync(path.join(persistent, 'unpaired')), false);
  assert.equal(fs.existsSync(path.join(old, 'owner', 'creds.json')), true);
  assert.equal(recoverSessions(persistent, [old, newer, persistent, path.join(root, 'missing')]), 0);
  assert.equal(fs.readFileSync(path.join(persistent, 'owner', 'session-key.json'), 'utf8'), 'new-key');
});
