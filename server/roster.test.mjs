'use strict';
// The per-member pane scope: defaults by role, the stored override, and the two global modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { paneScopeFor, clampScope, rosterPath } = require('./roster.js');

function rosterFile(members) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roster-test-'));
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ version: 1, members }));
  return { dir, env: { NOC_SITE_PACK_DIR: dir } };
}

test('the role default is what a member without a stored scope gets', () => {
  const { dir, env } = rosterFile({
    ada: { name: 'Ada', role: 'lead' },
    tom: { name: 'Tom', role: 'tech' },
    vic: { name: 'Vic', role: 'viewer' },
  });
  assert.equal(paneScopeFor('ada', 'lead', { env }), 'admin');
  assert.equal(paneScopeFor('tom', 'tech', { env }), 'read');
  assert.equal(paneScopeFor('vic', 'viewer', { env }), 'read');
  assert.equal(paneScopeFor('stranger', 'tech', { env }), 'read', 'an unknown member gets the role default');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a stored scope is used, and one above the role is clamped', () => {
  const { dir, env } = rosterFile({
    ada: { name: 'Ada', role: 'lead', pane: { scope: 'read' } },
    tom: { name: 'Tom', role: 'tech', pane: { scope: 'write' } },
    sam: { name: 'Sam', role: 'tech', pane: { scope: 'admin' } },
  });
  assert.equal(paneScopeFor('ada', 'lead', { env }), 'read', 'a lead can lower their own pane');
  assert.equal(paneScopeFor('tom', 'tech', { env }), 'write', 'a lead can grant a tech device writes');
  assert.equal(paneScopeFor('sam', 'tech', { env }), 'write', 'admin needs the lead role');
  assert.equal(clampScope('viewer', 'write'), 'read');
  assert.equal(clampScope('tech', 'admin'), 'write');
  assert.equal(clampScope('lead', 'admin'), 'admin');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PANE_ORG_WRITE overrides in either direction, and unset follows the roster', () => {
  const { dir, env } = rosterFile({ ada: { name: 'Ada', role: 'lead', pane: { scope: 'read' } } });
  assert.equal(paneScopeFor('ada', 'lead', { env, writeMode: 'off' }), 'read');
  assert.equal(paneScopeFor('ada', 'lead', { env, writeMode: 'on' }), 'write');
  assert.equal(paneScopeFor('ada', 'lead', { env, writeMode: 'auto' }), 'read');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unreadable or absent roster grants no stored scope', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roster-test-'));
  assert.equal(paneScopeFor('ada', 'tech', { env: { NOC_SITE_PACK_DIR: dir } }), 'read');
  fs.writeFileSync(path.join(dir, 'team.json'), '{ not json');
  assert.equal(paneScopeFor('ada', 'lead', { env: { NOC_SITE_PACK_DIR: dir } }), 'admin',
    'a broken roster falls back to the role default, never to stored access');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('NOC_TEAM_FILE names the roster, and the path is the pack beside team.py', () => {
  const file = path.join(os.tmpdir(), 'elsewhere', 'team.json');
  assert.equal(rosterPath({ env: { NOC_TEAM_FILE: file } }), file);
  assert.equal(rosterPath({ env: {}, repoRoot: '/srv/hub' }), '/srv/hub/site-pack/team.json');
});
