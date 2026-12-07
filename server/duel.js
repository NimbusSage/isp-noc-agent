'use strict';
/**
 * Packet Duel: the arcade's one networked game.
 *
 * A match is two links, two hands and one shared turn. The hub owns the whole match: the browser sends
 * "play the card at index 2", never a link total, a hand or an opponent's card. That makes a cheat here
 * worth nothing more than a leaderboard entry, which is all the arcade has ever been worth.
 *
 * Rooms are in memory only and vanish with the process: a break-room match is not a record. Room codes
 * are four characters from an alphabet with no look-alikes, only seated players ever receive a hand,
 * and every room expires on its own. `onFinish` hands a result to the arcade scoreboard; nothing else
 * leaves this file.
 */

const crypto = require('crypto');

const LINK = 20;
const ENERGY = 3;
const HAND_START = 5;
const HAND_MAX = 7;
const DRAW_PER_TURN = 2;
const SHIELD_DECAY = 3;
const TURNS_EACH = 12;
const LOG_MAX = 60;
const ROOM_TTL_MS = 30 * 60 * 1000;
const WAITING_TTL_MS = 60 * 60 * 1000;
const OVER_TTL_MS = 10 * 60 * 1000;
const MAX_ROOMS = 120;
const ACTIONS_PER_MINUTE = 180;
const CREATES_PER_MINUTE = 6;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJ-NP-Z2-9]{4}$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * The closed card set. Costs and numbers are the whole game; there is no free-text field anywhere in
 * a match, so nothing a browser sends can become a card that does not exist here.
 */
const CARDS = {
  ack: { id: 'ack', name: 'ACK', cost: 1, damage: 3, text: 'A clean acknowledgement. 3 damage.', flavor: 'The smallest courtesy on the wire.' },
  nak: { id: 'nak', name: 'NAK', cost: 1, damage: 2, shield: 2, text: '2 damage, gain 2 shield.', flavor: 'A no with manners: it shields while it stings.' },
  throttle: { id: 'throttle', name: 'THROTTLE', cost: 1, shield: 5, text: 'Hold the queue. Gain 5 shield.', flavor: 'Slow is smooth. Smooth does not drop.' },
  reroute: { id: 'reroute', name: 'REROUTE', cost: 1, draw: 2, text: 'Find another path. Draw 2 cards.', flavor: 'The path of least resistance is still a path.' },
  ping: { id: 'ping', name: 'PING', cost: 0, damage: 1, draw: 1, text: 'A cheap probe. 1 damage, draw 1.', flavor: 'Cheap, fast and slightly rude.' },
  flood: { id: 'flood', name: 'FLOOD', cost: 2, damage: 6, self: 1, text: '6 damage, but 1 damage to you.', flavor: 'Someone left the queue unattended.' },
  trace: { id: 'trace', name: 'TRACE', cost: 2, damage: 5, pierce: true, text: '5 damage, straight through shield.', flavor: 'No shield survives a straight line.' },
};

/**
 * The bot's mouth. These are log lines only: nothing here changes a number, and a match is decided by
 * the same rules whether the bot talks or sulks. Kept short so a turn never becomes a wall of text.
 */
const BANTER = {
  open: [
    'Router bot: handshake complete. Twenty integrity, zero patience.',
    'Router bot: I routed your last ticket. This should be quick.',
    'Router bot: backhaul warmed up. Try to keep up.',
  ],
  hit: [
    'Router bot: your checksum is showing.',
    'Router bot: that one had a TTL of zero, friend.',
    'Router bot: dropped like a bad BGP announcement.',
    'Router bot: shall I open a ticket for that link?',
  ],
  hurt: [
    'Router bot: packet loss? Never heard of her.',
    'Router bot: thermal alarm. Totally under control.',
    'Router bot: I have survived worse rain fade than you.',
  ],
  taunt: [
    'Router bot: bandwidth is a privilege.',
    'Router bot: I bill by the millisecond.',
    'Router bot: your move, meatspace.',
    'Router bot: still waiting on that last packet.',
  ],
  win: [
    'Router bot: link held. Log it and weep.',
    'Router bot: another satisfied customer.',
    'Router bot: uptime remains undefeated.',
  ],
  lose: [
    'Router bot: rebooting my self-esteem…',
    'Router bot: fine. Your win goes on the board. I want a rematch.',
    'Router bot: clearly a routing loop. Not my fault.',
  ],
  draw: [
    'Router bot: dead heat. The graph stays flat, the ego stays intact.',
  ],
};
const DECK = [
  'ack', 'ack', 'ack', 'ack', 'ack', 'ack',
  'nak', 'nak', 'nak', 'nak',
  'throttle', 'throttle', 'throttle', 'throttle',
  'reroute', 'reroute', 'reroute',
  'ping', 'ping', 'ping', 'ping',
  'flood', 'flood', 'flood',
  'trace', 'trace',
];

