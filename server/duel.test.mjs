'use strict';
// Packet Duel: the room lifecycle, the turn rules, private hands and a match that ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDuelRooms, CODE_RE } = require('./duel.js');

function makeDuel(opts = {}) {
  const finished = [];
  // A long bot delay keeps the test in charge of when the bot moves.
  const duel = createDuelRooms({ log: () => {}, botDelay: 60000, onFinish: (result) => finished.push(result), ...opts });
  return { duel, finished };
}

function botRoom(duel, handle) {
  const made = duel.create(handle);
  assert.equal(made.ok, true);
  const started = duel.bot(made.room.code, handle);
  assert.equal(started.ok, true);
  return started.room.code;
}

test('a room has a four-character code and starts waiting for a second person', () => {
  const { duel } = makeDuel();
  const made = duel.create('ada');
  assert.equal(made.ok, true);
  assert.match(made.room.code, CODE_RE);
  assert.equal(made.room.status, 'waiting');
  assert.equal(made.room.you, 'host');
  assert.equal(made.room.seats.host.handle, 'ada');
  assert.equal(made.room.seats.guest, null);
  assert.equal(made.room.hand, undefined, 'a waiting room deals nothing');
  // Making a second room reuses the open one rather than letting a person open a pile of them.
  const again = duel.create('ada');
  assert.equal(again.reused, true);
  assert.equal(again.room.code, made.room.code);
});

test('a person joins by code, both sides get five cards, and the guest cannot move first', () => {
  const { duel } = makeDuel();
  const { room } = duel.create('ada');
  assert.equal(duel.join('ZZZZ', 'tom').error, 'unknown_room');
  assert.equal(duel.join('a b c', 'tom').error, 'bad_code');
  const joined = duel.join(room.code.toLowerCase(), 'tom');
  assert.equal(joined.ok, true);
  assert.equal(joined.room.status, 'live');
  assert.equal(joined.room.you, 'guest');
  assert.equal(joined.room.hand.length, 5);
  assert.equal(joined.room.energy, 0, 'the guest waits for the host');
  assert.equal(joined.room.your_turn, false);

  const hostView = duel.view(room.code, 'ada');
  assert.equal(hostView.hand.length, 5);
  assert.equal(hostView.energy, 3);
  assert.equal(hostView.your_turn, true);

  // A third person may watch, and watching never shows a hand.
  const watched = duel.view(room.code, 'vic');
  assert.equal(watched.spectator, true);
  assert.equal(watched.hand, undefined);
  assert.equal(watched.seats.guest.handle, 'tom');

  const early = duel.play(room.code, 'tom', 0);
  assert.equal(early.ok, false);
  assert.equal(early.error, 'not_your_turn');
  const outsider = duel.play(room.code, 'vic', 0);
  assert.equal(outsider.error, 'not_seated');
});

test('a card play is checked against the hand, the turn and the energy, and the hub applies it', () => {
  const { duel } = makeDuel();
  const code = botRoom(duel, 'ada');
  const before = duel.view(code, 'ada');
  assert.equal(before.hand.length, 5);

  assert.equal(duel.play(code, 'ada', -1).error, 'unknown_card');
  assert.equal(duel.play(code, 'ada', 99).error, 'unknown_card');
  assert.equal(duel.play(code, 'ada', 'first').error, 'unknown_card');

  const card = before.hand[0];
  const out = duel.play(code, 'ada', 0);
  assert.equal(out.ok, true);
  assert.equal(out.room.energy, before.energy - card.cost);
  // The hub's own number is the only one a browser can compare against.
  assert.equal(typeof out.room.link.them, 'number');
  assert.ok(out.room.log.at(-1).text.includes(card.name));

  // Play whatever the energy still pays for, in any hand the deck deals. After that every card must be refused.
  let { room } = out;
  for (let i; (i = room.hand.findIndex((c) => c.cost <= room.energy)) >= 0;) {
    const next = duel.play(code, 'ada', i);
    assert.equal(next.ok, true);
    room = next.room;
  }
  if (room.hand.length > 0) assert.equal(duel.play(code, 'ada', 0).error, 'not_enough_energy');
});

