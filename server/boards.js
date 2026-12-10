'use strict';
/**
 * Collaboration boards.
 *
 * A board is one shared canvas for an incident or a project: free nodes (notes, a ticket, a site, an
 * action), links between them, and optional lane groups that hold notes. The three original lanes are
 * ordinary groups now — rename one, duplicate it with a different name, or drag it anywhere — so the
 * old way of working is still the first thing a new board opens with, not a special case in the code.
 *
 * Several people edit at once, so every node carries a revision: a write is accepted only if it carries
 * a newer revision than the node holds, and a losing write gets the current node back to redraw with.
 * That is last-write-wins per node, not a CRDT, and it is deliberate: a board is a whiteboard, and the
 * cost of a lost sentence is a sentence, not corrupt state.
 *
 * Presence is memory only: the hub keeps who is looking at which node for a few seconds and fans it out
 * on the board's stream. It is never written to the board file, so a cursor cannot outlive a restart.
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
const DEFAULT_ROLES = ['viewer', 'tech', 'lead'];
const LEAD = 'lead';
const COLUMN_IDS = new Set(COLUMNS.map((c) => c.id));
const NODE_TYPES = new Set(['note', 'ticket', 'site', 'action', 'group']);
const MAX_BOARDS = 200;
const MAX_CARDS = 200;
const MAX_NODES = 400;
const MAX_EDGES = 400;
const TITLE_MAX = 80;
const NODE_TITLE_MAX = 120;
const SITE_MAX = 60;
const TEXT_MAX = 2000;
const MESSAGE_MAX = 400;
const ACTION_PARAMS_MAX = 3;
const PRESENCE_TTL_MS = 25000;
const PRESENCE_GAP_MS = 60;
const PRESENCE_MAX = 40;
const TICKET_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** The closed set of things a board action may do. The hub runs them; this file only remembers them. */
const BOARD_ACTIONS = {
  'site.summary': { id: 'site.summary', label: 'Site summary', role: 'viewer', params: ['site'], hint: 'Reads the site history already in the decision log.' },
  'ticket.summary': { id: 'ticket.summary', label: 'Ticket context', role: 'viewer', params: ['ticket_id'], hint: 'Reads the latest NOC record for one ticket.' },
  'chat.alert': { id: 'chat.alert', label: 'NOC Chat alert', role: 'tech', params: ['message'], hint: 'Posts one short line to the NOC Chat. A person confirms it.' },
};

