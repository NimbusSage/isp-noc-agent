/* Packet Duel, in the browser: a table for a match the hub already owns.
 *
 * This file never decides anything. It sends "play index 2" and draws the room the hub sends back, so
 * a hand is only ever the one the hub puts in this seat's view. The match lives over one SSE stream per
 * room; the card list in the briefing comes from the hub too, so the how-to cannot drift from the rules.
 *
 * Everything that moves here is a local reading of two server snapshots: a link that fell between them
 * becomes a packet crossing the wire and a number knocked off the far side. No animation changes a
 * value, and a dropped frame loses nothing but the show.
 */
(function () {
  'use strict';

  const STORAGE = 'noc.duel.room';
  const CARD_ART = 'art/cards/';
  const ERRORS = {
    too_fast: 'Slow down a moment — the room has a limit.',
    room_full: 'That room already has two players.',
    unknown_room: 'No room with that code. Check it with your opponent.',
    not_your_turn: 'It is not your turn yet.',
    not_enough_energy: 'That card costs more energy than you have left.',
    match_over: 'That match is over. Start another.',
    already_in_room: 'Leave your open room first.',
    not_seated: 'You are not seated in that room.',
    bad_code: 'A room code is four letters or digits.',
    not_host: 'Only the host can start the bot.',
    already_started: 'That room has already started.',
  };

  let api = null;
  let notify = null;
  let bound = false;
  let room = null;
  let roomsLive = 0;
  let stream = null;
  let busy = false;
  let cards = [];
  let dismissed = false;
  let calloutTimer = null;
  let shown = null;        // the room as painted: link/shield can lag `room` while a play performs
  let shownN = 0;          // highest log entry the table has shown or queued
  let queue = [];          // play lines waiting for their animation
  let performing = false;
  let runToken = 0;        // bumps whenever the table is reset, so stale animations stop
  let overSound = false;
  let thinkingTurn = 0;
  const THOUGHTS = ['checking routes', 'selecting packet', 'warming backhaul', 'counting hops', 'clearing the queue'];

  const $ = (id) => document.getElementById(id);
  const on = (id) => $(id);

  function node(tag, cls, text) {
    const out = document.createElement(tag);
    if (cls) out.className = cls;
    if (text !== undefined && text !== null) out.textContent = String(text);
    return out;
  }

  function initials(handle) {
    const clean = String(handle || '').replace(/[^A-Za-z0-9]/g, '');
    return (clean.slice(0, 2) || '??').toUpperCase();
  }

  function safeCardArt(id) {
    return /^[a-z]{2,12}$/.test(String(id)) ? CARD_ART + id + '.webp' : '';
  }

  function tell(message) {
    if (typeof notify === 'function') notify(message);
    const hint = on('duel-hint');
    if (hint) hint.textContent = message;
  }

  function cardList() {
    return Array.isArray(cards) ? cards : [];
  }

  function closeStream() {
    if (stream) {
      try { stream.close(); } catch (_) { /* already gone */ }
      stream = null;
    }
  }

  function remember(code) {
    try {
      if (code) sessionStorage.setItem(STORAGE, code);
      else sessionStorage.removeItem(STORAGE);
    } catch (_) { /* private mode */ }
  }

  function savedCode() {
    try { return sessionStorage.getItem(STORAGE) || ''; } catch (_) { return ''; }
  }

  // ---------------------------------------------------------------- sound
  // The arcade owns the AudioContext and its mute switch; a duel is just another room in it.
  function sfx(name) {
    const sound = window.Arcade && window.Arcade.sound;
    if (sound && typeof sound[name] === 'function') {
      try { sound[name](); } catch (_) { /* a browser that will not make a sound */ }
    }
  }

  function openStream(code) {
    closeStream();
    if (!code || typeof EventSource === 'undefined') return;
    const source = new EventSource('/api/v1/duel/rooms/' + encodeURIComponent(code) + '/stream');
    stream = source;
    source.addEventListener('room', (event) => {
      let next = null;
      try { next = JSON.parse(event.data); } catch (_) { return; }
      if (next) apply(next);
    });
    source.onerror = () => {
      const hint = on('duel-hint');
      if (hint && room && room.status === 'live') hint.textContent = 'Reconnecting to the table…';
    };
  }

  async function call(path, body) {
    return api(path, { method: 'POST', body: body || {} });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clearFx() {
    const host = fxLayer();
    if (host) host.replaceChildren();
  }

  function opponentLabel() {
    if (!room) return 'OPPONENT';
    if (room.bot) return 'ROUTER BOT';
    const seat = room.seats ? room.seats[room.you === 'host' ? 'guest' : 'host'] : null;
    return (seat && seat.handle ? seat.handle : 'Opponent').toUpperCase();
  }

  function maxLogN(view) {
    let max = 0;
    for (const line of (view && view.log) || []) max = Math.max(max, Number(line.n) || 0);
    return max;
  }

  function cardById(id) {
    return cardList().find((card) => card.id === id) || null;
  }

  /** Any play in a new snapshot is performed on the table before the new numbers are painted. */
  function apply(next) {
    const before = room;
    room = next || null;
    if (!room) {
      runToken += 1;
      queue = [];
      performing = false;
      shown = null;
      shownN = 0;
      clearFx();
      hideReveal();
      render();
      return;
    }
    if (room.code) remember(room.code);
    if (!before || before.code !== room.code || !before.link) {
      runToken += 1;
      queue = [];
      performing = false;
      clearFx();
      shown = room;
      shownN = maxLogN(room);
      overSound = Boolean(room.over);
      render();
      if (room.status === 'live' && !room.over) callout('LINK ESTABLISHED', 'you');
      return;
    }
    const fresh = (room.log || []).filter((line) => line.n > shownN);
    shownN = Math.max(shownN, maxLogN(room));
    const plays = fresh.filter((line) => line.kind === 'play' && line.card);
    if (plays.length > 3) {
      // A reconnected tab can arrive with a whole turn in one snapshot; show the table as it is
      // rather than making the player sit through a backlog no one watched.
      shown = room;
      render();
      maybeOverSound();
      return;
    }
    if (plays.length) {
      queue.push(...plays);
      if (!performing) drain();
      return;
    }
    if (!performing) {
      if (before.turn !== room.turn && !room.over) {
        if (room.your_turn) {
          callout('YOUR TURN', 'you');
          sfx('duelTurn');
        } else if (!room.bot) {
          callout('THEY ANSWER', 'them');
          sfx('duelTurn');
        }
      }
      shown = room;
      render();
      maybeOverSound();
    }
    // While a play is performing, the drain paints the newest room when the queue empties.
  }

  function maybeOverSound() {
    if (!room || !room.over || overSound) return;
    overSound = true;
    sfx(room.winner === 'you' ? 'duelWin' : room.winner === 'draw' ? 'duelTurn' : 'duelLose');
  }

  function fail(err) {
    const code = err && err.payload && err.payload.error;
    tell((code && ERRORS[code]) || ('That did not work: ' + (err && err.message ? err.message : 'unknown error')));
  }

  function setBusy(value) {
    busy = value;
    for (const button of document.querySelectorAll('#duel-panel button')) {
      if (button.id === 'duel-dismiss' || button.id === 'duel-exit') continue;
      button.disabled = value || performing;
    }
    if (!value) renderHand(shown || room);
  }

  // ---------------------------------------------------------------- actions

  async function loadCards() {
    try {
      const payload = await api('/api/v1/duel');
      cards = Array.isArray(payload.cards) ? payload.cards : [];
      roomsLive = payload.rooms && Number(payload.rooms.live) ? Number(payload.rooms.live) : 0;
      window.dispatchEvent(new CustomEvent('noc-duel-cards', { detail: cards }));
      if (room) render();
    } catch (_) { /* the briefing falls back to prose; playing still works */ }
  }

  async function reattach(code) {
    if (!code) return;
    try {
      const payload = await api('/api/v1/duel/rooms/' + encodeURIComponent(code));
      if (payload.room) {
        apply(payload.room);
        openStream(payload.room.code);
        return;
      }
    } catch (_) { /* a room that expired is simply gone */ }
    remember('');
    render();
  }

  async function botMatch() {
    if (busy) return;
    setBusy(true);
    dismissed = false;
    try {
      const made = await call('/api/v1/duel/rooms');
      if (!made.room) throw new Error('no room');
      const started = await call('/api/v1/duel/rooms/' + encodeURIComponent(made.room.code) + '/bot');
      apply(started.room || made.room);
      openStream((started.room || made.room).code);
      sfx('duelOpen');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function createRoom() {
    if (busy) return;
    setBusy(true);
    dismissed = false;
    try {
      const made = await call('/api/v1/duel/rooms');
      if (made.room) {
        apply(made.room);
        openStream(made.room.code);
        sfx('duelOpen');
      }
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function joinRoom() {
    if (busy) return;
    const input = on('duel-code');
    const code = String((input && input.value) || '').trim().toUpperCase();
    if (code.length !== 4) { tell('A room code is four characters.'); return; }
    setBusy(true);
    dismissed = false;
    try {
      const joined = await call('/api/v1/duel/rooms/' + encodeURIComponent(code) + '/join');
      apply(joined.room);
      openStream(code);
      sfx('duelJoin');
      if (input) input.value = '';
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function leaveRoom() {
    if (!room) return;
    const code = room.code;
    if (busy) return;
    setBusy(true);
    try { await call('/api/v1/duel/rooms/' + encodeURIComponent(code) + '/leave'); } catch (_) { /* gone is fine */ }
    remember('');
    room = null;
    shown = null;
    shownN = 0;
    queue = [];
    performing = false;
    runToken += 1;
    overSound = false;
    dismissed = false;
    closeStream();
    hideReveal();
    clearFx();
    render();
    setBusy(false);
  }

  async function play(index) {
    if (!room || busy || performing || !room.your_turn || room.over) return;
    setBusy(true);
    try {
      const out = await call('/api/v1/duel/rooms/' + encodeURIComponent(room.code) + '/play', { card: index });
      if (out.room) apply(out.room);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function pass() {
    if (!room || busy || performing || !room.your_turn || room.over) return;
    setBusy(true);
    try {
      const out = await call('/api/v1/duel/rooms/' + encodeURIComponent(room.code) + '/pass');
      if (out.room) apply(out.room);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function dismissOver() {
    dismissed = true;
    render();
  }

  async function copyInvite() {
    if (!room) return;
    const text = 'Packet Duel room ' + room.code + ' — open the NOC console, Arcade, Packet Duel, and join with that code.';
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (_) {
      const area = node('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      area.remove();
    }
    tell(ok ? 'Invite copied' : 'Copy failed — the code is ' + room.code);
  }

  function exitFullscreen() {
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const panel = on('duel-panel');
    if (panel) panel.classList.remove('arcade-immersive');
    if (window.Arcade && typeof Arcade.syncFullscreen === 'function') Arcade.syncFullscreen();
  }

  // ---------------------------------------------------------------- animation

  function callout(text, tone) {
    const box = on('duel-callout');
    const label = on('duel-callout-text');
    if (!box || !label) return;
    label.textContent = text;
    box.dataset.tone = tone || 'you';
    box.hidden = false;
    box.classList.remove('show');
    // Force the animation to restart when two callouts land close together.
    void box.offsetWidth;
    box.classList.add('show');
    if (calloutTimer) clearTimeout(calloutTimer);
    calloutTimer = setTimeout(() => {
      box.classList.remove('show');
      box.hidden = true;
    }, 1500);
  }

  function hit(side, amount) {
    const fighter = on('duel-' + side);
    const delta = on('duel-' + side + '-delta');
    if (fighter) {
      fighter.classList.remove('hit');
      void fighter.offsetWidth;
      fighter.classList.add('hit');
      setTimeout(() => fighter.classList.remove('hit'), 520);
    }
    if (side === 'them' && amount >= 4) {
      const portrait = on('duel-them-portrait');
      if (portrait) {
        portrait.classList.remove('reeling');
        void portrait.offsetWidth;
        portrait.classList.add('reeling');
        setTimeout(() => portrait.classList.remove('reeling'), 700);
      }
    }
    if (delta) {
      delta.textContent = '−' + Math.max(0, Math.round(amount));
      delta.classList.remove('show');
      void delta.offsetWidth;
      delta.classList.add('show');
    }
  }

  function shieldPop(side) {
    const tag = on('duel-' + side + '-shield');
    if (!tag) return;
    tag.classList.remove('pop');
    void tag.offsetWidth;
    tag.classList.add('pop');
  }

  // ------------------------------------------------------------ table effects
  // Effects are decoration only: the room already resolved the play, and the numbers painted at
  // the end of each effect are the room's own. A missed animation loses a flourish, never a value.

  function arenaRect() {
    const arena = on('duel-arena');
    return arena ? arena.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  }

  function rectOf(el) {
    if (!el) return null;
    const base = arenaRect();
    const box = el.getBoundingClientRect();
    return {
      x: box.left - base.left, y: box.top - base.top, w: box.width, h: box.height,
      cx: box.left - base.left + box.width / 2, cy: box.top - base.top + box.height / 2,
    };
  }

  function fxLayer() { return on('duel-fx'); }

  function removeLater(el, ms) { setTimeout(() => el.remove(), ms); }

  function sourcePoint(side, rect) {
    return side === 'them'
      ? { x: rect.cx, y: rect.y + rect.h * 0.3 }
      : { x: rect.cx, y: rect.y + rect.h * 0.3 };
  }

  function targetPoint(rect) {
    return { x: rect.cx, y: rect.y + rect.h * 0.42 };
  }

  function shot(card, from, to, delay) {
    const host = fxLayer();
    const src = rectOf(on('duel-' + from));
    const dst = rectOf(on('duel-' + to));
    if (!host || !src || !dst) return Promise.resolve();
    const a = sourcePoint(from, src);
    const b = targetPoint(dst);
    const el = node('span', 'duel-shot duel-shot-' + card.id);
    el.style.left = a.x + 'px';
    el.style.top = a.y + 'px';
    host.append(el);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const duration = card.id === 'ping' ? 240 : card.id === 'flood' ? 500 : 400;
    const lift = card.id === 'flood' ? -28 : card.id === 'ack' ? -10 : 0;
    const anim = el.animate([
      { transform: 'translate(-50%, -50%) translate(0, 0) scale(0.4)', opacity: 0 },
      { transform: 'translate(-50%, -50%) translate(' + (dx * 0.18) + 'px, ' + (dy * 0.18 + lift) + 'px) scale(1.05)', opacity: 1, offset: 0.25 },
      { transform: 'translate(-50%, -50%) translate(' + (dx * 0.82) + 'px, ' + (dy * 0.82 + lift * 0.4) + 'px) scale(0.92)', opacity: 1, offset: 0.82 },
      { transform: 'translate(-50%, -50%) translate(' + dx + 'px, ' + dy + 'px) scale(1.5)', opacity: 0 },
    ], { duration, delay: delay || 0, easing: 'cubic-bezier(0.3, 0.1, 0.3, 1)', fill: 'forwards' });
    return anim.finished.then(() => el.remove()).catch(() => el.remove());
  }

  function beam(card, from, to) {
    const host = fxLayer();
    const src = rectOf(on('duel-' + from));
    const dst = rectOf(on('duel-' + to));
    if (!host || !src || !dst) return Promise.resolve();
    const a = sourcePoint(from, src);
    const b = targetPoint(dst);
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
    const el = node('span', 'duel-beam');
    el.style.left = a.x + 'px';
    el.style.top = a.y + 'px';
    el.style.width = length + 'px';
    el.style.transform = 'rotate(' + angle + 'deg)';
    host.append(el);
    const anim = el.animate([
      { opacity: 0, transform: 'rotate(' + angle + 'deg) scaleX(0)' },
      { opacity: 1, transform: 'rotate(' + angle + 'deg) scaleX(1)', offset: 0.18 },
      { opacity: 1, transform: 'rotate(' + angle + 'deg) scaleX(1)', offset: 0.7 },
      { opacity: 0, transform: 'rotate(' + angle + 'deg) scaleX(1)' },
    ], { duration: 460, easing: 'ease-out', fill: 'forwards' });
    return anim.finished.then(() => el.remove()).catch(() => el.remove());
  }

  function swirl(from) {
    const host = fxLayer();
    const src = rectOf(on('duel-' + from));
    if (!host || !src) return;
    const el = node('span', 'duel-swirl');
    el.style.left = src.cx + 'px';
    el.style.top = src.cy + 'px';
    for (let i = 0; i < 4; i += 1) {
      const card = node('img', 'duel-swirl-card');
      card.src = 'art/cardback.webp';
      card.alt = '';
      card.style.animationDelay = i * 70 + 'ms';
      el.append(card);
    }
    host.append(el);
    removeLater(el, 900);
  }

  function burstAt(side, card, self) {
    const host = fxLayer();
    const box = rectOf(on('duel-' + side));
    if (!host || !box) return;
    const el = node('span', 'duel-burst' + (self ? ' self' : ''));
    el.dataset.card = card ? card.id : 'ack';
    el.style.left = box.cx + 'px';
    el.style.top = (box.y + box.h * 0.38) + 'px';
    host.append(el);
    const peak = self ? 0.5 : 0.92;
    el.animate([
      { transform: 'translate(-50%, -50%) scale(0.25) rotate(-8deg)', opacity: 0 },
      { transform: 'translate(-50%, -50%) scale(1.02) rotate(2deg)', opacity: peak, offset: 0.35 },
      { transform: 'translate(-50%, -50%) scale(1.22) rotate(6deg)', opacity: 0 },
    ], { duration: 560, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'forwards' });
    removeLater(el, 620);
    flashArena(card);
  }

  function flashArena(card) {
    const arena = on('duel-arena');
    if (!arena) return;
    arena.classList.remove('fx-flash', 'fx-flash-trace', 'fx-flash-flood', 'fx-flash-nak');
    void arena.offsetWidth;
    arena.classList.add('fx-flash');
    if (card && ['trace', 'flood', 'nak'].includes(card.id)) arena.classList.add('fx-flash-' + card.id);
    setTimeout(() => arena.classList.remove('fx-flash', 'fx-flash-trace', 'fx-flash-flood', 'fx-flash-nak'), 420);
  }

  function shieldRing(side) {
    const host = fxLayer();
    const box = rectOf(on('duel-' + side));
    if (!host || !box) return;
    const el = node('span', 'duel-shield-ring');
    el.style.left = box.cx + 'px';
    el.style.top = (box.y + box.h * 0.4) + 'px';
    el.style.width = Math.max(120, box.w * 0.8) + 'px';
    el.style.height = Math.max(120, box.w * 0.8) + 'px';
    host.append(el);
    el.animate([
      { transform: 'translate(-50%, -50%) scale(0.55)', opacity: 0 },
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 0.9, offset: 0.3 },
      { transform: 'translate(-50%, -50%) scale(1.22)', opacity: 0 },
    ], { duration: 650, easing: 'ease-out', fill: 'forwards' });
    removeLater(el, 700);
  }

  function chipAt(side, text, tone) {
    const host = fxLayer();
    const box = rectOf(on('duel-' + side));
    if (!host || !box) return;
    const el = node('span', 'duel-blocked ' + (tone || 'block'), text);
    el.style.left = box.cx + 'px';
    el.style.top = (box.y + box.h * (tone === 'gain' ? 0.28 : 0.5)) + 'px';
    host.append(el);
    el.animate([
      { transform: 'translate(-50%, 6px)', opacity: 0 },
      { transform: 'translate(-50%, -4px)', opacity: 1, offset: 0.25 },
      { transform: 'translate(-50%, -22px)', opacity: 0 },
    ], { duration: 900, easing: 'ease-out', fill: 'forwards' });
    removeLater(el, 950);
  }

  function reveal(card, mine, quick) {
    const box = on('duel-reveal');
    if (!box) return Promise.resolve();
    box.hidden = false;
    box.dataset.side = mine ? 'you' : 'them';
    box.dataset.card = card.id;
    box.classList.remove('show', 'flipped');
    const art = on('duel-reveal-art');
    if (art) { art.src = safeCardArt(card.id); art.alt = card.name; }
    on('duel-reveal-name').textContent = card.name;
    on('duel-reveal-cost').textContent = String(card.cost);
    const text = on('duel-reveal-text');
    if (text) text.textContent = card.text;
    let label = 'You play';
    if (!mine) {
      const seat = room && room.seats ? room.seats[room.you === 'host' ? 'guest' : 'host'] : null;
      label = room && room.bot ? 'Router bot plays' : ((seat && seat.handle) || 'Opponent') + ' plays';
    }
    on('duel-reveal-label').textContent = label;
    void box.offsetWidth;
    box.classList.add('show');
    if (mine) {
      box.classList.add('flipped');
      return sleep(quick ? 170 : 300);
    }
    // Let the back sit on the table long enough to read as the bot's hidden pick, then flip.
    return sleep(quick ? 170 : 480).then(() => {
      box.classList.add('flipped');
      return sleep(quick ? 260 : 440);
    });
  }

  function hideReveal() {
    const box = on('duel-reveal');
    if (!box || box.hidden) return;
    box.classList.remove('show');
    setTimeout(() => { if (!box.classList.contains('show')) box.hidden = true; }, 200);
  }

  function thoughtText(turn) {
    return THOUGHTS[Math.max(0, turn) % THOUGHTS.length];
  }

  function soundFor(card) {
    if (!card) return 'duelCard';
    const map = {
      ack: 'duelAck', nak: 'duelNak', throttle: 'duelShield', reroute: 'duelReroute',
      ping: 'duelPing', flood: 'duelFlood', trace: 'duelTrace',
    };
    return map[card.id] || 'duelCard';
  }

  function fxKind(card) {
    if (!card) return 'dart';
    if (card.id === 'throttle') return 'guard';
    if (card.id === 'reroute') return 'swirl';
    if (card.id === 'trace') return 'beam';
    return 'dart';
  }

  function applyLineToShown(line) {
    if (!shown) return;
    const from = line.side === 'you' ? 'you' : 'them';
    const to = from === 'you' ? 'them' : 'you';
    const next = Object.assign({}, shown, {
      link: Object.assign({}, shown.link),
      shield: Object.assign({}, shown.shield),
      hand_count: Object.assign({}, shown.hand_count),
      log: (shown.log || []).concat([line]).slice(-14),
    });
    next.link[to] = Math.max(0, next.link[to] - (line.dealt || 0));
    next.shield[to] = Math.max(0, next.shield[to] - (line.blocked || 0));
    next.shield[from] = Math.max(0, next.shield[from] + (line.gained || 0));
    next.link[from] = Math.max(0, next.link[from] - (line.self || 0));
    if (next.hand_count) next.hand_count[from] = Math.max(0, next.hand_count[from] - 1);
    if (from === 'you' && Array.isArray(shown.hand)) {
      next.hand = shown.hand.slice();
      const at = next.hand.findIndex((card) => card.id === line.card);
      if (at >= 0) next.hand.splice(at, 1);
      next.energy = Math.max(0, (shown.energy || 0) - (line.cost || 0));
    }
    shown = next;
  }

  async function performAction(line, token, quick) {
    const card = cardById(line.card);
    if (!card) return;
    const mine = line.side === 'you';
    const from = mine ? 'you' : 'them';
    const to = mine ? 'them' : 'you';
    const thought = on('duel-thought');
    if (thought) thought.hidden = true;
    const portrait = on('duel-them-portrait');
    if (portrait) portrait.classList.remove('thinking');
    if (mine) {
      const inHand = document.querySelector('#duel-hand .duel-card[data-card="' + card.id + '"]');
      if (inHand) inHand.classList.add('in-flight');
    }

    callout(mine ? card.name + ' // SENT' : opponentLabel() + ' // ' + card.name, mine ? 'you' : 'them');
    if (!mine) {
      sfx('duelBotThink');
      await sleep(quick ? 90 : 260);
    } else {
      await sleep(quick ? 60 : 100);
    }
    if (token !== runToken) return;

    await reveal(card, mine, quick);
    if (token !== runToken) return;
    hideReveal();
    await sleep(quick ? 120 : 240);
    if (token !== runToken) return;

    const kind = fxKind(card);
    if (kind === 'guard') {
      sfx('duelShield');
      shieldRing(from);
      shieldPop(from);
      await sleep(260);
    } else if (kind === 'swirl') {
      sfx('duelReroute');
      swirl(from);
      await sleep(300);
    } else {
      sfx(soundFor(card));
      if (kind === 'beam') await beam(card, from, to);
      else if (card.id === 'flood') await Promise.all([shot(card, from, to, 0), shot(card, from, to, 120)]);
      else await shot(card, from, to);
    }
    if (token !== runToken) return;

    if (line.blocked > 0) {
      chipAt(to, 'shield −' + Math.round(line.blocked), 'block');
      shieldPop(to);
    }
    if (line.pierced) chipAt(to, 'shield pierced', 'pierce');
    if (line.gained > 0) chipAt(from, '+' + line.gained + ' shield', 'gain');
    if (line.dealt > 0) {
      hit(to, line.dealt);
      burstAt(to, card);
      sfx(mine ? 'duelHit' : 'duelHurt');
    }
    if (line.self > 0) {
      hit(from, line.self);
      burstAt(from, card, true);
    }
    if (!line.dealt && !line.self && line.gained > 0) {
      burstAt(from, card);
      shieldPop(from);
    }
    applyLineToShown(line);
    render();
    await sleep(quick ? 220 : 360);
    if (token !== runToken) return;
    hideReveal();
  }

  async function drain() {
    if (performing) return;
    performing = true;
    const token = ++runToken;
    renderHand(shown || room);
    try {
      while (queue.length && token === runToken && room) {
        const line = queue.shift();
        await performAction(line, token, queue.length > 0);
      }
    } finally {
      if (token === runToken) {
        performing = false;
        queue = [];
        shown = room;
        hideReveal();
        render();
        maybeOverSound();
      }
    }
  }

  // ---------------------------------------------------------------- render

  function botFace(view) {
    if (!view || !view.link) return 'art/bot.webp';
    if (view.over) {
      if (view.winner === 'you') return 'art/bot-hurt.webp';
      if (view.winner === 'them') return 'art/bot-win.webp';
      return 'art/bot.webp';
    }
    return view.link.them <= 6 ? 'art/bot-hurt.webp' : 'art/bot.webp';
  }

  function renderBotTurn(view, live) {
    // Bot or human: while the far side is choosing, the table says who it is waiting on.
    const thinking = Boolean(live && !view.over && !view.your_turn && !performing);
    const thought = on('duel-thought');
    if (thought) {
      thought.hidden = !thinking;
      if (thinking && view.turn !== thinkingTurn) {
        thinkingTurn = view.turn;
        const label = on('duel-thought-text');
        const seat = view.seats ? view.seats[view.you === 'host' ? 'guest' : 'host'] : null;
        if (label) label.textContent = view.bot ? thoughtText(view.turn) : 'waiting on ' + ((seat && seat.handle) || 'opponent');
      }
    }
    const portrait = on('duel-them-portrait');
    if (portrait) portrait.classList.toggle('thinking', thinking);
    const arena = on('duel-arena');
    if (arena) {
      arena.classList.toggle('duel-them-turn', thinking);
      arena.classList.toggle('duel-you-turn', Boolean(live && view.your_turn && !view.over));
    }
    const face = on('duel-them-img');
    if (face && view.bot) face.src = botFace(view);
  }

  function renderBacks(view) {
    const box = on('duel-them-back');
    if (!box) return;
    const count = Math.max(0, Math.min(3, view.hand_count ? view.hand_count.them : 0));
    if (box.dataset.count === String(count)) return;
    box.dataset.count = String(count);
    box.replaceChildren();
    for (let i = 0; i < count; i += 1) {
      const img = node('img');
      img.src = 'art/cardback.webp';
      img.alt = '';
      box.append(img);
    }
  }

  function render() {
    const panel = on('duel-panel');
    if (!panel) return;
    const view = shown || room;
    const live = view && (view.status === 'live' || view.status === 'over');
    const waiting = view && view.status === 'waiting' && !view.bot;
    const seated = Boolean(view && view.hand);

    panel.classList.toggle('duel-waiting', Boolean(waiting));
    on('duel-lobby').hidden = !waiting;
    on('duel-table').hidden = !live;
    on('duel-leave').hidden = !view;
    on('duel-create').hidden = Boolean(view);
    on('duel-bot').hidden = Boolean(view);
    // A seated host cannot join a second room: the join box is for people with no table yet.
    on('duel-join').hidden = Boolean(view);
    on('duel-you').hidden = !seated;

    const roomLine = on('duel-room');
    if (roomLine) {
      roomLine.replaceChildren();
      const title = view
        ? (view.bot ? 'Packet Duel · router bot' : 'Packet Duel · room ' + view.code)
        : 'Packet Duel';
      const sub = view
        ? (view.status === 'waiting' ? 'Room open — send the code to a colleague.'
          : view.status === 'over' ? 'Match over. The result is on the Hall of Fame.'
            : view.your_turn ? 'Your turn. Play a card, or bank the energy with End turn.'
              : view.bot ? 'Router bot is choosing a card…' : 'Opponent is choosing a card…')
        : 'Duel the router bot now, or open a room and share its four-letter code.';
      roomLine.append(node('strong', null, title), node('span', null, sub));
    }

    if (waiting) {
      on('duel-code-value').textContent = view.code;
      on('duel-code-label').textContent = 'Room open · waiting for a second player';
      const note = on('duel-lobby-note');
      if (note) note.textContent = roomsLive ? roomsLive + (roomsLive === 1 ? ' match' : ' matches') + ' live on the hub' : 'Listening for a challenger';
    }

    if (!view) {
      on('duel-over').hidden = true;
      on('duel-log').replaceChildren();
      on('duel-turnline').textContent = 'No match yet.';
      on('duel-hand').replaceChildren();
      const thought = on('duel-thought');
      if (thought) thought.hidden = true;
      return;
    }
    if (!seated && !live) {
      on('duel-over').hidden = true;
      return;
    }

    const themSeat = view.seats ? view.seats[view.you === 'host' ? 'guest' : 'host'] : null;
    const mySeat = view.seats ? view.seats[view.you] : null;
    const frozen = view.status === 'over' || view.over;
    const themName = view.bot ? 'Router bot' : (themSeat && themSeat.handle ? themSeat.handle : 'Opponent');
    const myName = mySeat && mySeat.handle ? mySeat.handle : 'You';

    on('duel-them-name').textContent = themName;
    on('duel-you-name').textContent = myName;
    on('duel-them-initials').textContent = view.bot ? 'RB' : initials(themName);
    on('duel-you-initials').textContent = initials(myName);
    const themPortrait = on('duel-them-portrait');
    if (themPortrait) themPortrait.classList.toggle('bot', Boolean(view.bot));

    const themLink = Math.max(0, view.link ? view.link.them : 20);
    const youLink = Math.max(0, view.link ? view.link.you : 20);
    on('duel-them-link').textContent = String(themLink);
    on('duel-you-link').textContent = String(youLink);
    on('duel-them-link-fill').style.width = Math.max(0, Math.min(100, (themLink / 20) * 100)) + '%';
    on('duel-you-link-fill').style.width = Math.max(0, Math.min(100, (youLink / 20) * 100)) + '%';
    on('duel-them-link').parentElement.dataset.tone = themLink <= 6 ? 'bad' : themLink <= 12 ? 'warn' : 'ok';
    on('duel-you-link').parentElement.dataset.tone = youLink <= 6 ? 'bad' : youLink <= 12 ? 'warn' : 'ok';

    const themShield = view.shield ? view.shield.them : 0;
    const youShield = view.shield ? view.shield.you : 0;
    on('duel-them-shield').textContent = themShield + ' shield';
    on('duel-you-shield').textContent = youShield + ' shield';
    on('duel-them-shield').classList.toggle('on', themShield > 0);
    on('duel-you-shield').classList.toggle('on', youShield > 0);
    on('duel-them-hand').textContent = view.hand_count ? view.hand_count.them + ' in hand' : '—';
    on('duel-you-hand').textContent = view.hand_count ? view.hand_count.you + ' in hand' : '—';
    renderBacks(view);
    renderBotTurn(view, live);

    if (seated) {
      renderEnergy(view.energy || 0);
      on('duel-turnline').textContent = frozen
        ? 'Match over · ' + (view.points ? view.points.you : 0) + ' link points'
        : view.your_turn
          ? 'Your turn · turn ' + view.turn + ' of ' + view.turn_limit + ' · ' + (view.points ? view.points.you : 0) + ' pts'
          : (view.bot ? "Router bot's turn" : "Opponent's turn") + ' · turn ' + view.turn + ' of ' + view.turn_limit + ' · ' + (view.points ? view.points.you : 0) + ' pts';
      on('duel-turnline').dataset.tone = frozen ? 'over' : view.your_turn ? 'you' : 'them';
    }

    renderLog(view.log || []);
    renderHand(view);
    on('duel-pass').hidden = !seated || !view.your_turn || frozen || performing;

    const over = on('duel-over');
    const result = view.over ? (view.winner === 'you' ? 'win' : view.winner === 'draw' ? 'draw' : 'loss') : '';
    over.dataset.result = result;
    over.hidden = !view.over || dismissed;
    if (view.over) {
      on('duel-over-eyebrow').textContent = result === 'win' ? 'LINK HELD' : result === 'draw' ? 'DEAD HEAT' : 'LINK DROPPED';
      on('duel-over-title').textContent = result === 'win' ? 'You held the link'
        : result === 'draw' ? 'Both sides held' : 'The far side took your link';
      on('duel-over-text').textContent = 'Final link ' + youLink + ' to ' + themLink + '. '
        + (view.bot ? 'The ladder records the result — and the bot will remember this.' : 'The ladder records the result. Nobody sees the board but the two of you.');
      const stats = on('duel-over-stats');
      stats.replaceChildren(
        stat('Link points', view.points ? view.points.you : 0),
        stat('Turns', view.turn + ' / ' + view.turn_limit),
        stat('Left standing', youLink + ' / 20'),
      );
      on('duel-again').hidden = !view.bot;
      on('duel-again').textContent = result === 'loss' ? 'Rematch the bot' : 'Run it back';
    }
  }

  function stat(label, value) {
    const box = node('span', 'duel-stat');
    box.append(node('b', null, String(value)), node('span', null, label));
    return box;
  }

  function renderEnergy(energy) {
    const box = on('duel-energy');
    box.replaceChildren();
    for (let i = 0; i < 3; i += 1) {
      box.append(node('span', 'duel-pip' + (i < energy ? ' on' : '')));
    }
    box.append(node('span', 'duel-energy-label', energy + ' energy'));
  }

  function renderLog(lines) {
    const list = on('duel-log');
    list.replaceChildren();
    if (!lines.length) {
      list.append(node('li', 'duel-log-line system', 'Waiting for the first packet…'));
      return;
    }
    for (const line of lines.slice(-10)) {
      const kind = line.kind === 'banter' ? ' banter' : line.kind === 'system' ? ' system' : '';
      const item = node('li', 'duel-log-line ' + (line.side || 'system') + kind, line.text);
      if (line.card) item.dataset.card = line.card;
      list.append(item);
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderHand(snapshot) {
    const hand = on('duel-hand');
    if (!hand) return;
    const view = snapshot || shown || room;
    hand.replaceChildren();
    if (!view || !view.hand) return;
    view.hand.forEach((card, index) => {
      const playable = view.your_turn && !view.over && card.cost <= view.energy;
      const button = node('button', 'duel-card' + (playable ? ' playable' : ' spent'));
      button.type = 'button';
      button.dataset.card = card.id;
      button.disabled = busy || performing || !playable;
      button.setAttribute('aria-label', card.name + ', ' + card.cost + ' energy. ' + card.text
        + (card.flavor ? ' ' + card.flavor : ''));
      const art = node('span', 'duel-card-art');
      const src = safeCardArt(card.id);
      if (src) {
        const img = node('img');
        img.src = src;
        img.alt = '';
        img.draggable = false;
        img.decoding = 'async';
        art.append(img);
      }
      art.append(node('span', 'duel-card-name', card.name), node('span', 'duel-card-cost', String(card.cost)));
      button.append(art, node('span', 'duel-card-text', card.text));
      if (card.flavor) button.append(node('span', 'duel-card-flavor', card.flavor));
      button.addEventListener('click', () => play(index));
      hand.append(button);
    });
    if (!room.hand.length) hand.append(node('p', 'muted small', 'No cards in hand. End the turn to draw again.'));
  }

  function bind() {
    if (bound) return;
    bound = true;
    on('duel-bot').addEventListener('click', botMatch);
    on('duel-lobby-bot').addEventListener('click', botMatch);
    on('duel-create').addEventListener('click', createRoom);
    on('duel-join').addEventListener('submit', (event) => { event.preventDefault(); joinRoom(); });
    on('duel-leave').addEventListener('click', leaveRoom);
    on('duel-pass').addEventListener('click', pass);
    on('duel-copy').addEventListener('click', copyInvite);
    on('duel-dismiss').addEventListener('click', dismissOver);
    on('duel-again').addEventListener('click', botMatch);
    on('duel-exit').addEventListener('click', exitFullscreen);
  }

  window.Duel = {
    /** Called once when the arcade view opens, with the page's own api() and toast(). */
    start(apiCall, notifyFn) {
      api = apiCall;
      notify = notifyFn;
      if (!on('duel-panel')) return;
      bind();
      loadCards();
    },

    /** The duel tab is in front: show the table and pick the stream back up. */
    show() {
      if (!on('duel-panel')) return;
      on('duel-panel').hidden = false;
      on('arcade-screen').hidden = true;
      if (room && !stream) openStream(room.code);
      else if (!room && savedCode()) reattach(savedCode());
      render();
    },

    /** Another game is in front: keep the room, drop the stream so a tab does not stay awake. */
    hide() {
      if (on('duel-panel')) on('duel-panel').hidden = true;
      closeStream();
    },

    /** The arcade view is closed entirely. A live room is left for you to come back to. */
    stop() {
      closeStream();
    },

    glossary() { return cardList(); },
  };
}());
