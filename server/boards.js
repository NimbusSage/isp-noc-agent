'use strict';
/**
 * Collaboration boards.
 *
 * One shared board per incident or project, in the browser, for the people working it: three columns
 * (what we learned, what we suspect, what we do next) and cards anyone with a tech role can add to.
 * Several people edit at once, so every card carries a revision: a write is accepted only if it
 * carries a newer revision than the card holds, and a losing write gets the current card back to
 * redraw with. That is last-write-wins per card, not a CRDT, and it is deliberate: a board is a
 * whiteboard, and the cost of a lost sentence is a sentence, not corrupt state.
 *
 * A board can be handed to an agent as a plan: `planText()` renders it as markdown and the hub writes
 * it into the caller's own pane workspace, so a tech can tell their agent to read the file. The agent
 * never sees the board itself and never another tech's board, which keeps the "no shared model
 * context" rule intact.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLUMNS = [
  { id: 'learned', name: 'What we learned' },
  { id: 'hypothesis', name: 'What we suspect' },
  { id: 'next', name: 'Next step' },
];
// A board is either community (everyone signed in) or restricted to the roles its audience names.
// Departments are roles here: today that is viewer, tech and lead, and a role added to the hub's
// policy becomes an option without this file changing.
const DEFAULT_ROLES = ['viewer', 'tech', 'lead'];
const LEAD = 'lead';
const COLUMN_IDS = new Set(COLUMNS.map((c) => c.id));
const MAX_BOARDS = 200;
const MAX_CARDS = 200;
const TITLE_MAX = 80;
const SITE_MAX = 60;
const TEXT_MAX = 2000;

function clean(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function emptyState() {
  return { version: 1, boards: {} };
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.boards !== 'object' || !parsed.boards) return emptyState();
    return parsed;
  } catch (_) {
    return emptyState();
  }
}

function writeState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** An audience is a list of role ids that exist on this hub; anything else is dropped, not guessed at. */
function normalizeAudience(value, roles) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const out = [];
  for (const entry of list) {
    const id = clean(entry, 20);
    if (roles.includes(id) && !out.includes(id)) out.push(id);
  }
  return out.slice(0, roles.length);
}

function newId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Who may read and write a board. Leads always may; a community board is open to every role. */
function accessFor(board, role, handle) {
  const scope = board.scope === 'restricted' ? 'restricted' : 'community';
  const audience = Array.isArray(board.audience) ? board.audience : [];
  const member = role === LEAD || scope === 'community' || audience.includes(role);
  return {
    scope,
    audience,
    read: member,
    write: member,
    manage: role === LEAD || (!!handle && board.created_by === handle),
  };
}

/** The board as the page wants it: cards in column order, oldest first. */
function publicBoard(board) {
  const cards = Object.values(board.cards || {})
    .filter((card) => card && !card.deleted)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((card) => ({
      id: card.id,
      column: card.column,
      text: card.text,
      author: card.author,
      created_at: card.created_at,
      updated_at: card.updated_at,
      updated_by: card.updated_by,
      rev: card.rev,
    }));
  return {
    id: board.id,
    title: board.title,
    site: board.site || '',
    scope: board.scope === 'restricted' ? 'restricted' : 'community',
    audience: Array.isArray(board.audience) ? board.audience : [],
    created_by: board.created_by,
    created_at: board.created_at,
    updated_at: board.updated_at,
    columns: COLUMNS,
    cards,
  };
}

/**
 * Write a board's plan into a person's own pane workspace, as the pane user when it is sandboxed.
 * Returns the path relative to that workspace, which is what the page shows and the agent opens.
 */
function writePlanFile(opts, boardId, text) {
  const root = path.join(opts.dir, opts.handle);
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const file = path.join(work, 'plan-' + boardId + '.md');
  fs.writeFileSync(file, text, { mode: 0o600 });
  if (opts.sandboxUid) {
    const gid = opts.sandboxGid || opts.sandboxUid;
    for (const target of [root, work, file]) fs.chownSync(target, opts.sandboxUid, gid);
  }
  return path.relative(root, file);
}

