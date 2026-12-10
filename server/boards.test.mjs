'use strict';
// The collaboration board: cards, revisions, the plan text and the file it lives in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createBoards, MAX_CARDS } = require('./boards.js');

function makeBoards() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boards-test-'));
  const file = path.join(dir, 'boards.json');
  const events = [];
  const boards = createBoards({ file, log: () => {}, onEvent: (id, event) => events.push({ id, event }) });
  return { boards, file, dir, events };
}

test('a board needs a title and comes back with its three columns', () => {
  const { boards, dir } = makeBoards();
  assert.equal(boards.create('tom', 'tech', {}).error, 'title_required');
  assert.equal(boards.create('tom', 'tech', { title: '   ' }).error, 'title_required');
  const made = boards.create('tom', 'tech', { title: '  Tower 12 slow at night  ', site: 'TWR-012' });
  assert.equal(made.ok, true);
  assert.equal(made.board.title, 'Tower 12 slow at night');
  assert.equal(made.board.site, 'TWR-012');
  assert.deepEqual(made.board.columns.map((c) => c.id), ['learned', 'hypothesis', 'next']);
  assert.deepEqual(made.board.cards, []);
  assert.equal(boards.list('tech').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a card lands in the default column and keeps its author', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  const added = boards.putCard('dana', 'tech', board.id, { text: '  btest to the fiber router is clean  ' });
  assert.equal(added.ok, true);
  assert.equal(added.card.column, 'learned');
  assert.equal(added.card.text, 'btest to the fiber router is clean');
  assert.equal(added.card.author, 'dana');
  assert.equal(added.card.rev, 1);
  assert.equal(boards.get(board.id, 'tech', 'tom').cards.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unknown column is refused and empty text is not a card', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  assert.equal(boards.putCard('tom', 'tech', board.id, { text: 'x', column: 'nonsense' }).error, 'unknown_column');
  assert.equal(boards.putCard('tom', 'tech', board.id, { text: '   ' }).error, 'text_required');
  assert.equal(boards.putCard('tom', 'tech', 'nope', { text: 'x' }).error, 'unknown_board');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the second writer with an older revision loses and gets the card back', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  const first = boards.putCard('tom', 'tech', board.id, { text: 'first' });
  const mine = boards.putCard('tom', 'tech', board.id, { card_id: first.card.id, text: 'mine', rev: 2 });
  assert.equal(mine.ok, true);
  assert.equal(mine.card.text, 'mine');

  const stale = boards.putCard('dana', 'tech', board.id, { card_id: first.card.id, text: 'stale', rev: 2 });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error, 'stale');
  assert.equal(stale.card.text, 'mine', 'the winner is returned, not overwritten');
  assert.equal(boards.get(board.id, 'tech', 'tom').cards[0].text, 'mine');

  const missingRev = boards.putCard('dana', 'tech', board.id, { card_id: first.card.id, text: 'no rev' });
  assert.equal(missingRev.error, 'rev_required');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a move to another column does not erase the text', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  const card = boards.putCard('tom', 'tech', board.id, { text: 'rain fade on the 60 GHz hop' }).card;
  const moved = boards.putCard('dana', 'tech', board.id, { card_id: card.id, column: 'hypothesis', rev: 2 });
  assert.equal(moved.ok, true);
  assert.equal(moved.card.column, 'hypothesis');
  assert.equal(moved.card.text, 'rain fade on the 60 GHz hop');
  assert.equal(moved.card.updated_by, 'dana');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a removal is a tombstone that a stale write cannot resurrect', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  const card = boards.putCard('tom', 'tech', board.id, { text: 'gone soon' }).card;
  assert.equal(boards.removeCard('tom', 'tech', board.id, card.id, 2).ok, true);
  assert.deepEqual(boards.get(board.id, 'tech', 'tom').cards, []);

  const resurrect = boards.putCard('dana', 'tech', board.id, { card_id: card.id, text: 'back', rev: 2 });
  assert.equal(resurrect.ok, false);
  assert.equal(resurrect.error, 'stale');
  assert.equal(boards.removeCard('tom', 'tech', board.id, card.id, 3).error, 'unknown_card');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the plan is markdown in column order, and says who wrote what', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'TWR-012 low throughput', site: 'TWR-012' });
  boards.putCard('dana', 'tech', board.id, { text: 'fiber btest 480/480', column: 'learned' });
  boards.putCard('dana', 'tech', board.id, { text: 'sector 2 saturated', column: 'hypothesis' });
  boards.putCard('vic', 'tech', board.id, { text: 'schedule a night retest', column: 'next' });
  const text = boards.planText('tom', 'tech', board.id);
  assert.match(text, /^# TWR-012 low throughput/);
  assert.match(text, /Site: TWR-012/);
  const learned = text.indexOf('## What we learned');
  const hypothesis = text.indexOf('## What we suspect');
  const next = text.indexOf('## Next step');
  assert.ok(learned < hypothesis && hypothesis < next, 'columns keep their order');
  assert.match(text, /- schedule a night retest {2}\(vic\)/);
  assert.match(text, /Ask the operator before any write/);
  assert.equal(boards.planText('tom', 'tech', 'nope'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a board survives a restart, a corrupt file is survivable, and the file stays private', () => {
  const { boards, file, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Keep me' });
  boards.putCard('tom', 'tech', board.id, { text: 'a card' });
  const reloaded = createBoards({ file, log: () => {} });
  assert.equal(reloaded.get(board.id, 'tech', 'tom').title, 'Keep me');
  assert.equal(reloaded.get(board.id, 'tech', 'tom').cards.length, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.writeFileSync(file, 'not json at all');
  const broken = createBoards({ file, log: () => {} });
  assert.deepEqual(broken.list('tech'), []);
  assert.equal(broken.create('tom', 'tech', { title: 'Still works' }).ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a board fills up at its card limit rather than growing without end', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Full' });
  for (let i = 0; i < MAX_CARDS; i += 1) {
    assert.equal(boards.putCard('tom', 'tech', board.id, { text: 'card ' + i }).ok, true);
  }
  const extra = boards.putCard('tom', 'tech', board.id, { text: 'one too many' });
  assert.equal(extra.ok, false);
  assert.equal(extra.status, 409);
  assert.equal(extra.error, 'board_full');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a write tells the board stream about it', () => {
  const { boards, dir, events } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Board' });
  boards.putCard('tom', 'tech', board.id, { text: 'something' });
  assert.deepEqual(events.map((entry) => entry.event.type), ['board', 'card']);
  assert.equal(events[1].id, board.id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a plan file lands in a person workspace at 0600, in a directory made for it', () => {
  const { writePlanFile } = require('./boards.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-test-'));
  const root = path.join(dir, 'panes');
  const rel = writePlanFile({ dir: root, handle: 'tom' }, 'abc123', '# Board\n\n- a card\n');
  assert.equal(rel, path.join('work', 'plan-abc123.md'));
  const full = path.join(root, 'tom', 'work', 'plan-abc123.md');
  assert.equal(fs.readFileSync(full, 'utf8'), '# Board\n\n- a card\n');
  assert.equal(fs.statSync(full).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(root, 'tom', 'work')).mode & 0o777, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a community board is for everyone signed in, viewer included', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('dana', 'tech', { title: 'NOC shoutbox' });
  assert.equal(board.scope, 'community');
  assert.equal(boards.get(board.id, 'viewer', 'vic').access.write, true);
  assert.equal(boards.list('viewer').length, 1);
  const added = boards.putCard('vic', 'viewer', board.id, { text: 'one from a viewer' });
  assert.equal(added.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a restricted board is invisible to a role outside its audience, not merely locked', () => {
  const { boards, dir } = makeBoards();
  const made = boards.create('dana', 'tech', { title: 'NOC only', scope: 'restricted', audience: ['tech'] });
  assert.equal(made.ok, true);
  assert.equal(made.board.scope, 'restricted');
  assert.deepEqual(made.board.audience, ['tech']);

  assert.equal(boards.get(made.board.id, 'viewer', 'vic'), null, 'no read, no board');
  assert.equal(boards.list('viewer').length, 0);
  assert.equal(boards.putCard('vic', 'viewer', made.board.id, { text: 'nope' }).status, 404);
  assert.equal(boards.planText('vic', 'viewer', made.board.id), null);

  assert.ok(boards.get(made.board.id, 'tech', 'tom'), 'a tech reads it');
  assert.equal(boards.putCard('tom', 'tech', made.board.id, { text: 'in' }).ok, true);
  assert.ok(boards.get(made.board.id, 'lead', 'ada'), 'a lead reads every board');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a restricted board needs an audience that exists on this hub', () => {
  const { boards, dir } = makeBoards();
  const empty = boards.create('dana', 'tech', { title: 'x', scope: 'restricted' });
  assert.equal(empty.error, 'audience_required');
  // Unknown roles are dropped rather than silently granting access to nobody knows what.
  const made = boards.create('dana', 'tech', { title: 'y', scope: 'restricted', audience: ['tech', 'billing', 'tech'] });
  assert.deepEqual(made.board.audience, ['tech']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('visibility moves a board both ways, and only its creator or a lead may move it', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('dana', 'tech', { title: 'Start public' });
  const locked = boards.setVisibility('tom', 'tech', board.id, { scope: 'restricted', audience: ['tech'] });
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 403, 'another tech cannot hide it');

  const byCreator = boards.setVisibility('dana', 'tech', board.id, { scope: 'restricted', audience: ['tech'] });
  assert.equal(byCreator.ok, true);
  assert.deepEqual(byCreator.board.audience, ['tech']);
  assert.equal(boards.get(board.id, 'viewer', 'vic'), null);

  const byLead = boards.setVisibility('ada', 'lead', board.id, { scope: 'community' });
  assert.equal(byLead.ok, true);
  assert.equal(byLead.board.scope, 'community');
  assert.equal(boards.get(board.id, 'viewer', 'vic').access.write, true);

  const bad = boards.setVisibility('ada', 'lead', board.id, { scope: 'restricted', audience: [] });
  assert.equal(bad.error, 'audience_required');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a new board opens with the three lanes as ordinary groups, and a lane can be duplicated', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Canvas' });
  assert.equal(board.groups.length, 3);
  assert.deepEqual(board.groups.map((group) => group.title), ['What we learned', 'What we suspect', 'Next step']);
  assert.deepEqual(board.cards, [], 'the lanes start empty');
  assert.ok(board.view && board.view.zoom === 1);

  const note = boards.addNode('tom', 'tech', board.id, {
    type: 'note', group: board.groups[0].id, text: 'the fiber btest is clean',
  });
  assert.equal(note.ok, true);
  assert.equal(note.node.column, 'learned');
  assert.equal(boards.get(board.id, 'tech', 'tom').cards.length, 1);

  const copy = boards.duplicateNode('tom', 'tech', board.id, board.groups[0].id, { title: 'Vendor questions', dx: 400 });
  assert.equal(copy.ok, true);
  assert.equal(copy.node.title, 'Vendor questions');
  assert.notEqual(copy.node.lane, 'learned', 'a copied lane is its own lane');
  assert.equal(copy.copied.length, 1, 'its notes came with it');
  const after = boards.get(board.id, 'tech', 'tom');
  assert.equal(after.groups.length, 4);
  assert.equal(after.cards.length, 2);
  assert.match(boards.planText('tom', 'tech', board.id), /## Vendor questions\n- the fiber btest is clean/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a node write follows the revision, and dragging a lane takes its notes along', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Move' });
  const lane = board.groups[0];
  const note = boards.addNode('tom', 'tech', board.id, { type: 'note', group: lane.id, text: 'inside the lane' }).node;
  const moved = boards.putNode('dana', 'tech', board.id, lane.id, { rev: 2, x: lane.x + 120, y: lane.y + 40 });
  assert.equal(moved.ok, true);
  const board2 = boards.get(board.id, 'tech', 'tom');
  const child = board2.nodes.find((node) => node.id === note.id);
  assert.equal(child.x, note.x + 120);
  assert.equal(child.y, note.y + 40);
  const stale = boards.putNode('tom', 'tech', board.id, lane.id, { rev: 2, title: 'late' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'stale');
  assert.equal(stale.node.title, lane.title);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an edge joins two live nodes, refuses a duplicate, and disappears with a node', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Links' });
  const a = boards.addNode('tom', 'tech', board.id, { type: 'note', text: 'suspect the sector' }).node;
  const b = boards.addNode('tom', 'tech', board.id, { type: 'note', text: 'test at night' }).node;
  const edge = boards.addEdge('tom', 'tech', board.id, { from: a.id, to: b.id, label: 'next' });
  assert.equal(edge.ok, true);
  assert.equal(boards.addEdge('tom', 'tech', board.id, { from: a.id, to: b.id }).error, 'edge_exists');
  assert.equal(boards.addEdge('tom', 'tech', board.id, { from: a.id, to: a.id }).error, 'bad_edge');
  assert.equal(boards.get(board.id, 'tech', 'tom').edges.length, 1);
  assert.equal(boards.removeNode('tom', 'tech', board.id, b.id, 2).ok, true);
  assert.deepEqual(boards.get(board.id, 'tech', 'tom').edges, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a version-1 board file opens as a canvas with the same cards in the same lanes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boards-v1-'));
  const file = path.join(dir, 'boards.json');
  const at = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    boards: {
      old123: {
        id: 'old123', title: 'Old board', site: 'TWR-1', scope: 'community', audience: [],
        created_by: 'tom', created_at: at, updated_at: at,
        cards: {
          c1: { id: 'c1', column: 'learned', text: 'a fact', author: 'tom', created_at: at, updated_at: at, updated_by: 'tom', rev: 1, deleted: false },
          c2: { id: 'c2', column: 'next', text: 'a step', author: 'dana', created_at: at, updated_at: at, updated_by: 'dana', rev: 1, deleted: false },
        },
      },
    },
  }));
  const boards = createBoards({ file, log: () => {} });
  const board = boards.get('old123', 'tech', 'tom');
  assert.equal(board.groups.length, 3);
  assert.deepEqual(board.cards.map((card) => [card.id, card.column, card.text]),
    [['c1', 'learned', 'a fact'], ['c2', 'next', 'a step']]);
  const text = boards.planText('tom', 'tech', 'old123');
  assert.match(text, /## What we learned\n- a fact {2}\(tom\)/);
  assert.match(text, /## Next step\n- a step {2}\(dana\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('presence names where a person is working, is throttled, and fades on its own', () => {
  let clock = 1000000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boards-presence-'));
  const boards = createBoards({ file: path.join(dir, 'b.json'), log: () => {}, now: () => clock });
  const { board } = boards.create('tom', 'tech', { title: 'Live' });
  const note = boards.addNode('tom', 'tech', board.id, { type: 'note', text: 'here' }).node;
  const one = boards.touchPresence('dana', 'tech', board.id, { x: 12, y: 34, node_id: note.id, editing: true });
  assert.equal(one.ok, true);
  assert.equal(one.people.length, 1);
  assert.equal(one.people[0].handle, 'dana');
  assert.equal(one.people[0].editing, true);
  clock += 10;
  assert.equal(boards.touchPresence('dana', 'tech', board.id, { x: 20 }).throttled, true, 'a cursor cannot write 60 times a second');
  clock += 100;
  const two = boards.touchPresence('vic', 'viewer', board.id, { x: 1, y: 2 });
  assert.equal(two.people.length, 2);
  clock += 30000;
  assert.deepEqual(boards.presence(board.id, 'tech', 'tom'), []);
  assert.equal(boards.presence('no-such-board', 'tech', 'tom'), null, 'an unknown board has no presence');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an action node only names a real action, and only the hub writes its result', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'Actions' });
  assert.equal(boards.addNode('tom', 'tech', board.id, { type: 'action', data: { action: 'shell.run' } }).error, 'unknown_action');
  assert.equal(boards.addNode('tom', 'tech', board.id, { type: 'action', data: { action: 'chat.alert', params: {} } }).error, 'unknown_action');
  const made = boards.addNode('tom', 'tech', board.id, {
    type: 'action', title: 'Check the site', data: { action: 'site.summary', params: { site: 'TWR-012' } },
  });
  assert.equal(made.ok, true);
  assert.equal(made.node.result, null);
  const saved = boards.recordResult('tom', 'tech', board.id, made.node.id, { ok: true, title: 'Site · TWR-012', summary: '4 records' });
  assert.equal(saved.ok, true);
  assert.equal(saved.node.result.summary, '4 records');
  const hidden = boards.create('tom', 'tech', { title: 'Techs only', scope: 'restricted', audience: ['tech'] }).board;
  assert.equal(boards.recordResult('vic', 'viewer', hidden.id, made.node.id, { ok: true }).status, 404,
    'a viewer outside the audience cannot even write to it');
  const changed = boards.putNode('tom', 'tech', board.id, made.node.id, {
    rev: 2, data: { action: 'site.summary', params: { site: 'TWR-999' } },
  });
  assert.equal(changed.ok, true);
  assert.equal(changed.node.result, null, 'a changed action forgets the old answer');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the shared camera is clamped to something usable', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', 'tech', { title: 'View' });
  const out = boards.setView('vic', 'viewer', board.id, { x: -400, y: 250, zoom: 99 });
  assert.equal(out.ok, true);
  assert.equal(out.view.zoom, 2.5);
  assert.equal(out.view.x, -400);
  assert.equal(boards.setView('vic', 'viewer', board.id, { zoom: 0.01 }).view.zoom, 0.25);
  fs.rmSync(dir, { recursive: true, force: true });
});
