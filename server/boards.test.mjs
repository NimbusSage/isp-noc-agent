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
  assert.equal(boards.create('tom', {}).error, 'title_required');
  assert.equal(boards.create('tom', { title: '   ' }).error, 'title_required');
  const made = boards.create('tom', { title: '  Tower 12 slow at night  ', site: 'TWR-012' });
  assert.equal(made.ok, true);
  assert.equal(made.board.title, 'Tower 12 slow at night');
  assert.equal(made.board.site, 'TWR-012');
  assert.deepEqual(made.board.columns.map((c) => c.id), ['learned', 'hypothesis', 'next']);
  assert.deepEqual(made.board.cards, []);
  assert.equal(boards.list().length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a card lands in the default column and keeps its author', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  const added = boards.putCard('dana', board.id, { text: '  btest to the fiber router is clean  ' });
  assert.equal(added.ok, true);
  assert.equal(added.card.column, 'learned');
  assert.equal(added.card.text, 'btest to the fiber router is clean');
  assert.equal(added.card.author, 'dana');
  assert.equal(added.card.rev, 1);
  assert.equal(boards.get(board.id).cards.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unknown column is refused and empty text is not a card', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  assert.equal(boards.putCard('tom', board.id, { text: 'x', column: 'nonsense' }).error, 'unknown_column');
  assert.equal(boards.putCard('tom', board.id, { text: '   ' }).error, 'text_required');
  assert.equal(boards.putCard('tom', 'nope', { text: 'x' }).error, 'unknown_board');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the second writer with an older revision loses and gets the card back', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  const first = boards.putCard('tom', board.id, { text: 'first' });
  const mine = boards.putCard('tom', board.id, { card_id: first.card.id, text: 'mine', rev: 2 });
  assert.equal(mine.ok, true);
  assert.equal(mine.card.text, 'mine');

  const stale = boards.putCard('dana', board.id, { card_id: first.card.id, text: 'stale', rev: 2 });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error, 'stale');
  assert.equal(stale.card.text, 'mine', 'the winner is returned, not overwritten');
  assert.equal(boards.get(board.id).cards[0].text, 'mine');

  const missingRev = boards.putCard('dana', board.id, { card_id: first.card.id, text: 'no rev' });
  assert.equal(missingRev.error, 'rev_required');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a move to another column does not erase the text', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  const card = boards.putCard('tom', board.id, { text: 'rain fade on the 60 GHz hop' }).card;
  const moved = boards.putCard('dana', board.id, { card_id: card.id, column: 'hypothesis', rev: 2 });
  assert.equal(moved.ok, true);
  assert.equal(moved.card.column, 'hypothesis');
  assert.equal(moved.card.text, 'rain fade on the 60 GHz hop');
  assert.equal(moved.card.updated_by, 'dana');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a removal is a tombstone that a stale write cannot resurrect', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  const card = boards.putCard('tom', board.id, { text: 'gone soon' }).card;
  assert.equal(boards.removeCard('tom', board.id, card.id, 2).ok, true);
  assert.deepEqual(boards.get(board.id).cards, []);

  const resurrect = boards.putCard('dana', board.id, { card_id: card.id, text: 'back', rev: 2 });
  assert.equal(resurrect.ok, false);
  assert.equal(resurrect.error, 'stale');
  assert.equal(boards.removeCard('tom', board.id, card.id, 3).error, 'unknown_card');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the plan is markdown in column order, and says who wrote what', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'TWR-012 low throughput', site: 'TWR-012' });
  boards.putCard('dana', board.id, { text: 'fiber btest 480/480', column: 'learned' });
  boards.putCard('dana', board.id, { text: 'sector 2 saturated', column: 'hypothesis' });
  boards.putCard('vic', board.id, { text: 'schedule a night retest', column: 'next' });
  const text = boards.planText(board.id, 'tom');
  assert.match(text, /^# TWR-012 low throughput/);
  assert.match(text, /Site: TWR-012/);
  const learned = text.indexOf('## What we learned');
  const hypothesis = text.indexOf('## What we suspect');
  const next = text.indexOf('## Next step');
  assert.ok(learned < hypothesis && hypothesis < next, 'columns keep their order');
  assert.match(text, /- schedule a night retest {2}\(vic\)/);
  assert.match(text, /Ask the operator before any write/);
  assert.equal(boards.planText('nope'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a board survives a restart, a corrupt file is survivable, and the file stays private', () => {
  const { boards, file, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Keep me' });
  boards.putCard('tom', board.id, { text: 'a card' });
  const reloaded = createBoards({ file, log: () => {} });
  assert.equal(reloaded.get(board.id).title, 'Keep me');
  assert.equal(reloaded.get(board.id).cards.length, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.writeFileSync(file, 'not json at all');
  const broken = createBoards({ file, log: () => {} });
  assert.deepEqual(broken.list(), []);
  assert.equal(broken.create('tom', { title: 'Still works' }).ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a board fills up at its card limit rather than growing without end', () => {
  const { boards, dir } = makeBoards();
  const { board } = boards.create('tom', { title: 'Full' });
  for (let i = 0; i < MAX_CARDS; i += 1) {
    assert.equal(boards.putCard('tom', board.id, { text: 'card ' + i }).ok, true);
  }
  const extra = boards.putCard('tom', board.id, { text: 'one too many' });
  assert.equal(extra.ok, false);
  assert.equal(extra.status, 409);
  assert.equal(extra.error, 'board_full');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a write tells the board stream about it', () => {
  const { boards, dir, events } = makeBoards();
  const { board } = boards.create('tom', { title: 'Board' });
  boards.putCard('tom', board.id, { text: 'something' });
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
