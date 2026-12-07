/* Packet Duel, in the browser: a table for a match the hub already owns.
 *
 * This file never decides anything. It sends "play index 2" and draws the room the hub sends back, so
 * a hand is only ever the one the hub puts in this seat's view. The match lives over one SSE stream per
 * room; the card list in the briefing comes from the hub too, so the how-to cannot drift from the rules.
 */
(function () {
  'use strict';

  const STORAGE = 'noc.duel.room';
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
  let stream = null;
  let busy = false;
  let cards = [];
  let dismissed = false;

  const $ = (id) => document.getElementById(id);
  const on = (id) => $(id);

  function node(tag, cls, text) {
    const out = document.createElement(tag);
    if (cls) out.className = cls;
    if (text !== undefined && text !== null) out.textContent = String(text);
    return out;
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
    room = view || null;
    if (room && room.code) remember(room.code);
    render();
  }

  function fail(err) {
    const code = err && err.payload && err.payload.error;
    tell((code && ERRORS[code]) || ('That did not work: ' + (err && err.message ? err.message : 'unknown error')));
  }

  function setBusy(value) {
    busy = value;
    for (const button of document.querySelectorAll('#duel-panel button')) {
      if (button.id === 'duel-dismiss') continue;
      button.disabled = value;
    }
    if (!value) renderHand();
  }

  // ---------------------------------------------------------------- actions

  async function loadCards() {
    try {
      const payload = await api('/api/v1/duel');
      cards = Array.isArray(payload.cards) ? payload.cards : [];
      window.dispatchEvent(new CustomEvent('noc-duel-cards', { detail: cards }));
      if (room) renderHand();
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
    dismissed = false;
    closeStream();
    render();
    setBusy(false);
  }

  async function play(index) {
    if (!room || busy || !room.your_turn) return;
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
    if (!room || busy || !room.your_turn) return;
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

  // ---------------------------------------------------------------- render

  function render() {
    if (!on('duel-panel')) return;
    const live = room && room.status !== 'waiting';
    const you = room && room.hand ? room : null;
    on('duel-table').hidden = !live;
    on('duel-you').hidden = !you;
    on('duel-leave').hidden = !room;
    on('duel-create').hidden = Boolean(room && room.status === 'waiting');
    on('duel-bot').hidden = Boolean(room);
    on('duel-join').hidden = Boolean(room && room.status !== 'waiting');
    on('duel-code-box').hidden = !room || room.bot || room.status !== 'waiting';

    const roomLine = on('duel-room');
    if (roomLine) {
      roomLine.replaceChildren();
      const title = node('strong', null, room ? (room.bot ? 'Packet Duel · router bot' : 'Packet Duel · room ' + room.code) : 'Packet Duel');
      const sub = node('span', null, room
        ? (room.status === 'waiting' ? 'Waiting for an opponent — share the room code.'
          : room.status === 'over' ? 'Match over. Leave when you have seen enough.'
            : room.your_turn ? 'Your turn. Play a card, or end the turn with energy left.' : 'Opponent is answering…')
        : 'Play the router bot, or open a room and share its four-letter code.');
      roomLine.append(title, sub);
    }

    if (room && room.status === 'waiting' && !room.bot) {
      on('duel-code-value').textContent = room.code;
    }
    if (!room) {
      on('duel-over').hidden = true;
      on('duel-log').replaceChildren();
      on('duel-turnline').textContent = 'No match yet.';
      return;
    }

    const them = room.seats && room.seats.guest ? room.seats.guest.handle
      : room.seats && room.seats.host ? room.seats.host.handle : 'Opponent';
    on('duel-them-name').textContent = room.bot ? 'Router bot' : them;
    on('duel-them-link').textContent = String(room.link ? room.link.them : 20);
    on('duel-them-shield').textContent = (room.shield ? room.shield.them : 0) + ' shield';
    on('duel-them-hand').textContent = room.hand_count ? room.hand_count.them + ' cards' : '—';
    on('duel-them-link-fill').style.width = Math.max(0, Math.min(100, ((room.link ? room.link.them : 20) / 20) * 100)) + '%';

    if (you) {
      on('duel-you-link').textContent = String(room.link.you);
      on('duel-you-shield').textContent = room.shield.you + ' shield';
      on('duel-you-link-fill').style.width = Math.max(0, Math.min(100, (room.link.you / 20) * 100)) + '%';
      renderEnergy(room.energy || 0);
    }

    on('duel-turnline').textContent = room.over
      ? (room.winner === 'you' ? 'You held the link.' : room.winner === 'draw' ? 'Both links held — a draw.' : 'Your link dropped.')
      : room.your_turn ? 'Your turn · turn ' + room.turn + ' of ' + room.turn_limit
        : 'Opponent is answering · turn ' + room.turn + ' of ' + room.turn_limit;
    on('duel-turnline').dataset.tone = room.over ? 'over' : room.your_turn ? 'you' : 'them';

    renderLog(room.log || []);
    renderHand();
    on('duel-pass').hidden = !you || !room.your_turn || room.over;

    const over = on('duel-over');
    over.hidden = !room.over || dismissed;
    if (room.over) {
      on('duel-over-eyebrow').textContent = room.winner === 'you' ? 'LINK HELD' : room.winner === 'draw' ? 'DEAD HEAT' : 'LINK DROPPED';
      on('duel-over-title').textContent = room.winner === 'you' ? 'You held the link' : room.winner === 'draw' ? 'Both sides held' : 'The far side flooded you';
      on('duel-over-text').textContent = 'Final link ' + room.link.you + ' to ' + room.link.them
        + ' · ' + room.points.you + ' link points. ';
      on('duel-over-text').append(room.bot
        ? 'The ladder records the result; a bot match also sets your best run.'
        : 'The ladder records the result. Nobody sees the board but the two of you.');
      on('duel-again').hidden = !room.bot;
      on('duel-again').textContent = 'Play the bot again';
    }
  }

  function renderEnergy(energy) {
    const box = on('duel-energy');
    box.replaceChildren();
    for (let i = 0; i < 3; i += 1) {
      box.append(node('span', 'duel-pip' + (i < energy ? ' on' : '')));
    }
    box.append(node('span', 'muted small', energy + ' energy'));
  }

  function renderLog(lines) {
    const list = on('duel-log');
    list.replaceChildren();
    if (!lines.length) {
      list.append(node('li', 'duel-log-line system', 'Waiting for the first packet…'));
      return;
    }
    for (const line of lines.slice(-8)) {
      list.append(node('li', 'duel-log-line ' + (line.side || 'system'), line.text));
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
      const button = node('button', 'duel-card' + (playable ? '' : ' spent'));
      button.type = 'button';
      button.disabled = busy || !playable;
      button.setAttribute('aria-label', card.name + ', ' + card.cost + ' energy. ' + card.text);
      const head = node('span', 'duel-card-head');
      head.append(node('span', 'duel-card-name', card.name), node('span', 'duel-card-cost', String(card.cost)));
      button.append(head, node('span', 'duel-card-text', card.text));
      button.addEventListener('click', () => play(index));
      hand.append(button);
    });
    if (!room.hand.length) hand.append(node('p', 'muted small', 'No cards in hand. End the turn to draw again.'));
  }

  function bind() {
    if (bound) return;
    bound = true;
    on('duel-bot').addEventListener('click', botMatch);
    on('duel-create').addEventListener('click', createRoom);
    on('duel-join').addEventListener('submit', (event) => { event.preventDefault(); joinRoom(); });
    on('duel-leave').addEventListener('click', leaveRoom);
    on('duel-pass').addEventListener('click', pass);
    on('duel-copy').addEventListener('click', copyInvite);
    on('duel-dismiss').addEventListener('click', dismissOver);
    on('duel-again').addEventListener('click', botMatch);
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
