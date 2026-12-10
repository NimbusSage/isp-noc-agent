'use strict';
// The per-member connection store: encrypted at rest, one entry per handle, no value in a status.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMemberSecrets } = require('./member_secrets.js');
const { readStore } = await import('../scripts/cred_store.mjs');

const PASSPHRASE = 'test-member-passphrase';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-secrets-'));
  return { dir, file: path.join(dir, 'member-secrets.enc') };
}

test('a connected Sonar token is stored encrypted, returned only to that pane, and never in status', async () => {
  const t = tempStore();
  const store = createMemberSecrets({ file: t.file, passphrase: PASSPHRASE });

  let status = await store.status('alice');
  assert.equal(status.ready, true);
  assert.equal(status.sonar.connected, false);

  const out = await store.setSonar('Alice', {
    token: 'sonar-secret-token-value', id: 42, name: 'Alice Tech', email: 'alice@example.com', verified: true,
  });
  assert.equal(out.sonar.connected, true);
  assert.equal(out.sonar.email, 'alice@example.com');
  assert.equal(JSON.stringify(out).includes('sonar-secret-token-value'), false, 'status never carries the token');

  const raw = fs.readFileSync(t.file);
  assert.equal(raw.includes(Buffer.from('sonar-secret-token-value')), false, 'the file is encrypted at rest');
  assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
  const decrypted = readStore(t.file, PASSPHRASE).data;
  assert.equal(decrypted.members.alice.sonar.token, 'sonar-secret-token-value');

  const env = await store.envFor('ALICE');
  assert.deepEqual(env, { SONAR_TOKEN: 'sonar-secret-token-value' });
  assert.deepEqual(await store.envFor('bob'), {}, 'another handle gets nothing');
  assert.deepEqual(await store.handlesWith('sonar'), ['alice']);

  const cleared = await store.clear('alice');
  assert.equal(cleared.sonar.connected, false);
  assert.deepEqual(await store.envFor('alice'), {});
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('two handles connected at once are both kept', async () => {
  const t = tempStore();
  const store = createMemberSecrets({ file: t.file, passphrase: PASSPHRASE });
  await Promise.all([
    store.setSonar('alice', { token: 'alice-token', email: 'alice@example.com', verified: true }),
    store.setSonar('bob', { token: 'bob-token', email: 'bob@example.com', verified: true }),
  ]);
  assert.deepEqual((await store.handlesWith('sonar')).sort(), ['alice', 'bob']);
  assert.equal((await store.status('alice')).sonar.email, 'alice@example.com');
  assert.equal((await store.status('bob')).sonar.email, 'bob@example.com');
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('MyMate and Google connections are stored per handle and reach only that pane', async () => {
  const t = tempStore();
  const store = createMemberSecrets({ file: t.file, passphrase: PASSPHRASE });
  await store.setMyMate('alice', { user: 'alice@example.com', pass: 'mymate-secret' });
  await store.setGoogle('alice', { refresh_token: 'google-refresh-secret', email: 'alice@example.com', scopes: 'calendar' });

  const status = await store.status('alice');
  assert.equal(status.mymate.connected, true);
  assert.equal(status.mymate.user, 'alice@example.com');
  assert.equal(status.google.connected, true);
  assert.equal(status.google.email, 'alice@example.com');
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes('mymate-secret'), false);
  assert.equal(serialized.includes('google-refresh-secret'), false);

  const env = await store.envFor('alice');
  assert.equal(env.MYMATE_USER, 'alice@example.com');
  assert.equal(env.MYMATE_PASS, 'mymate-secret');
  assert.equal(env.SONAR_TOKEN, undefined);
  const google = await store.googleFor('alice');
  assert.equal(google.refresh_token, 'google-refresh-secret');
  assert.equal(await store.googleFor('bob'), null, 'another person gets no Google file');
  assert.deepEqual((await store.handlesWith('mymate')), ['alice']);
  assert.deepEqual((await store.handlesWith('google')), ['alice']);

  const cleared = await store.clear('alice', 'google');
  assert.equal(cleared.google.connected, false);
  assert.equal(await store.googleFor('alice'), null);
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('without a passphrase the store reports why instead of failing a request', async () => {
  const t = tempStore();
  const store = createMemberSecrets({ file: t.file, passphrase: '' });
  assert.equal(store.ready(), false);
  const status = await store.status('alice');
  assert.equal(status.ready, false);
  assert.equal(status.reason, 'no_passphrase');
  assert.deepEqual(await store.envFor('alice'), {});
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('a wrong passphrase is reported as unreadable, never as a value', async () => {
  const t = tempStore();
  const writer = createMemberSecrets({ file: t.file, passphrase: PASSPHRASE });
  await writer.setSonar('alice', { token: 'secret-token', email: 'alice@example.com', verified: true });
  const reader = createMemberSecrets({ file: t.file, passphrase: 'the-wrong-passphrase' });
  const status = await reader.status('alice');
  assert.equal(status.ready, false);
  assert.equal(status.reason, 'store_unreadable');
  assert.deepEqual(await reader.envFor('alice'), {});
  fs.rmSync(t.dir, { recursive: true, force: true });
});