function clean(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function numberIn(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function emptyState() {
  return { version: 2, boards: {} };
}

function newId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function stampOf(now) {
  return new Date(now()).toISOString();
}

/** A node's public shape. Internal fields (a lane marker's meaning) never reach the page. */
function publicNode(node) {
  return {
    id: node.id,
    type: node.type,
    group: node.group || null,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h,
    title: node.title,
    text: node.text,
    column: node.column || null,
    lane: node.lane || null,
    data: node.data || {},
    result: node.result || null,
    author: node.author,
    created_at: node.created_at,
    updated_at: node.updated_at,
    updated_by: node.updated_by,
    rev: node.rev,
  };
}

function liveNodes(board) {
  return Object.values(board.nodes || {}).filter((node) => node && !node.deleted);
}

/**
 * Bring a version-1 board forward: three lane groups, and every card becomes a note inside its lane.
 * Deterministic ids and positions, so the same old file migrates the same way on every hub.
 */
function migrateBoard(board) {
  if (board.nodes && typeof board.nodes === 'object') return board;
  const at = board.updated_at || board.created_at || new Date(0).toISOString();
  const nodes = {};
  const groups = {};
  COLUMNS.forEach((column, index) => {
    const id = 'lane-' + column.id;
    groups[column.id] = id;
    nodes[id] = {
      id,
      type: 'group',
      group: null,
      x: 40 + index * 380,
      y: 150,
      w: 340,
      h: 430,
      title: column.name,
      text: '',
      lane: column.id,
      column: null,
      data: {},
      result: null,
      author: board.created_by || 'hub',
      created_at: at,
      updated_at: at,
      updated_by: board.created_by || 'hub',
      rev: 1,
      deleted: false,
    };
  });
  const cards = board.cards && typeof board.cards === 'object' ? Object.values(board.cards) : [];
  cards.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const used = { learned: 0, hypothesis: 0, next: 0 };
  for (const card of cards) {
    if (!card || card.deleted) continue;
    const column = COLUMN_IDS.has(card.column) ? card.column : 'learned';
    const groupId = groups[column];
    const slot = used[column] += 1;
    nodes[card.id] = {
      id: card.id,
      type: 'note',
      group: groupId,
      x: 60 + COLUMNS.findIndex((c) => c.id === column) * 380,
      y: 210 + (slot - 1) * 104,
      w: null,
      h: null,
      title: '',
      text: card.text,
      column,
      lane: column,
      data: {},
      result: null,
      author: card.author,
      created_at: card.created_at,
      updated_at: card.updated_at || card.created_at,
      updated_by: card.updated_by || card.author,
      rev: Number(card.rev) || 1,
      deleted: false,
    };
  }
  board.nodes = nodes;
  board.edges = {};
  board.view = { x: 0, y: 0, zoom: 1 };
  delete board.cards;
  return board;
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.boards !== 'object' || !parsed.boards) return emptyState();
    for (const board of Object.values(parsed.boards)) {
      if (board && typeof board === 'object') migrateBoard(board);
    }
    parsed.version = 2;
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

/** Cards are the version-1 face of note nodes, kept so old links, plans and tests keep working. */
function cardOf(node) {
  return {
    id: node.id,
    column: node.column,
    text: node.text,
    author: node.author,
    created_at: node.created_at,
    updated_at: node.updated_at,
    updated_by: node.updated_by,
    rev: node.rev,
  };
}

/** The board as the page wants it: nodes in creation order, links, the shared view and the lane groups. */
function publicBoard(board) {
  const nodes = liveNodes(board).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const cards = nodes.filter((node) => node.type === 'note' && node.column).map(cardOf);
  const edges = Object.values(board.edges || {})
    .filter((edge) => edge && !edge.deleted && board.nodes[edge.from] && board.nodes[edge.to])
    .map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      label: edge.label || '',
      author: edge.author,
      created_at: edge.created_at,
      rev: edge.rev,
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
    nodes: nodes.map(publicNode),
    groups: nodes.filter((node) => node.type === 'group').map(publicNode),
    edges,
    view: board.view && typeof board.view === 'object' ? board.view : { x: 0, y: 0, zoom: 1 },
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
  const presence = new Map(); // board id -> Map(handle -> {x,y,node_id,editing,at,lastSent})

  function stamp() {
    return stampOf(now);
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

  function broadcast(boardId, type, extra) {
    try {
      onEvent(boardId, Object.assign({ type, board: boardId, at: stamp() }, extra || {}));
    } catch (_) {
      // A dead subscriber must never fail the write it was watching.
    }
  }

  function noteNodes(board) {
    return liveNodes(board).filter((node) => node.type !== 'group');
  }

  function laneGroup(board, column) {
    if (!COLUMN_IDS.has(column)) return null;
    return liveNodes(board).find((node) => node.type === 'group' && node.lane === column) || null;
  }

  function sanitizeData(type, input) {
    const data = input && typeof input === 'object' ? input : {};
    if (type === 'ticket') {
      const ticket = clean(data.ticket_id || data.ticket, 64);
      return TICKET_RE.test(ticket) ? { ticket_id: ticket } : {};
    }
    if (type === 'site') return { site: clean(data.site, SITE_MAX) };
    if (type === 'action') {
      const action = BOARD_ACTIONS[clean(data.action, 40)];
      if (!action) return null;
      const params = {};
      let count = 0;
      for (const key of action.params) {
        if (count++ >= ACTION_PARAMS_MAX) break;
        const max = key === 'message' ? MESSAGE_MAX : SITE_MAX;
        params[key] = clean(data.params && data.params[key], max);
      }
      if (action.params.includes('message') && !params.message) return null;
      return { action: action.id, params };
    }
    return {};
  }

  function sanitizeNodeInput(type, input) {
    const title = clean(input.title, NODE_TITLE_MAX);
    const text = clean(input.text, TEXT_MAX);
    const data = sanitizeData(type, input.data);
    return { title, text, data };
  }

  function groupFor(board, id) {
    if (!id) return null;
    const node = board.nodes[id];
    return node && !node.deleted && node.type === 'group' ? node : null;
  }

  function presenceList(boardId) {
    const at = now();
    const map = presence.get(boardId);
    if (!map) return [];
    for (const [handle, entry] of map) {
      if (at - entry.at > PRESENCE_TTL_MS) map.delete(handle);
    }
    if (!map.size) { presence.delete(boardId); return []; }
    return [...map.entries()]
      .sort((a, b) => b[1].at - a[1].at)
      .map(([handle, entry]) => ({
        handle,
        x: entry.x,
        y: entry.y,
        node_id: entry.node_id,
        editing: entry.editing,
        at: new Date(entry.at).toISOString(),
      }));
  }

  return {
    columns: COLUMNS,
    actions: Object.values(BOARD_ACTIONS),
    templates: COLUMNS.map((column) => ({ id: column.id, title: column.name, tone: column.id })),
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
          cards: liveNodes(board).filter((node) => node.type === 'note' && node.column).length,
          items: noteNodes(board).length,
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
        view: { x: 0, y: 0, zoom: 1 },
        nodes: {},
        edges: {},
      };
      // The old three lanes, now ordinary groups: rename them, duplicate them, or drag them away.
      COLUMNS.forEach((column, index) => {
        const nodeId = 'lane-' + column.id;
        board.nodes[nodeId] = {
          id: nodeId,
          type: 'group',
          group: null,
          x: 40 + index * 380,
          y: 150,
          w: 340,
          h: 430,
          title: column.name,
          text: '',
          lane: column.id,
          column: null,
          data: {},
          result: null,
          author: handle,
          created_at: at,
          updated_at: at,
          updated_by: handle,
          rev: 1,
          deleted: false,
        };
      });
      state.boards[id] = board;
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(id, 'board');
      return { ok: true, board: publicBoard(board) };
    },

    /**
     * Add a node. A note dropped into a lane gets the lane's group and column, which is how the legacy
     * card endpoints and the original plan format stay exact.
     */
    addNode(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const input2 = input && typeof input === 'object' ? input : {};
      const type = clean(input2.type || 'note', 20);
      if (!NODE_TYPES.has(type)) return { ok: false, status: 400, error: 'unknown_type' };
      const fields = sanitizeNodeInput(type, input2);
      if (fields.data === null) return { ok: false, status: 400, error: 'unknown_action' };
      const group = groupFor(board, clean(input2.group, 40));
      const column = COLUMN_IDS.has(clean(input2.column, 20)) ? clean(input2.column, 20) : null;
      if (type === 'group' && !fields.title) return { ok: false, status: 400, error: 'title_required' };
      if (type !== 'group' && !fields.title && !fields.text) {
        return { ok: false, status: 400, error: 'text_required' };
      }
      const live = liveNodes(board);
      if (live.length >= MAX_NODES) {
        return { ok: false, status: 409, error: 'board_full', detail: 'the board has ' + MAX_NODES + ' nodes; remove some' };
      }
      if (type !== 'group' && noteNodes(board).length >= MAX_CARDS) {
        return { ok: false, status: 409, error: 'board_full', detail: 'the board has ' + MAX_CARDS + ' items; remove some' };
      }
      const id = newId(6);
      const at = stamp();
      const laneNode = group || (column ? laneGroup(board, column) : null);
      const node = {
        id,
        type,
        group: laneNode ? laneNode.id : null,
        x: numberIn(input2.x, -100000, 100000, laneNode ? laneNode.x + 20 : 120),
        y: numberIn(input2.y, -100000, 100000, laneNode ? laneNode.y + 60 : 140),
        w: type === 'group' ? numberIn(input2.w, 180, 1400, 340) : null,
        h: type === 'group' ? numberIn(input2.h, 160, 2000, 420) : null,
        title: fields.title,
        text: fields.text,
        column: type === 'note' ? (column || (laneNode && laneNode.lane) || null) : null,
        lane: type === 'group' ? (column || id) : null,
        data: fields.data,
        result: null,
        author: handle,
        created_at: at,
        updated_at: at,
        updated_by: handle,
        rev: 1,
        deleted: false,
      };
      if (type === 'group') {
        // A new group starts as its own lane, so duplicating one never muddles the original's cards.
        node.lane = node.lane || id;
        node.column = null;
      }
      board.nodes[id] = node;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      // A note with a lane is also a version-1 card; the old stream consumers still hear "card".
      const eventType = node.type === 'note' && node.column ? 'card' : 'node';
      broadcast(boardId, eventType, { node_id: id, node_type: type });
      return { ok: true, node: publicNode(node), board_updated_at: board.updated_at };
    },

    /** Move, rename, retype the text or re-parent one node. Group moves carry their children. */
    putNode(handle, role, boardId, nodeId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const node = board.nodes[nodeId];
      if (!node || node.deleted) return { ok: false, status: 404, error: 'unknown_node' };
      const input2 = input && typeof input === 'object' ? input : {};
      const rev = Math.trunc(Number(input2.rev));
      if (!Number.isFinite(rev) || rev < 1) return { ok: false, status: 400, error: 'rev_required' };
      if (rev <= node.rev) {
        return {
          ok: false,
          status: 409,
          error: 'stale',
          detail: 'someone edited this node first',
          node: publicNode(node),
        };
      }

      const fields = sanitizeNodeInput(node.type, {
        title: input2.title === undefined ? node.title : input2.title,
        text: input2.text === undefined ? node.text : input2.text,
        data: input2.data === undefined ? node.data : input2.data,
      });
      if (fields.data === null) return { ok: false, status: 400, error: 'unknown_action' };
      const actionChanged = node.type === 'action' && JSON.stringify(fields.data) !== JSON.stringify(node.data || {});
      if (node.type === 'group' && !fields.title) return { ok: false, status: 400, error: 'title_required' };

      const oldX = node.x;
      const oldY = node.y;
      if (input2.x !== undefined) node.x = numberIn(input2.x, -100000, 100000, node.x);
      if (input2.y !== undefined) node.y = numberIn(input2.y, -100000, 100000, node.y);
      if (input2.w !== undefined) node.w = numberIn(input2.w, 180, 1400, node.w || 340);
      if (input2.h !== undefined) node.h = numberIn(input2.h, 160, 2000, node.h || 420);
      if (input2.group !== undefined) {
        const wanted = input2.group ? groupFor(board, clean(input2.group, 40)) : null;
        if (input2.group && !wanted) return { ok: false, status: 400, error: 'unknown_group' };
        if (wanted && wanted.id === node.id) return { ok: false, status: 400, error: 'bad_group' };
        node.group = wanted ? wanted.id : null;
        if (node.type === 'note') node.column = wanted ? (wanted.lane || wanted.id) : null;
      }
      node.title = fields.title;
      node.text = fields.text;
      node.data = fields.data;
      if (actionChanged) node.result = null;
      node.rev = rev;
      node.updated_at = stamp();
      node.updated_by = handle;

      // A lane is a frame: dragging it takes what it holds, in one revision bump for the lane itself.
      const dx = node.x - oldX;
      const dy = node.y - oldY;
      if (node.type === 'group' && (dx || dy)) {
        for (const child of liveNodes(board)) {
          if (child.group !== node.id) continue;
          child.x += dx;
          child.y += dy;
          child.updated_at = node.updated_at;
        }
      }
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'node', { node_id: node.id });
      return { ok: true, node: publicNode(node), board_updated_at: board.updated_at };
    },

    removeNode(handle, role, boardId, nodeId, revIn) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const node = board.nodes[nodeId];
      if (!node || node.deleted) return { ok: false, status: 404, error: 'unknown_node' };
      const rev = Math.trunc(Number(revIn));
      if (!Number.isFinite(rev) || rev <= node.rev) {
        return { ok: false, status: 409, error: 'stale', node: publicNode(node) };
      }
      const at = stamp();
      const doomed = [node];
      if (node.type === 'group') {
        // Removing a lane removes what it holds: leaving orphaned notes would hide them off-canvas.
        for (const child of liveNodes(board)) if (child.group === node.id) doomed.push(child);
      }
      for (const target of doomed) {
        target.deleted = true;
        target.rev = Math.max(target.rev + 1, rev);
        target.updated_at = at;
        target.updated_by = handle;
      }
      for (const edge of Object.values(board.edges || {})) {
        if (edge.deleted) continue;
        if (doomed.some((target) => target.id === edge.from || target.id === edge.to)) {
          edge.deleted = true;
          edge.rev = (Number(edge.rev) || 1) + 1;
        }
      }
      node.rev = rev;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'node', { node_id: node.id, removed: true });
      return { ok: true, removed: doomed.map((target) => target.id), board_updated_at: board.updated_at };
    },

    /**
     * Clone a node, and a lane's contents with it, under a new name. This is what makes the three
     * starting lanes a pattern rather than a fixture: a board can grow a fourth lane called anything.
     */
    duplicateNode(handle, role, boardId, nodeId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const source = board.nodes[nodeId];
      if (!source || source.deleted) return { ok: false, status: 404, error: 'unknown_node' };
      const input2 = input && typeof input === 'object' ? input : {};
      const title = clean(input2.title, NODE_TITLE_MAX) || source.title;
      if (source.type === 'group' && !title) return { ok: false, status: 400, error: 'title_required' };
      const children = source.type === 'group' ? liveNodes(board).filter((node) => node.group === source.id) : [];
      if (liveNodes(board).length + 1 + children.length > MAX_NODES) {
        return { ok: false, status: 409, error: 'board_full', detail: 'the board has ' + MAX_NODES + ' nodes; remove some' };
      }
      const at = stamp();
      const id = newId(6);
      const dx = numberIn(input2.dx, -2000, 2000, 40);
      const dy = numberIn(input2.dy, -2000, 2000, 40);
      const copy = {
        id,
        type: source.type,
        group: source.group || null,
        x: source.x + dx,
        y: source.y + dy,
        w: source.w,
        h: source.h,
        title,
        text: source.text,
        column: source.column,
        lane: source.type === 'group' ? id : source.lane,
        data: JSON.parse(JSON.stringify(source.data || {})),
        result: null,
        author: handle,
        created_at: at,
        updated_at: at,
        updated_by: handle,
        rev: 1,
        deleted: false,
      };
      board.nodes[id] = copy;
      const copies = [];
      if (source.type === 'group') {
        for (const child of children) {
          const childId = newId(6);
          const childCopy = {
            id: childId,
            type: child.type,
            group: id,
            x: child.x + dx,
            y: child.y + dy,
            w: child.w,
            h: child.h,
            title: child.title,
            text: child.text,
            column: id,
            lane: id,
            data: JSON.parse(JSON.stringify(child.data || {})),
            result: null,
            author: handle,
            created_at: at,
            updated_at: at,
            updated_by: handle,
            rev: 1,
            deleted: false,
          };
          board.nodes[childId] = childCopy;
          copies.push(childId);
        }
      }
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'node', { node_id: id });
      return { ok: true, node: publicNode(copy), copied: copies, board_updated_at: board.updated_at };
    },

    addEdge(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const input2 = input && typeof input === 'object' ? input : {};
      const from = clean(input2.from, 40);
      const to = clean(input2.to, 40);
      if (!from || !to || from === to) return { ok: false, status: 400, error: 'bad_edge' };
      if (!board.nodes[from] || board.nodes[from].deleted || !board.nodes[to] || board.nodes[to].deleted) {
        return { ok: false, status: 404, error: 'unknown_node' };
      }
      const live = Object.values(board.edges || {}).filter((edge) => edge && !edge.deleted);
      if (live.length >= MAX_EDGES) return { ok: false, status: 409, error: 'board_full' };
      if (live.some((edge) => edge.from === from && edge.to === to)) return { ok: false, status: 409, error: 'edge_exists' };
      const id = newId(5);
      const at = stamp();
      const edge = {
        id,
        from,
        to,
        label: clean(input2.label, 60),
        author: handle,
        created_at: at,
        rev: 1,
        deleted: false,
      };
      board.edges[id] = edge;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'edge', { edge_id: id });
      return { ok: true, edge };
    },

    removeEdge(handle, role, boardId, edgeId) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const edge = board.edges[edgeId];
      if (!edge || edge.deleted) return { ok: false, status: 404, error: 'unknown_edge' };
      edge.deleted = true;
      edge.rev = (Number(edge.rev) || 1) + 1;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'edge', { edge_id: edgeId });
      return { ok: true };
    },

    /** The shared camera. Anyone who can read the board can leave it where they were looking. */
    setView(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      if (!accessFor(board, role, handle).read) return { ok: false, status: 404, error: 'unknown_board' };
      const input2 = input && typeof input === 'object' ? input : {};
      const zoom = Math.round(Math.max(0.25, Math.min(2.5, Number(input2.zoom) || 1)) * 100) / 100;
      board.view = {
        x: numberIn(input2.x, -200000, 200000, 0),
        y: numberIn(input2.y, -200000, 200000, 0),
        zoom,
      };
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      return { ok: true, view: board.view };
    },

    /** Where a person is working. Ephemeral, capped, and never part of the saved board. */
    touchPresence(handle, role, boardId, input) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      if (!accessFor(board, role, handle).read) return { ok: false, status: 404, error: 'unknown_board' };
      const input2 = input && typeof input === 'object' ? input : {};
      const at = now();
      if (!presence.has(boardId)) presence.set(boardId, new Map());
      const map = presence.get(boardId);
      const previous = map.get(handle) || {};
      // A cursor at 60 fps would be 60 writes a second; one per 60 ms is plenty for a name tag.
      if (previous.lastSent && at - previous.lastSent < PRESENCE_GAP_MS) {
        return { ok: true, throttled: true, people: presenceList(boardId) };
      }
      const wantedNode = clean(input2.node_id, 40);
      const node = wantedNode && board.nodes[wantedNode] && !board.nodes[wantedNode].deleted ? wantedNode : null;
      if (map.size >= PRESENCE_MAX && !map.has(handle)) {
        const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) map.delete(oldest[0]);
      }
      map.set(handle, {
        x: numberIn(input2.x, -100000, 100000, previous.x || 0),
        y: numberIn(input2.y, -100000, 100000, previous.y || 0),
        node_id: node,
        editing: Boolean(input2.editing) && Boolean(node),
        at,
        lastSent: at,
      });
      const people = presenceList(boardId);
      broadcast(boardId, 'presence', { people });
      return { ok: true, people };
    },

    presence(boardId, role, handle) {
      const board = state.boards[boardId];
      if (!board || !accessFor(board, role, handle).read) return null;
      return presenceList(boardId);
    },

    /** Store the outcome of one action run on its node; only a board writer may. */
    recordResult(handle, role, boardId, nodeId, result) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const access = accessFor(board, role, handle);
      if (!access.read) return { ok: false, status: 404, error: 'unknown_board' };
      if (!access.write) return { ok: false, status: 403, error: 'forbidden' };
      const node = board.nodes[nodeId];
      if (!node || node.deleted) return { ok: false, status: 404, error: 'unknown_node' };
      node.result = {
        at: stamp(),
        by: handle,
        ok: Boolean(result && result.ok),
        title: clean(result && result.title, 120),
        summary: clean(result && result.summary, 600),
      };
      node.updated_at = stamp();
      node.updated_by = handle;
      touch(board);
      if (!save()) return { ok: false, status: 500, error: 'write_failed' };
      broadcast(boardId, 'node', { node_id: node.id, ran: true });
      return { ok: true, node: publicNode(node) };
    },

    /**
     * Add a card, or replace one if `card_id` is given and the incoming revision is newer. A stale
     * write does not overwrite anything: it gets the card as it stands so the page can show it.
     * This is the version-1 endpoint, kept as the simple face of a note node.
     */
    putCard(handle, role, boardId, input) {
      const input2 = input && typeof input === 'object' ? input : {};
      const cardId = clean(input2.card_id, 40);
      if (!cardId) {
        const column = clean(input2.column, 20) || 'learned';
        if (!COLUMN_IDS.has(column)) return { ok: false, status: 400, error: 'unknown_column' };
        const text = clean(input2.text, TEXT_MAX);
        if (!text) return { ok: false, status: 400, error: 'text_required' };
        const board = state.boards[boardId];
        if (!board) return { ok: false, status: 404, error: 'unknown_board' };
        if (noteNodes(board).length >= MAX_CARDS) {
          return { ok: false, status: 409, error: 'board_full', detail: 'the board has ' + MAX_CARDS + ' cards; remove some' };
        }
        const lane = laneGroup(board, column);
        const out = this.addNode(handle, role, boardId, {
          type: 'note',
          column,
          group: lane ? lane.id : null,
          text,
          x: lane ? lane.x + 20 : 120,
          y: lane ? lane.y + 60 + notesInLane(board, lane.id) * 104 : 140,
        });
        if (!out.ok) return out;
        const node = board.nodes[out.node.id];
        return {
          ok: true,
          card: cardOf(node),
          board_updated_at: board.updated_at,
        };
      }
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const node = board.nodes[cardId];
      if (!node || node.type !== 'note') return { ok: false, status: 404, error: 'unknown_card' };
      // A removed card stays removed: the write is stale, not a resurrection, and gets the tombstone back.
      if (node.deleted) return { ok: false, status: 409, error: 'stale', detail: 'that card was removed', card: cardOf(node) };
      const rev = Math.trunc(Number(input2.rev));
      if (!Number.isFinite(rev) || rev < 1) return { ok: false, status: 400, error: 'rev_required' };
      const moved = COLUMN_IDS.has(clean(input2.column, 20)) ? clean(input2.column, 20) : null;
      const lane = moved ? laneGroup(board, moved) : null;
      const out = this.putNode(handle, role, boardId, cardId, {
        rev,
        text: input2.text === undefined ? undefined : input2.text,
        column: moved || undefined,
        group: moved ? (lane ? lane.id : null) : undefined,
      });
      if (!out.ok) {
        if (out.error === 'stale') {
          return { ok: false, status: 409, error: 'stale', detail: 'someone edited this card first', card: cardOf(node) };
        }
        if (out.error === 'unknown_board') return { ok: false, status: 404, error: 'unknown_board' };
        return out;
      }
      if (moved) node.column = moved;
      return { ok: true, card: cardOf(node), board_updated_at: board.updated_at };
    },

    removeCard(handle, role, boardId, cardId, revIn) {
      const board = state.boards[boardId];
      if (!board) return { ok: false, status: 404, error: 'unknown_board' };
      const node = board.nodes[cardId];
      if (!node || node.deleted || node.type !== 'note') return { ok: false, status: 404, error: 'unknown_card' };
      const rev = Math.trunc(Number(revIn));
      if (!Number.isFinite(rev) || rev <= node.rev) {
        return { ok: false, status: 409, error: 'stale', card: cardOf(node) };
      }
      const out = this.removeNode(handle, role, boardId, cardId, rev);
      if (!out.ok) return out;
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
      const nodes = liveNodes(board);
      const groups = nodes
        .filter((node) => node.type === 'group')
        .sort((a, b) => a.y - b.y || a.x - b.x || String(a.created_at).localeCompare(String(b.created_at)));
      const lines = [];
      lines.push('# ' + board.title);
      if (board.site) lines.push('Site: ' + board.site);
      lines.push('');
      lines.push('Shared board, last edited ' + board.updated_at + (handle ? '. Prepared for ' + handle + '.' : '.'));
      const oneLine = (value) => clean(value, TEXT_MAX).replace(/\r?\n/g, ' ');
      const describe = (node) => {
        const text = oneLine(node.text || node.title);
        const label = node.type === 'ticket' ? '[ticket ' + (node.data.ticket_id || '?') + '] '
          : node.type === 'site' ? '[site ' + (node.data.site || node.title) + '] '
            : node.type === 'action' ? '(action: ' + ((BOARD_ACTIONS[node.data.action] || {}).label || node.data.action) + ') '
              : '';
        const result = node.result ? ' — last run: ' + node.result.summary : '';
        return '- ' + label + text + (text ? '  ' : '') + '(' + node.author + ')' + result;
      };
      for (const group of groups) {
        const children = nodes
          .filter((node) => node.group === group.id)
          .sort((a, b) => a.y - b.y || a.x - b.x || String(a.created_at).localeCompare(String(b.created_at)));
        if (!children.length) continue;
        lines.push('');
        lines.push('## ' + group.title);
        for (const child of children) lines.push(describe(child));
      }
      const grouped = new Set(groups.flatMap((group) => nodes.filter((node) => node.group === group.id).map((node) => node.id)));
      const loose = nodes
        .filter((node) => node.type !== 'group' && !grouped.has(node.id))
        .sort((a, b) => a.y - b.y || a.x - b.x);
      if (loose.length) {
        lines.push('');
        lines.push('## Elsewhere on the board');
        for (const node of loose) lines.push(describe(node));
      }
      lines.push('');
      lines.push('Ask the operator before any write. Ticket and device access stays with the batch agent.');
      return lines.join('\n') + '\n';
    },
  };

  function notesInLane(board, groupId) {
    return liveNodes(board).filter((node) => node.group === groupId && node.type === 'note').length;
  }
}

module.exports = {
  createBoards,
  writePlanFile,
  COLUMNS,
  MAX_CARDS,
  MAX_NODES,
  TEXT_MAX,
  BOARD_ACTIONS,
};