function createBoards(opts) {
  const { file, log } = opts;
  const now = opts.now || Date.now;
  const onEvent = opts.onEvent || (() => {});
  const ROLES = Array.isArray(opts.roles) && opts.roles.length ? opts.roles.slice() : DEFAULT_ROLES.slice();
  let state = readState(file);

  function stamp() {
    return new Date(now()).toISOString();
  }

  function save() {
    try {
      writeState(file, state);
      return true;
    } catch (err) {
      log('Board could not be written', { error: err && err.message });
      return false;
    }
  }

  function touch(board) {
    board.updated_at = stamp();
  }

  function broadcast(boardId, type) {
    try {
      onEvent(boardId, { type, board: boardId, at: stamp() });
    } catch (_) {
      // A dead subscriber must never fail the write it was watching.
    }
  }

  return {
    columns: COLUMNS,

    roles: ROLES,

    /** Only the boards this role may read, newest first: a restricted board is absent, not locked. */
    list(role) {
      return Object.values(state.boards)
        .filter((board) => accessFor(board, role).read)
        .map((board) => ({
          id: board.id,
          title: board.title,
          site: board.site || '',
          scope: board.scope === 'restricted' ? 'restricted' : 'community',
          audience: Array.isArray(board.audience) ? board.audience : [],
          created_by: board.created_by,
          created_at: board.created_at,
          updated_at: board.updated_at,
          cards: Object.values(board.cards || {}).filter((card) => card && !card.deleted).length,
        }))
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    },

    get(id, role, handle) {
      const board = state.boards[id];
      if (!board) return null;
      const access = accessFor(board, role, handle);
      if (!access.read) return null;
      return Object.assign(publicBoard(board), { access });
    },

    create(handle, role, input) {
      const title = clean(input && input.title, TITLE_MAX);
      if (!title) return { ok: false, status: 400, error: 'title_required' };
      if (Object.keys(state.boards).length >= MAX_BOARDS) {
        return { ok: false, status: 409, error: 'too_many_boards', detail: 'close an old board first' };
      }
      const wanted = normalizeAudience(input && input.audience, ROLES);
      const restricted = input && input.scope === 'restricted';
      if (restricted && !wanted.length) {
        return { ok: false, status: 400, error: 'audience_required', detail: 'name at least one role, or make it a community board' };
      }
      const id = newId(6);
      const at = stamp();
      const board = {
        id,
        title,
        site: clean(input && input.site, SITE_MAX),
        scope: restricted ? 'restricted' : 'community',
        audience: restricted ? wanted : [],
        created_by: handle,
        created_at: at,
        updated_at: at,
        cards: {},
      };
      state.boards[id] = board;
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(id, 'board');
      return { ok: true, board: publicBoard(board) };
    },

    /**
     * Add a card, or replace one if `card_id` is given and the incoming revision is newer. A stale
     * write does not overwrite anything: it gets the card as it stands so the page can show it.
     */
    putCard(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      // Someone outside a board's audience is told it does not exist, not that it is locked.
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const input2 = input && typeof input === 'object' ? input : {};
      const cardId = clean(input2.card_id, 40);
      const column = clean(input2.column, 20);
      const text = clean(input2.text, TEXT_MAX);
      if (column && !COLUMN_IDS.has(column)) return { ok: false, status: 400, error: 'unknown_column' };

      if (!cardId) {
        if (!text) return { ok: false, status: 400, error: 'text_required' };
        if (Object.keys(board.cards).length >= MAX_CARDS) {
          return { ok: false, status: 409, error: 'board_full', detail: 'the board has ' + MAX_CARDS + ' cards; remove some' };
        }
        const id = newId(5);
        const at = stamp();
        board.cards[id] = {
          id,
          column: COLUMN_IDS.has(column) ? column : 'learned',
          text,
          author: handle,
          created_at: at,
          updated_at: at,
          updated_by: handle,
          rev: 1,
          deleted: false,
        };
        touch(board);
        if (!save()) return { ok: false, status: 500, error: 'write_failed' };
        broadcast(boardId, 'card');
        return { ok: true, card: publicBoard(board).cards.find((card) => card.id === id), board_updated_at: board.updated_at };
      }

      const card = board.cards[cardId];
      if (!card) return { ok: false, status: 404, error: 'unknown_card' };
      const rev = Math.trunc(Number(input2.rev));
      if (!Number.isFinite(rev) || rev < 1) return { ok: false, status: 400, error: 'rev_required' };
      if (rev <= card.rev) {
        return {
          ok: false,
          status: 409,
          error: 'stale',
          detail: 'someone edited this card first',
          card: publicBoard(board).cards.find((entry) => entry.id === cardId) || null,
        };
      }
      if (COLUMN_IDS.has(column)) card.column = column;
      if (text) card.text = text;
      card.rev = rev;
      card.updated_at = stamp();
      card.updated_by = handle;
      card.deleted = false;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'card');
      return { ok: true, card: publicBoard(board).cards.find((entry) => entry.id === cardId), board_updated_at: board.updated_at };
    },

    removeCard(handle, role, boardId, cardId, revIn) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const card = board.cards[cardId];
      if (!card || card.deleted) return { ok: false, status: 404, error: 'unknown_card' };
      const rev = Math.trunc(Number(revIn));
      if (!Number.isFinite(rev) || rev <= card.rev) return { ok: false, status: 409, error: 'stale', card: publicBoard(board).cards.find((entry) => entry.id === cardId) || null };
      card.deleted = true;
      card.rev = rev;
      card.updated_at = stamp();
      card.updated_by = handle;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'card');
      return { ok: true, board_updated_at: board.updated_at };
    },

    /** Move a board between community and a named audience. The creator and leads may do this. */
    setVisibility(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.manage) return { ok: false, status: 403, error: 'forbidden' };
      const restricted = input && input.scope === 'restricted';
      const wanted = restricted ? normalizeAudience(input && input.audience, ROLES) : [];
      if (restricted && !wanted.length) {
        return { ok: false, status: 400, error: 'audience_required', detail: 'name at least one role, or make it a community board' };
      }
      board.scope = restricted ? 'restricted' : 'community';
      board.audience = wanted;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'board');
      return { ok: true, board: Object.assign(publicBoard(board), { access: accessFor(board, role, handle) }) };
    },

    /** The board as a plan an agent can read, once. Never assembled on the hub's side into a prompt. */
    planText(handle, role, boardId) {
      const board = state.boards[boardId];
      if (!board) return null;
      if (!accessFor(board, role, handle).read) return null;
      const lines = [];
      lines.push('# ' + board.title);
      if (board.site) lines.push('Site: ' + board.site);
      lines.push('');
      lines.push('Shared board, last edited ' + board.updated_at + (handle ? '. Prepared for ' + handle + '.' : '.'));
      for (const column of COLUMNS) {
        const cards = Object.values(board.cards)
          .filter((card) => card && !card.deleted && card.column === column.id)
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        if (!cards.length) continue;
        lines.push('');
        lines.push('## ' + column.name);
        for (const card of cards) lines.push('- ' + card.text.replace(/\r?\n/g, ' ') + '  (' + card.author + ')');
      }
      lines.push('');
      lines.push('Ask the operator before any write. Ticket and device access stays with the batch agent.');
      return lines.join('\n') + '\n';
    },
  };
}

module.exports = { createBoards, writePlanFile, COLUMNS, MAX_CARDS, TEXT_MAX };