function other(side) { return side === 'host' ? 'guest' : 'host'; }

function shuffle(list, rng) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

function pointsFor(state, side) {
  const damage = state.damage[side] || 0;
  const link = Math.max(0, state.link[side]);
  const win = state.winner === side ? 50 : 0;
  return damage + link * 4 + win;
}

function drawInto(state, side, count) {
  for (let i = 0; i < count; i += 1) {
    if (state.hand[side].length >= HAND_MAX) return;
    if (!state.deck[side].length) {
      if (!state.discard[side].length) return;
      state.deck[side] = shuffle(state.discard[side], state.rng);
      state.discard[side] = [];
      state.log.push({ side: null, kind: 'system', text: side === 'host' ? 'Host reshuffled their deck.' : 'Guest reshuffled their deck.' });
    }
    state.hand[side].push(state.deck[side].pop());
  }
}

function note(state, side, text, kind, extra) {
  // `extra` carries the resolved numbers of a play so the browser can show the hit it actually
  // took rather than parse them out of the sentence. Everything here is already public state.
  state.log.push(Object.assign({ side, kind: kind || 'play', text }, extra || {}));
  if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
}

/** One line from the bot's script. Cosmetic only, and the rng is the room's own. */
function banter(state, key) {
  const lines = BANTER[key];
  if (!lines || !lines.length) return;
  note(state, 'guest', lines[Math.floor(state.rng() * lines.length) % lines.length], 'banter');
}

function damage(state, from, to, amount, pierce) {
  let left = Math.max(0, Math.trunc(amount));
  if (!pierce && state.shield[to] > 0) {
    const soaked = Math.min(state.shield[to], left);
    state.shield[to] -= soaked;
    left -= soaked;
  }
  state.link[to] = Math.max(0, state.link[to] - left);
  state.damage[from] += Math.max(0, Math.trunc(amount));
}

/** Apply one card. Pure apart from the state it is handed, and both callers validate energy first. */
function applyCard(state, side, card) {
  if (card.damage) damage(state, side, other(side), card.damage, Boolean(card.pierce));
  if (card.shield) state.shield[side] += card.shield;
  if (card.self) damage(state, side, side, card.self, true);
  if (card.draw) drawInto(state, side, card.draw);
}

function startState(rng) {
  const state = {
    rng: rng || Math.random,
    link: { host: LINK, guest: LINK },
    shield: { host: 0, guest: 0 },
    energy: { host: ENERGY, guest: 0 },
    hand: { host: [], guest: [] },
    deck: { host: [], guest: [] },
    discard: { host: [], guest: [] },
    damage: { host: 0, guest: 0 },
    plays: { host: 0, guest: 0 },
    turns: { host: 0, guest: 0 },
    active: 'host',
    turn: 1,
    winner: null,
    over: false,
    log: [],
  };
  state.deck.host = shuffle(DECK, state.rng);
  state.deck.guest = shuffle(DECK, state.rng);
  drawInto(state, 'host', HAND_START);
  drawInto(state, 'guest', HAND_START);
  note(state, null, 'Link established. Both sides at 20 integrity.', 'system');
  note(state, 'host', 'Host holds the first turn.', 'system');
  return state;
}

function finish(state, winner) {
  if (state.over) return;
  state.over = true;
  state.winner = winner;
  if (winner === 'draw') note(state, null, 'Both links held. The match is a draw.', 'system');
  else note(state, null, (other(winner) === 'host' ? 'Host' : 'Guest') + ' dropped the far link.', 'system');
}

function settle(state) {
  if (state.link.host <= 0 && state.link.guest <= 0) finish(state, 'draw');
  else if (state.link.host <= 0) finish(state, 'guest');
  else if (state.link.guest <= 0) finish(state, 'host');
}