test('a play line carries the card and resolved numbers the table animates', () => {
  const { duel } = makeDuel();
  const code = botRoom(duel, 'ada');
  const before = duel.view(code, 'ada');
  const card = before.hand[0];
  const out = duel.play(code, 'ada', 0);
  const line = out.room.log.at(-1);
  assert.equal(line.kind, 'play');
  assert.equal(line.card, card.id, 'the card is named by id, not parsed out of the sentence');
  assert.equal(line.cost, card.cost);
  for (const field of ['dealt', 'blocked', 'gained', 'self']) assert.equal(typeof line[field], 'number');
  assert.equal(typeof line.pierced, 'boolean');
});

test('a match against the bot finishes, records one result, and scores the host', () => {
  const { duel, finished } = makeDuel();
  const code = botRoom(duel, 'ada');
  let guard = 0;
  for (;;) {
    guard += 1;
    assert.ok(guard < 400, 'the match must end');
    const view = duel.view(code, 'ada');
    if (view.over) break;
    if (view.your_turn) {
      const affordable = view.hand
        .map((card, index) => ({ card, index }))
        .filter((entry) => entry.card.cost <= view.energy);
      const out = affordable.length ? duel.play(code, 'ada', affordable[0].index) : duel.pass(code, 'ada');
      assert.equal(out.ok, true);
    } else {
      assert.equal(duel.botNow(code).ok, true);
    }
  }
  const over = duel.view(code, 'ada');
  assert.equal(over.over, true);
  assert.equal(over.status, 'over');
  assert.ok(['you', 'them', 'draw'].includes(over.winner));
  assert.equal(finished.length, 1, 'a result is recorded exactly once');
  assert.equal(finished[0].bot, true);
  assert.equal(typeof finished[0].points.host, 'number');
  assert.equal(duel.play(code, 'ada', 0).error, 'match_over');
});

test('the router bot talks, and every card carries its own flavour on the table', () => {
  const { duel } = makeDuel();
  const code = botRoom(duel, 'ada');
  const view = duel.view(code, 'ada');
  assert.ok(view.log.some((line) => line.kind === 'banter'), 'the bot opens with a line');
  assert.ok(view.log.some((line) => line.kind === 'system'), 'and the table still calls the match');
  assert.ok(view.hand.every((card) => typeof card.flavor === 'string' && card.flavor.length > 0));
});

test('passing hands the turn over and draws the next side back up', () => {
  const { duel } = makeDuel();
  const { room } = duel.create('ada');
  duel.join(room.code, 'tom');
  const passed = duel.pass(room.code, 'ada');
  assert.equal(passed.ok, true);
  assert.equal(passed.room.active, 'them');
  assert.equal(passed.room.turn, 2);
  assert.equal(passed.room.energy, 3, 'the second side gets a fresh turn');
  assert.equal(passed.room.hand_count.them, 7, 'draw two, capped at seven');
  assert.equal(duel.pass(room.code, 'ada').error, 'not_your_turn');
});

test('leaving a live match abandons it instead of recording a win', () => {
  const { duel, finished } = makeDuel();
  const { room } = duel.create('ada');
  duel.join(room.code, 'tom');
  assert.equal(duel.leave(room.code, 'tom').ok, true);
  assert.equal(duel.view(room.code, 'ada').status, 'waiting', 'the room is open to another opponent');
  duel.join(room.code, 'vic');
  assert.equal(duel.leave(room.code, 'ada').ok, true);
  assert.equal(duel.view(room.code, 'vic'), null, 'the host leaving closes the room');
  assert.equal(finished.length, 0, 'quitting is never a result');
});

test('rooms expire on their own and an old one is not found', () => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const { duel } = makeDuel({ now: () => clock });
  const { room } = duel.create('ada');
  assert.ok(duel.view(room.code, 'ada'));
  clock += 61 * 60 * 1000;
  duel.summary();
  assert.equal(duel.view(room.code, 'ada'), null);
});

test('a malformed handle and a burst of room creation are refused', () => {
  const { duel } = makeDuel({ now: () => 0 });
  assert.equal(duel.create('bad handle!').error, 'bad_handle');
  // Six rooms a minute is the allowance; a seventh in the same minute is refused.
  for (let i = 0; i < 6; i += 1) {
    const made = duel.create('spam');
    assert.equal(made.ok, true);
    duel.leave(made.room.code, 'spam');
  }
  assert.equal(duel.create('spam').error, 'too_fast');
});
