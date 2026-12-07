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
  let previous = null;
  let roomsLive = 0;
  let stream = null;
  let busy = false;
  let cards = [];
  let dismissed = false;
  let calloutTimer = null;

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

  function apply(view) {
    const before = previous;
    room = view || null;
    previous = room;
    if (room && room.code) remember(room.code);
    render();
    if (room) animate(before, room);
  }

  function fail(err) {
    const code = err && err.payload && err.payload.error;
    tell((code && ERRORS[code]) || ('That did not work: ' + (err && err.message ? err.message : 'unknown error')));
  }

  function setBusy(value) {
    busy = value;
    for (const button of document.querySelectorAll('#duel-panel button')) {
      if (button.id === 'duel-dismiss' || button.id === 'duel-exit') continue;
      button.disabled = value;
    }
    if (!value) renderHand();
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
    previous = null;
    dismissed = false;
    closeStream();
    render();
    setBusy(false);
  }

  async function play(index) {
    if (!room || busy || !room.your_turn || room.over) return;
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
    if (!room || busy || !room.your_turn || room.over) return;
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

  function packet(fromYou, blocked) {
    const host = on('duel-packets');
    if (!host) return;
    const dot = node('span', 'duel-packet' + (fromYou ? '' : ' incoming') + (blocked ? ' blocked' : ''));
    host.append(dot);
    setTimeout(() => dot.remove(), 700);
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

  function animate(before, next) {
    // A lobby view has no link at all, so joining or seating the bot starts the show rather than
    // diffing against numbers that are not there yet.
    if (!before || before.code !== next.code || !before.link) {
      if (next.status === 'live' && !next.over) callout('LINK ESTABLISHED', 'you');
      return;
    }
    if (next.over && !before.over) {
      sfx(next.winner === 'you' ? 'duelWin' : next.winner === 'draw' ? 'duelTurn' : 'duelLose');
      return;
    }
    if (next.status !== 'live' || next.over) return;

    if (next.turn !== before.turn) {
      callout(next.your_turn ? 'YOUR TURN' : (next.bot ? 'ROUTER BOT ANSWERS' : 'THEY ANSWER'), next.your_turn ? 'you' : 'them');
      sfx('duelTurn');
    }

    const themLost = Math.max(0, (before.link.them || 0) - (next.link.them || 0));
    const youLost = Math.max(0, (before.link.you || 0) - (next.link.you || 0));
    if (themLost > 0) {
      packet(true);
      hit('them', themLost);
      sfx('duelHit');
    }
    if (youLost > 0) {
      packet(false);
      hit('you', youLost);
      sfx('duelHurt');
    }
    if ((next.shield.them || 0) < (before.shield.them || 0)) shieldPop('them');
    if ((next.shield.you || 0) > (before.shield.you || 0)) shieldPop('you');
    if (themLost === 0 && youLost === 0 && (next.shield.you || 0) > (before.shield.you || 0)) sfx('duelShield');

    const seen = new Set((before.log || []).map((line) => line.n + '|' + line.text));
    const mine = (next.log || []).some((line) => !seen.has(line.n + '|' + line.text)
      && line.side === 'you' && line.kind === 'play' && line.text.indexOf(' played ') >= 0);
    if (mine && themLost === 0 && youLost === 0) sfx('duelCard');
  }

  // ---------------------------------------------------------------- render

  function render() {
    const panel = on('duel-panel');
    if (!panel) return;
    const live = room && (room.status === 'live' || room.status === 'over');
    const waiting = room && room.status === 'waiting' && !room.bot;
    const seated = Boolean(room && room.hand);

    panel.classList.toggle('duel-waiting', Boolean(waiting));
    on('duel-lobby').hidden = !waiting;
    on('duel-table').hidden = !live;
    on('duel-leave').hidden = !room;
    on('duel-create').hidden = Boolean(room);
    on('duel-bot').hidden = Boolean(room);
    // A seated host cannot join a second room: the join box is for people with no table yet.
    on('duel-join').hidden = Boolean(room);
    on('duel-you').hidden = !seated;

    const roomLine = on('duel-room');
    if (roomLine) {
      roomLine.replaceChildren();
      const title = room
        ? (room.bot ? 'Packet Duel · router bot' : 'Packet Duel · room ' + room.code)
        : 'Packet Duel';
      const sub = room
        ? (room.status === 'waiting' ? 'Room open — send the code to a colleague.'
          : room.status === 'over' ? 'Match over. The result is on the Hall of Fame.'
            : room.your_turn ? 'Your turn. Play a card, or bank the energy with End turn.'
              : 'Opponent is answering…')
        : 'Duel the router bot now, or open a room and share its four-letter code.';
      roomLine.append(node('strong', null, title), node('span', null, sub));
    }

    if (waiting) {
      on('duel-code-value').textContent = room.code;
      on('duel-code-label').textContent = 'Room open · waiting for a second player';
      const note = on('duel-lobby-note');
      if (note) note.textContent = roomsLive ? roomsLive + (roomsLive === 1 ? ' match' : ' matches') + ' live on the hub' : 'Listening for a challenger';
    }

    if (!room) {
      on('duel-over').hidden = true;
      on('duel-log').replaceChildren();
      on('duel-turnline').textContent = 'No match yet.';
      on('duel-hand').replaceChildren();
      return;
    }
    if (!seated && !live) {
      on('duel-over').hidden = true;
      return;
    }

    const themSeat = room.seats ? room.seats[room.you === 'host' ? 'guest' : 'host'] : null;
    const mySeat = room.seats ? room.seats[room.you] : null;
    const frozen = room.status === 'over' || room.over;
    const themName = room.bot ? 'Router bot' : (themSeat && themSeat.handle ? themSeat.handle : 'Opponent');
    const myName = mySeat && mySeat.handle ? mySeat.handle : 'You';

    on('duel-them-name').textContent = themName;
    on('duel-you-name').textContent = myName;
    on('duel-them-initials').textContent = room.bot ? 'RB' : initials(themName);
    on('duel-you-initials').textContent = initials(myName);
    const themPortrait = on('duel-them-portrait');
    if (themPortrait) themPortrait.classList.toggle('bot', Boolean(room.bot));

    const themLink = Math.max(0, room.link ? room.link.them : 20);
    const youLink = Math.max(0, room.link ? room.link.you : 20);
    on('duel-them-link').textContent = String(themLink);
    on('duel-you-link').textContent = String(youLink);
    on('duel-them-link-fill').style.width = Math.max(0, Math.min(100, (themLink / 20) * 100)) + '%';
    on('duel-you-link-fill').style.width = Math.max(0, Math.min(100, (youLink / 20) * 100)) + '%';
    on('duel-them-link').parentElement.dataset.tone = themLink <= 6 ? 'bad' : themLink <= 12 ? 'warn' : 'ok';
    on('duel-you-link').parentElement.dataset.tone = youLink <= 6 ? 'bad' : youLink <= 12 ? 'warn' : 'ok';

    const themShield = room.shield ? room.shield.them : 0;
    const youShield = room.shield ? room.shield.you : 0;
    on('duel-them-shield').textContent = themShield + ' shield';
    on('duel-you-shield').textContent = youShield + ' shield';
    on('duel-them-shield').classList.toggle('on', themShield > 0);
    on('duel-you-shield').classList.toggle('on', youShield > 0);
    on('duel-them-hand').textContent = room.hand_count ? room.hand_count.them + ' in hand' : '—';
    on('duel-you-hand').textContent = room.hand_count ? room.hand_count.you + ' in hand' : '—';

    if (seated) {
      renderEnergy(room.energy || 0);
      on('duel-turnline').textContent = frozen
        ? 'Match over · ' + (room.points ? room.points.you : 0) + ' link points'
        : room.your_turn
          ? 'Your turn · turn ' + room.turn + ' of ' + room.turn_limit + ' · ' + (room.points ? room.points.you : 0) + ' pts'
          : 'Opponent is answering · turn ' + room.turn + ' of ' + room.turn_limit + ' · ' + (room.points ? room.points.you : 0) + ' pts';
      on('duel-turnline').dataset.tone = frozen ? 'over' : room.your_turn ? 'you' : 'them';
    }

    renderLog(room.log || []);
    renderHand();
    on('duel-pass').hidden = !seated || !room.your_turn || frozen;

    const over = on('duel-over');
    const result = room.over ? (room.winner === 'you' ? 'win' : room.winner === 'draw' ? 'draw' : 'loss') : '';
    over.dataset.result = result;
    over.hidden = !room.over || dismissed;
    if (room.over) {
      on('duel-over-eyebrow').textContent = result === 'win' ? 'LINK HELD' : result === 'draw' ? 'DEAD HEAT' : 'LINK DROPPED';
      on('duel-over-title').textContent = result === 'win' ? 'You held the link'
        : result === 'draw' ? 'Both sides held' : 'The far side took your link';
      on('duel-over-text').textContent = 'Final link ' + youLink + ' to ' + themLink + '. '
        + (room.bot ? 'The ladder records the result — and the bot will remember this.' : 'The ladder records the result. Nobody sees the board but the two of you.');
      const stats = on('duel-over-stats');
      stats.replaceChildren(
        stat('Link points', room.points ? room.points.you : 0),
        stat('Turns', room.turn + ' / ' + room.turn_limit),
        stat('Left standing', youLink + ' / 20'),
      );
      on('duel-again').hidden = !room.bot;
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
      list.append(node('li', 'duel-log-line ' + (line.side || 'system') + kind, line.text));
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderHand() {
    const hand = on('duel-hand');
    if (!hand) return;
    hand.replaceChildren();
    if (!room || !room.hand) return;
    room.hand.forEach((card, index) => {
      const playable = room.your_turn && !room.over && card.cost <= room.energy;
      const button = node('button', 'duel-card' + (playable ? ' playable' : ' spent'));
      button.type = 'button';
      button.dataset.card = card.id;
      button.disabled = busy || !playable;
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