/** The bot reads only public numbers: its hand, both links and the opponent's shield. */
function botChoice(state) {
  const side = 'guest';
  const energy = state.energy[side];
  const hand = state.hand[side].map((id, index) => ({ index, card: CARDS[id] })).filter((entry) => entry.card);
  const affordable = hand.filter((entry) => entry.card.cost <= energy);
  if (!affordable.length) return null;
  const oppLink = state.link.host;
  const oppShield = state.shield.host;
  const myLink = state.link.guest;
  const effective = (card) => (card.pierce ? (card.damage || 0) : Math.max(0, (card.damage || 0) - oppShield));
  const find = (id) => affordable.find((entry) => entry.card.id === id);

  // 1. A line that ends the match now.
  for (const entry of affordable) {
    if ((entry.card.damage || 0) > 0 && effective(entry.card) >= oppLink) return entry;
  }
  // 2. Stay alive when the next packet would finish us.
  if (myLink <= 6 && state.shield.guest < 5) {
    const guard = find('throttle') || find('nak');
    if (guard) return guard;
  }
  // 3. Shield is worth answering with the one card that ignores it.
  if (oppShield >= 5 && find('trace')) return find('trace');
  // 4. Best damage this energy can buy, FLOOD last because it costs us a point.
  const ranked = affordable.slice().sort((a, b) => {
    const value = (entry) => effective(entry.card) / Math.max(0.5, entry.card.cost) - (entry.card.self || 0) * 0.4;
    return value(b) - value(a);
  });
  const best = ranked[0];
  if (best && effective(best.card) > 0) return best;
  // 5. Otherwise find cards, then pass.
  if (state.hand[side].length <= 4 && find('reroute')) return find('reroute');
  if (find('ping')) return find('ping');
  return null;
}

