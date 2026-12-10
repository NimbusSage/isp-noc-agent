'use strict';
/**
 * The arcade's scoreboard.
 *
 * Three solo games live in the browser (server/ui/arcade.js) and Packet Duel runs here and in
 * server/duel.js; this is the only thing on the hub that keeps their scores. It keeps one best score
 * per person per game in a single JSON file, written atomically, so a leaderboard survives a restart
 * and a tech's name is attached to their own run.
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
  { id: 'fade', name: 'Rain Fade Defender', unit: 'intercepts', blurb: 'Evaporate the rain before it reaches the dish.' },
  { id: 'duel', name: 'Packet Duel', unit: 'link points', blurb: 'Hold your link: answer every packet before the far side floods it.' },
];
const GAME_IDS = new Set(GAMES.map((g) => g.id));
const SCORE_MAX = 1000000;
const LEADERBOARD_LEN = 25;
const SUBMITS_PER_MINUTE = 30;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const RECENT_LEN = 20;
const DUEL_OUTCOMES = new Set(['win', 'loss', 'draw']);

function emptyState() {
  return { version: 1, scores: {}, duel: {}, recent: [] };
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.scores !== 'object' || !parsed.scores) return emptyState();
    for (const game of Object.keys(parsed.scores)) {
      if (!GAME_IDS.has(game) || typeof parsed.scores[game] !== 'object' || !parsed.scores[game]) delete parsed.scores[game];
    }
    if (!Array.isArray(parsed.recent)) parsed.recent = [];
    if (!parsed.duel || typeof parsed.duel !== 'object') parsed.duel = {};
    for (const handle of Object.keys(parsed.duel)) {
      const row = parsed.duel[handle];
      if (!HANDLE_RE.test(handle) || !row || typeof row !== 'object') delete parsed.duel[handle];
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

  function duelRow(handle) {
    const row = state.duel[handle] || {};
    return {
      handle,
      wins: Number(row.wins) || 0,
      losses: Number(row.losses) || 0,
      draws: Number(row.draws) || 0,
      streak: Number(row.streak) || 0,
      best_streak: Number(row.best_streak) || 0,
      last: row.last || null,
    };
  }

  /** The duel ladder is kept by wins, then by the longest win streak, then by name. */
  function duelBoard() {
    return Object.keys(state.duel)
      .map(duelRow)
      .filter((row) => row.wins + row.losses + row.draws > 0)
      .sort((a, b) => b.wins - a.wins || b.best_streak - a.best_streak || a.handle.localeCompare(b.handle))
      .slice(0, LEADERBOARD_LEN);
  }

  function store(handle, game, score) {
    if (!state.scores[game]) state.scores[game] = {};
    const row = state.scores[game][handle] || { best: 0, plays: 0, last: null };
    const improved = score > row.best;
    if (improved) row.best = score;
    row.plays = (Number(row.plays) || 0) + 1;
    row.last = new Date(now()).toISOString();
    state.scores[game][handle] = row;
    state.recent.unshift({ handle, game, score, at: row.last });
    state.recent = state.recent.slice(0, RECENT_LEN);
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
  }

  return {
    games: GAMES,

    /** Everything the view needs in one read: the boards, the totals and this person's own bests. */
    view(handle) {
      const players = new Set();
      let runs = 0;
      let duels = 0;
      const games = GAMES.map((game) => {
        const rows = board(game.id);
        const all = state.scores[game.id] || {};
        const mine = all[handle] || null;
        let plays = 0;
        for (const [name, row] of Object.entries(all)) {
          if (!row) continue;
          plays += Number(row.plays) || 0;
          players.add(name);
        }
        runs += plays;
        return {
          id: game.id,
          name: game.name,
          unit: game.unit,
          blurb: game.blurb,
          leaderboard: rows,
          my_best: mine && validScore(mine.best) ? mine.best : null,
          my_plays: mine ? Number(mine.plays) || 0 : 0,
          top: rows.length ? rows[0].best : null,
          players: Object.keys(all).length,
          runs: plays,
        };
      });
      for (const name of Object.keys(state.duel)) {
        const row = state.duel[name];
        if (!row) continue;
        players.add(name);
        duels += (Number(row.wins) || 0) + (Number(row.losses) || 0) + (Number(row.draws) || 0);
      }
      return {
        games,
        duel: {
          mine: duelRow(handle), ladder: duelBoard(), matches: duels,
          players: Object.keys(state.duel).length,
        },
        recent: state.recent.slice(0, 16),
        stats: { players: players.size, runs: runs + duels, duels },
      };
    },

    /** A finished duel moves the ladder, not the per-game scoreboard: one win per match, no reruns. */
    recordDuel(handle, outcome) {
      if (!HANDLE_RE.test(String(handle)) || !DUEL_OUTCOMES.has(String(outcome))) return { ok: false, error: 'bad_duel' };
      const row = state.duel[handle] || { wins: 0, losses: 0, draws: 0, streak: 0, best_streak: 0, last: null };
      row.wins = Number(row.wins) || 0;
      row.losses = Number(row.losses) || 0;
      row.draws = Number(row.draws) || 0;
      row.streak = Number(row.streak) || 0;
      row.best_streak = Number(row.best_streak) || 0;
      if (outcome === 'win') {
        row.wins += 1;
        row.streak += 1;
        row.best_streak = Math.max(row.best_streak, row.streak);
      } else if (outcome === 'loss') {
        row.losses += 1;
        row.streak = 0;
      } else {
        row.draws += 1;
      }
      row.last = new Date(now()).toISOString();
      state.duel[handle] = row;
      try {
        writeState(file, state);
      } catch (err) {
        log('Arcade duel record could not be written', { error: err && err.message });
        return { ok: false, error: 'write_failed' };
      }
      return { ok: true, record: duelRow(handle), ladder: duelBoard() };
    },

    /**
     * Record one run. Only a better score changes the board, but every run counts as a play, so a
     * leaderboard with one lucky run still shows who actually plays.
     */
    submit(handle, game, score) {
      if (!HANDLE_RE.test(String(handle))) return { ok: false, status: 400, error: 'bad_handle' };
      if (!GAME_IDS.has(String(game))) return { ok: false, status: 400, error: 'unknown_game' };
      // Packet Duel is scored by the hub from its own match record: a browser cannot write that number.
      if (game === 'duel') return { ok: false, status: 400, error: 'server_recorded', detail: 'duel scores come from the match itself' };
      if (!validScore(score)) return { ok: false, status: 400, error: 'bad_score' };
      if (rateLimited(handle)) return { ok: false, status: 429, error: 'too_fast', detail: 'slow down; the board is not going anywhere' };
      return store(handle, game, score);
    },

    /** A score the hub itself witnessed (Packet Duel's match record): no browser rate limit, same board. */
    recordScore(handle, game, score) {
      if (!HANDLE_RE.test(String(handle)) || !GAME_IDS.has(String(game)) || !validScore(score)) {
        return { ok: false, status: 400, error: 'bad_score' };
      }
      return store(handle, game, score);
    },

    /** For the console tiles: how many people have a score, across all games. */
    summary() {
      const handles = new Set();
      for (const game of GAME_IDS) for (const handle of Object.keys(state.scores[game] || {})) handles.add(handle);
      for (const handle of Object.keys(state.duel || {})) handles.add(handle);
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
