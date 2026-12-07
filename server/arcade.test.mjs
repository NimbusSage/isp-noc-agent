'use strict';
// The arcade scoreboard: validation, one best per person per game, the board's order and its file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createArcade, SCORE_MAX, LEADERBOARD_LEN } = require('./arcade.js');

function makeArcade() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-test-'));
  const file = path.join(dir, 'arcade.json');
  const arcade = createArcade({ file, log: () => {} });
  return { arcade, file, dir };
}

test('an empty board still answers with every game', () => {
  const { arcade, dir } = makeArcade();
  const view = arcade.view('ada');
  assert.equal(view.games.length, 4);
  for (const game of view.games) {
    assert.deepEqual(game.leaderboard, []);
    assert.equal(game.my_best, null);
    assert.equal(game.my_plays, 0);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a score only replaces the board when it is better, but every run counts as a play', () => {
  const { arcade, dir } = makeArcade();
  const first = arcade.submit('ada', 'splicer', 120);
  assert.equal(first.ok, true);
  assert.equal(first.improved, true);
  assert.equal(first.best, 120);
  assert.equal(first.rank, 1);

  const worse = arcade.submit('ada', 'splicer', 90);
  assert.equal(worse.improved, false);
  assert.equal(worse.best, 120, 'the best run is kept');
  assert.equal(worse.plays, 2);

  const better = arcade.submit('ada', 'splicer', 300);
  assert.equal(better.improved, true);
  assert.equal(better.best, 300);
  assert.equal(better.plays, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the board orders by best and names the runner', () => {
  const { arcade, dir } = makeArcade();
  arcade.submit('ada', 'tuner', 40);
  arcade.submit('tom', 'tuner', 220);
  arcade.submit('vic', 'tuner', 90);
  const view = arcade.view('tom');
  const board = view.games.find((game) => game.id === 'tuner').leaderboard;
  assert.deepEqual(board.map((row) => row.handle), ['tom', 'vic', 'ada']);
  assert.deepEqual(board.map((row) => row.best), [220, 90, 40]);
  const mine = view.games.find((game) => game.id === 'tuner');
  assert.equal(mine.my_best, 220);
  assert.equal(mine.top, 220);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only a known game, a real handle and an integer score are accepted', () => {
  const { arcade, dir } = makeArcade();
  assert.equal(arcade.submit('ada', 'nope', 10).error, 'unknown_game');
  assert.equal(arcade.submit('ada', 'splicer', -5).error, 'bad_score');
  assert.equal(arcade.submit('ada', 'splicer', SCORE_MAX + 1).error, 'bad_score');
  assert.equal(arcade.submit('ada', 'splicer', 1.5).error, 'bad_score');
  assert.equal(arcade.submit('bad handle!', 'splicer', 10).error, 'bad_handle');
  assert.equal(arcade.submit('ada', 'splicer', 0).ok, true, 'zero is a real score');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Packet Duel is scored by the hub: a browser submission is refused and a match result is kept', () => {
  const { arcade, dir } = makeArcade();
  assert.equal(arcade.submit('ada', 'duel', 999).error, 'server_recorded');
  assert.equal(arcade.recordDuel('ada', 'win').ok, true);
  assert.equal(arcade.recordDuel('ada', 'win').ok, true);
  assert.equal(arcade.recordDuel('ada', 'loss').ok, true);
  const view = arcade.view('ada');
  assert.equal(view.duel.mine.wins, 2);
  assert.equal(view.duel.mine.losses, 1);
  assert.equal(view.duel.mine.best_streak, 2);
  assert.equal(view.duel.ladder[0].handle, 'ada');
  assert.equal(arcade.recordScore('ada', 'duel', 68).ok, true);
  assert.equal(arcade.view('ada').games.find((game) => game.id === 'duel').my_best, 68);
  assert.equal(arcade.view('ada').recent.length, 1, 'the duel score run is the recent feed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a burst of submissions is throttled instead of filling the file', () => {
  const { arcade, dir } = makeArcade();
  let last = null;
  for (let i = 0; i < 31; i += 1) last = arcade.submit('ada', 'fade', i);
  assert.equal(last.ok, false);
  assert.equal(last.error, 'too_fast');
  assert.equal(last.status, 429);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the board survives a restart and a corrupt file does not take the service with it', () => {
  const { arcade, file, dir } = makeArcade();
  arcade.submit('ada', 'fade', 70);
  const reloaded = createArcade({ file, log: () => {} });
  assert.equal(reloaded.view('ada').games.find((game) => game.id === 'fade').my_best, 70);

  fs.writeFileSync(file, '{not json');
  const broken = createArcade({ file, log: () => {} });
  assert.deepEqual(broken.view('ada').games.map((game) => game.my_best), [null, null, null, null]);
  assert.equal(broken.submit('ada', 'fade', 10).ok, true, 'it can still record a score');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a leaderboard keeps its top rows, totals its players and keeps the file private', () => {
  const { arcade, file, dir } = makeArcade();
  for (let i = 0; i < LEADERBOARD_LEN + 4; i += 1) arcade.submit('player' + i, 'splicer', 10 + i);
  const view = arcade.view('player0');
  const splicer = view.games.find((game) => game.id === 'splicer');
  assert.equal(splicer.leaderboard.length, LEADERBOARD_LEN);
  assert.equal(splicer.leaderboard[0].best, 10 + LEADERBOARD_LEN + 3, 'the highest score leads');
  assert.equal(splicer.players, LEADERBOARD_LEN + 4, 'the table counts every player, not just the top rows');
  assert.equal(splicer.runs, LEADERBOARD_LEN + 4);
  assert.equal(view.stats.players, LEADERBOARD_LEN + 4);
  assert.equal(view.stats.runs, LEADERBOARD_LEN + 4);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