function createDuelRooms(opts) {
  const { log } = opts || {};
  const now = (opts && opts.now) || Date.now;
  const rng = (opts && opts.rng) || Math.random;
  // Long enough that the table can show the bot thinking and turning a card over; still brisk.
  const botDelay = opts && Number.isFinite(opts.botDelay) ? Math.max(0, opts.botDelay) : 1100;
  const onFinish = (opts && opts.onFinish) || (() => {});
  const onEvent = (opts && opts.onEvent) || (() => {});
  const rooms = new Map();
  const seats = new Map(); // handle -> code, so one person has one room
  const actions = new Map();
  const creates = new Map();
  const timers = new Map();

  function prune() {
    const at = now();
    for (const [code, room] of rooms) {
      const age = at - room.updatedAt;
      const ttl = room.status === 'over' ? OVER_TTL_MS : room.status === 'waiting' ? WAITING_TTL_MS : ROOM_TTL_MS;
      if (age > ttl) drop(code, 'expired');
    }
    while (rooms.size > MAX_ROOMS) {
      // Oldest finished room first; a live room is never evicted to make space.
      const victim = [...rooms.values()].filter((room) => room.status === 'over').sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (!victim) break;
      drop(victim.code, 'evicted');
    }
  }

  function drop(code, why) {
    const room = rooms.get(code);
    if (!room) return;
    clearBot(code);
    rooms.delete(code);
    for (const handle of [room.host, room.guest]) {
      if (handle && seats.get(handle) === code) seats.delete(handle);
    }
    if (why) log('Duel room closed', { code, reason: why });
  }

  function clearBot(code) {
    const timer = timers.get(code);
    if (timer) clearTimeout(timer);
    timers.delete(code);
  }

  function newCode() {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const bytes = crypto.randomBytes(4);
      let code = '';
      for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      if (!rooms.has(code)) return code;
    }
    return '';
  }

  function throttled(map, handle, limit) {
    const at = now();
    const stamps = (map.get(handle) || []).filter((t) => at - t < 60000);
    if (stamps.length >= limit) { map.set(handle, stamps); return true; }
    stamps.push(at);
    map.set(handle, stamps);
    return false;
  }

  function publish(code) {
    const room = rooms.get(code);
    if (!room) return;
    room.updatedAt = now();
    for (const viewer of subscribers.get(code) || []) {
      try {
        viewer.send('room', view(code, viewer.handle));
      } catch (_) { /* a closed tab is not a match error */ }
    }
    try { onEvent(code, { type: 'duel', code, at: new Date(now()).toISOString() }); } catch (_) { /* a dead listener */ }
  }

  const subscribers = new Map(); // code -> Set of { handle, send }

  function sideOf(room, handle) {
    if (room.host === handle) return 'host';
    if (room.guest === handle) return 'guest';
    return null;
  }

  function view(code, handle) {
    const room = rooms.get(code);
    if (!room) return null;
    const you = sideOf(room, handle);
    const them = you ? other(you) : 'guest';
    const state = room.state;
    const seat = (side) => {
      if (side === 'guest' && room.bot) return { handle: 'bot', name: 'Router bot', bot: true };
      return room[side] ? { handle: room[side], name: room[side] } : null;
    };
    const base = {
      code,
      status: room.status,
      bot: room.bot,
      you,
      can_join: !room.guest && !room.bot && room.status === 'waiting' && !you,
      seats: { host: seat('host'), guest: seat('guest') },
      turn: state ? state.turn : 0,
      turn_limit: TURNS_EACH * 2,
      over: state ? state.over : false,
      winner: null,
    };
    if (!state || !you) return Object.assign(base, { spectator: true });
    const publicLog = state.log.map((line, index) => {
      const entry = {
        n: index + 1,
        side: line.side === null ? 'system' : line.side === you ? 'you' : 'them',
        kind: line.kind,
        text: line.text,
      };
      if (line.card) {
        entry.card = line.card;
        entry.cost = line.cost || 0;
        entry.dealt = line.dealt || 0;
        entry.blocked = line.blocked || 0;
        entry.pierced = Boolean(line.pierced);
        entry.gained = line.gained || 0;
        entry.self = line.self || 0;
      }
      return entry;
    });
    return Object.assign(base, {
      energy: state.energy[you],
      link: { you: state.link[you], them: state.link[them] },
      shield: { you: state.shield[you], them: state.shield[them] },
      hand: state.hand[you].map((id) => CARDS[id]).filter(Boolean),
      hand_count: { you: state.hand[you].length, them: state.hand[them].length },
      deck_count: state.deck[you].length,
      active: state.active === you ? 'you' : 'them',
      your_turn: !state.over && state.active === you,
      winner: state.over ? (state.winner === 'draw' ? 'draw' : state.winner === you ? 'you' : 'them') : null,
      points: { you: pointsFor(state, you), them: pointsFor(state, them) },
      log: publicLog.slice(-14),
    });
  }

  function turnOver(room) {
    const state = room.state;
    if (state.over) return;
    if (state.turns.host >= TURNS_EACH && state.turns.guest >= TURNS_EACH) {
      if (state.link.host === state.link.guest) finish(state, 'draw');
      else finish(state, state.link.host > state.link.guest ? 'host' : 'guest');
      return;
    }
    state.active = other(state.active);
    state.turn += 1;
    state.turns[state.active] += 1;
    state.energy[state.active] = ENERGY;
    state.shield[state.active] = Math.max(0, state.shield[state.active] - SHIELD_DECAY);
    drawInto(state, state.active, DRAW_PER_TURN);
    note(state, null, (state.active === 'host' ? 'Host' : 'Guest') + ' takes turn ' + state.turn + '.', 'system');
  }

  function record(room) {
    const state = room.state;
    if (!state || !state.over || room.recorded) return;
    room.recorded = true;
    room.status = 'over';
    clearBot(room.code);
    if (room.bot) {
      banter(state, state.winner === 'guest' ? 'win' : state.winner === 'draw' ? 'draw' : 'lose');
    }
    const result = {
      code: room.code,
      winner: state.winner,
      bot: room.bot,
      host: room.host,
      guest: room.guest,
      points: { host: pointsFor(state, 'host'), guest: pointsFor(state, 'guest') },
    };
    try { onFinish(result); } catch (err) { log('Duel result could not be recorded', { error: err && err.message }); }
  }

  function scheduleBot(room) {
    clearBot(room.code);
    if (room.status !== 'live' || room.bot !== true || !room.state || room.state.over) return;
    if (room.state.active !== 'guest') return;
    const timer = setTimeout(() => {
      timers.delete(room.code);
      const live = rooms.get(room.code);
      if (!live || live !== room || live.status !== 'live') return;
      const state = live.state;
      if (state.over || state.active !== 'guest') return;
      const choice = botChoice(state);
      if (!choice) {
        turnOver(live);
        publish(live.code);
        settle(state);
        if (state.over) record(live);
        publish(live.code);
        scheduleBot(live);
        return;
      }
      play(live, 'guest', choice.index);
      scheduleBot(live);
    }, botDelay);
    if (timer.unref) timer.unref();
    timers.set(room.code, timer);
  }

  function play(room, side, index) {
    const state = room.state;
    if (!state || state.over) return { ok: false, status: 409, error: 'match_over' };
    if (state.active !== side) return { ok: false, status: 409, error: 'not_your_turn' };
    const at = Math.trunc(Number(index));
    if (!Number.isFinite(at) || at < 0 || at >= state.hand[side].length) return { ok: false, status: 400, error: 'unknown_card' };
    const card = CARDS[state.hand[side][at]];
    if (!card) return { ok: false, status: 400, error: 'unknown_card' };
    if (card.cost > state.energy[side]) return { ok: false, status: 409, error: 'not_enough_energy' };

    const target = other(side);
    const linkBefore = state.link[target];
    const shieldBefore = state.shield[target];
    const ownLinkBefore = state.link[side];
    state.hand[side].splice(at, 1);
    state.energy[side] -= card.cost;
    state.discard[side].push(card.id);
    state.plays[side] += 1;
    applyCard(state, side, card);
    const dealt = Math.max(0, linkBefore - state.link[target]);
    const blocked = card.pierce ? 0 : Math.min(Math.max(0, card.damage || 0), shieldBefore);
    const self = Math.max(0, ownLinkBefore - state.link[side]);
    const label = side === 'host' ? (room.host || 'Host') : (room.bot ? 'Router bot' : (room.guest || 'Guest'));
    const parts = [];
    if (card.damage) parts.push(card.damage + ' damage' + (card.pierce ? ' through shield' : ''));
    if (card.shield) parts.push('+' + card.shield + ' shield');
    if (card.draw) parts.push('drew ' + card.draw);
    note(state, side, label + ' played ' + card.name + (parts.length ? ' — ' + parts.join(', ') : '') + '.', 'play', {
      card: card.id, cost: card.cost, dealt, blocked, gained: card.shield || 0, self,
      pierced: Boolean(card.pierce && shieldBefore > 0),
    });
    if (room.bot && side === 'guest' && !state.over) {
      if ((card.damage || 0) >= 5) banter(state, 'hit');
      else if (state.link.guest <= 6) banter(state, 'hurt');
      else if (state.turns.guest % 2 === 0) banter(state, 'taunt');
    }
    settle(state);
    if (state.over) record(room);
    publish(room.code);
    if (!state.over && room.bot) scheduleBot(room);
    return { ok: true };
  }

  return {
    cards: CARDS,

    create(handle) {
      if (!HANDLE_RE.test(String(handle))) return { ok: false, status: 400, error: 'bad_handle' };
      prune();
      if (throttled(creates, handle, CREATES_PER_MINUTE)) return { ok: false, status: 429, error: 'too_fast' };
      const already = seats.get(handle);
      if (already && rooms.has(already)) {
        const room = rooms.get(already);
        if (room.status !== 'over') return { ok: true, room: view(already, handle), reused: true };
        drop(already, null);
      }
      const code = newCode();
      if (!code) return { ok: false, status: 503, error: 'no_rooms' };
      const room = {
        code,
        host: handle,
        guest: null,
        bot: false,
        status: 'waiting',
        state: null,
        createdAt: now(),
        updatedAt: now(),
        recorded: false,
      };
      rooms.set(code, room);
      seats.set(handle, code);
      return { ok: true, room: view(code, handle) };
    },

    join(codeIn, handle) {
      const code = String(codeIn || '').trim().toUpperCase();
      if (!CODE_RE.test(code)) return { ok: false, status: 400, error: 'bad_code' };
      prune();
      const room = rooms.get(code);
      if (!room) return { ok: false, status: 404, error: 'unknown_room' };
      if (room.host === handle) return { ok: true, room: view(code, handle), reused: true };
      if (room.status !== 'waiting' || room.guest || room.bot) return { ok: false, status: 409, error: 'room_full' };
      if (room.state) return { ok: false, status: 409, error: 'room_full' };
      const current = seats.get(handle);
      if (current && current !== code && rooms.has(current) && rooms.get(current).status !== 'over') {
        return { ok: false, status: 409, error: 'already_in_room', detail: 'leave your open room first' };
      }
      room.guest = handle;
      room.bot = false;
      room.status = 'live';
      room.state = startState(rng);
      seats.set(handle, code);
      note(room.state, null, 'Opponent connected. Match live.', 'system');
      publish(code);
      return { ok: true, room: view(code, handle) };
    },

    /** Start against the router bot without waiting for another person. */
    bot(codeIn, handle) {
      const code = String(codeIn || '').trim().toUpperCase();
      prune();
      const room = rooms.get(code);
      if (!room) return { ok: false, status: 404, error: 'unknown_room' };
      if (room.host !== handle) return { ok: false, status: 403, error: 'not_host' };
      if (room.guest && !room.bot) return { ok: false, status: 409, error: 'room_full' };
      if (room.status !== 'waiting' || room.bot) return { ok: false, status: 409, error: 'already_started' };
      room.bot = true;
      room.status = 'live';
      room.state = startState(rng);
      note(room.state, null, 'Router bot seated. Match live.', 'system');
      banter(room.state, 'open');
      publish(code);
      return { ok: true, room: view(code, handle) };
    },

    view,

    play(codeIn, handle, index) {
      const code = String(codeIn || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return { ok: false, status: 404, error: 'unknown_room' };
      const side = sideOf(room, handle);
      if (!side) return { ok: false, status: 403, error: 'not_seated' };
      if (side === 'guest' && room.bot) return { ok: false, status: 403, error: 'not_seated' };
      if (throttled(actions, handle, ACTIONS_PER_MINUTE)) return { ok: false, status: 429, error: 'too_fast' };
      const out = play(room, side, index);
      return out.ok ? { ok: true, room: view(code, handle) } : out;
    },

    /** End the turn even with energy left. */
    pass(codeIn, handle) {
      const code = String(codeIn || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return { ok: false, status: 404, error: 'unknown_room' };
      const side = sideOf(room, handle);
      if (!side) return { ok: false, status: 403, error: 'not_seated' };
      if (!room.state || room.state.over) return { ok: false, status: 409, error: 'match_over' };
      if (room.state.active !== side) return { ok: false, status: 409, error: 'not_your_turn' };
      if (throttled(actions, handle, ACTIONS_PER_MINUTE)) return { ok: false, status: 429, error: 'too_fast' };
      turnOver(room);
      settle(room.state);
      if (room.state.over) record(room);
      publish(code);
      if (!room.state.over && room.bot) scheduleBot(room);
      return { ok: true, room: view(code, handle) };
    },

    leave(codeIn, handle) {
      const code = String(codeIn || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return { ok: true, closed: false };
      if (room.host !== handle && room.guest !== handle) return { ok: false, status: 403, error: 'not_seated' };
      // A match walked out on is abandoned, never recorded: a W/L ladder must not reward quitting.
      if (room.host === handle) drop(code, 'host_left');
      else {
        room.guest = null;
        room.bot = false;
        room.state = null;
        room.status = 'waiting';
        room.updatedAt = now();
        seats.delete(handle);
        publish(code);
      }
      return { ok: true, closed: true };
    },

    /** Test hook and the scheduler's own shortcut: let the bot take its whole turn now. */
    botNow(codeIn) {
      const code = String(codeIn || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room || !room.bot || !room.state || room.state.over) return { ok: false };
      clearBot(code);
      for (let guard = 0; guard < 40; guard += 1) {
        if (room.state.over || room.state.active !== 'guest') break;
        const choice = botChoice(room.state);
        if (!choice) { turnOver(room); settle(room.state); if (room.state.over) record(room); publish(code); break; }
        play(room, 'guest', choice.index);
      }
      clearBot(code);
      return { ok: true, room: view(code, room.host) };
    },

    subscribe(codeIn, handle, send) {
      const code = String(codeIn || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return null;
      if (!subscribers.has(code)) subscribers.set(code, new Set());
      const entry = { handle, send };
      subscribers.get(code).add(entry);
      return () => {
        const set = subscribers.get(code);
        if (!set) return;
        set.delete(entry);
        if (!set.size) subscribers.delete(code);
      };
    },

    summary() {
      prune();
      let live = 0;
      let waiting = 0;
      for (const room of rooms.values()) {
        if (room.status === 'live') live += 1;
        else if (room.status === 'waiting') waiting += 1;
      }
      return { rooms: rooms.size, live, waiting };
    },

    cleanup() {
      for (const code of [...rooms.keys()]) drop(code, null);
      for (const set of subscribers.values()) set.clear();
      subscribers.clear();
    },
  };
}

module.exports = { createDuelRooms, CARDS, DECK, LINK, ENERGY, TURNS_EACH, CODE_RE };
