'use strict';
/**
 * The arcade's scoreboard.
 *
 * Three small games live in the browser (server/ui/arcade.js); this is the only thing on the hub that
 * knows about them. It keeps one best score per person per game in a single JSON file, written
 * atomically, so a leaderboard survives a restart and a tech's name is attached to their own run.
 *
 * Deliberately small: the hub validates what a browser can send (a known game, an integer score in
 * range, a sane rate), stores nothing else, and never trusts a score for anything but the board. A
 * cheat can only spoil a leaderboard, which is the point of a leaderboard.
 */

const fs = require('fs');
const path = require('path');

const GAMES = [
  { id: 'splicer', name: 'Fiber Splicer', unit: 'splices', blurb: 'Match the strand to the slit before it passes.' },
  { id: 'tuner', name: 'Spectrum Tuner', unit: 'points', blurb: 'Keep the carrier inside the window as it drifts.' },
  { id: 'fade', name: 'Rain Fade Defender', unit: 'cells', blurb: 'Evaporate the rain before it reaches the dish.' },
];
const GAME_IDS = new Set(GAMES.map((g) => g.id));
const SCORE_MAX = 1000000;
const LEADERBOARD_LEN = 10;
const SUBMITS_PER_MINUTE = 30;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function emptyState() {
  return { version: 1, scores: {} };
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.scores !== 'object' || !parsed.scores) return emptyState();
    for (const game of Object.keys(parsed.scores)) {
      if (!GAME_IDS.has(game) || typeof parsed.scores[game] !== 'object' || !parsed.scores[game]) delete parsed.scores[game];
    }
    return parsed;
  } catch (_) {
    return emptyState();
  }
}

/** Write through a temporary file and a rename, so a crash never leaves half a scoreboard. */
function writeState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function validScore(score) {
  return Number.isInteger(score) && score >= 0 && score <= SCORE_MAX;
}

function createArcade(opts) {
  const { file, log } = opts;
  const now = opts.now || Date.now;
  let state = readState(file);
  const submitted = new Map(); // handle -> [timestamps] in the last minute

  function rateLimited(handle) {
    const stamps = (submitted.get(handle) || []).filter((t) => now() - t < 60000);
    if (stamps.length >= SUBMITS_PER_MINUTE) {
      submitted.set(handle, stamps);
      return true;
    }
    stamps.push(now());
    submitted.set(handle, stamps);
    return false;
  }

  function board(game) {
    const rows = state.scores[game] || {};
    return Object.entries(rows)
      .filter(([, row]) => row && validScore(row.best))
      .map(([handle, row]) => ({ handle, best: row.best, plays: Number(row.plays) || 0, last: row.last || null }))
      .sort((a, b) => b.best - a.best || a.handle.localeCompare(b.handle))
      .slice(0, LEADERBOARD_LEN);
  }

  return {
    games: GAMES,

    /** Everything the view needs in one read: the boards and this person's own bests. */
    view(handle) {
      return {
        games: GAMES.map((game) => {
          const rows = board(game.id);
          const mine = (state.scores[game.id] || {})[handle] || null;
          return {
            id: game.id,
            name: game.name,
            unit: game.unit,
            blurb: game.blurb,
            leaderboard: rows,
            my_best: mine && validScore(mine.best) ? mine.best : null,
            my_plays: mine ? Number(mine.plays) || 0 : 0,
            top: rows.length ? rows[0].best : null,
          };
        }),
      };
    },

    /**
     * Record one run. Only a better score changes the board, but every run counts as a play, so a
     * leaderboard with one lucky run still shows who actually plays.
     */
    submit(handle, game, score) {
      if (!HANDLE_RE.test(String(handle))) return { ok: false, status: 400, error: 'bad_handle' };
      if (!GAME_IDS.has(String(game))) return { ok: false, status: 400, error: 'unknown_game' };
      if (!validScore(score)) return { ok: false, status: 400, error: 'bad_score' };
      if (rateLimited(handle)) return { ok: false, status: 429, error: 'too_fast', detail: 'slow down; the board is not going anywhere' };

      if (!state.scores[game]) state.scores[game] = {};
      const row = state.scores[game][handle] || { best: 0, plays: 0, last: null };
      const improved = score > row.best;
      if (improved) row.best = score;
      row.plays = (Number(row.plays) || 0) + 1;
      row.last = new Date(now()).toISOString();
      state.scores[game][handle] = row;
      try {
        writeState(file, state);
      } catch (err) {
        log('Arcade score could not be written', { error: err && err.message });
        return { ok: false, status: 500, error: 'write_failed' };
      }
      const rows = board(game);
      const rank = rows.findIndex((entry) => entry.handle === handle);
      return {
        ok: true,
        best: row.best,
        improved,
        plays: row.plays,
        rank: rank >= 0 ? rank + 1 : null,
        leaderboard: rows,
      };
    },

    /** For the console tiles: how many people have a score, across all games. */
    summary() {
      const handles = new Set();
      for (const game of GAME_IDS) for (const handle of Object.keys(state.scores[game] || {})) handles.add(handle);
      return { players: handles.size, games: GAMES.length };
    },

    /** Tests and the service's own reloads: forget the in-memory copy and read the file again. */
    reload() {
      state = readState(file);
      return this;
    },
  };
}

module.exports = { createArcade, GAMES, SCORE_MAX, LEADERBOARD_LEN };
