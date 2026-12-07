/* The board canvas: an infinite, shared surface with lanes you can copy.
 *
 * This file only draws and gestures. Every change goes back through app.js to the hub, which owns the
 * revisions; the canvas repaints from whatever the hub returns. Nothing here is rendered as HTML, and a
 * node's text is always textContent — a board is shared by a whole team, so a pasted tag stays a tag.
 *
 * Lanes are just group nodes. The three a board starts with are ordinary frames: rename one, drag it,
 * or duplicate it under a new name and its notes come along. That is the whole "template" idea.
 */
(function () {
  'use strict';

  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 2.5;
  const NOTE_W = 268;

  let host = null;
  let callbacks = {};
  let board = null;
  let people = [];
  let me = '';
  let canWrite = false;
  let boardId = null;
  let view = { x: 0, y: 0, zoom: 1 };
  let selection = null;
  let editingId = null;
  let built = false;
  let pending = null; // the gesture in progress: pan, drag, resize or connect
  let viewTimer = null;
  let presenceTimer = null;
  let lastPresence = { x: 0, y: 0, node_id: null, editing: false };
  let lastPresenceSent = 0;

  const $ = (id) => document.getElementById(id);

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
    return node;
  }

  function clamp(value, lo, hi) { return Math.max(lo, Math.min(hi, value)); }

  function getView() { return { x: view.x, y: view.y, zoom: view.zoom }; }

  function applyTransform() {
    if (!built) return;
    const world = host.querySelector('.canvas-world');
    if (world) world.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.zoom + ')';
    const zoomLabel = host.querySelector('.canvas-zoom');
    if (zoomLabel) zoomLabel.textContent = Math.round(view.zoom * 100) + '%';
    const viewport = host.querySelector('.canvas-viewport');
    if (viewport) {
      // The dot grid is anchored to the world, so panning moves it and zooming tightens it.
      viewport.style.backgroundPosition = view.x + 'px ' + view.y + 'px';
      viewport.style.backgroundSize = (24 * view.zoom) + 'px ' + (24 * view.zoom) + 'px';
    }
    drawEdges();
  }

  function scheduleViewSave() {
    if (viewTimer) clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      viewTimer = null;
      if (typeof callbacks.onView === 'function') {
        callbacks.onView(getView());
      }
    }, 600);
  }

  function setSelection(id) {
    selection = id;
    if (!built) return;
    for (const node of host.querySelectorAll('.board-node')) {
      node.classList.toggle('selected', node.dataset.node === id);
    }
    if (typeof callbacks.onSelect === 'function') {
      const wanted = board && board.nodes ? board.nodes.find((node) => node.id === id) : null;
      callbacks.onSelect(wanted || null);
    }
  }

  function nodeById(id) {
    if (!board || !Array.isArray(board.nodes)) return null;
    return board.nodes.find((node) => node.id === id) || null;
  }

  function nodeWidth(node) {
    if (!node) return NOTE_W;
    if (node.type === 'group') return node.w || 340;
    if (node.type === 'action') return NOTE_W + 24;
    return NOTE_W;
  }

  function nodeHeight(node) {
    if (!node) return 60;
    if (node.type === 'group') return node.h || 420;
    const dom = built && host ? host.querySelector('[data-node="' + node.id + '"]') : null;
    if (dom && dom.offsetHeight) return dom.offsetHeight;
    return 120;
  }

  function drawEdges() {
    if (!built) return;
    const svg = host.querySelector('.canvas-edges');
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!board || !Array.isArray(board.edges)) return;
    for (const edge of board.edges) {
      const from = nodeById(edge.from);
      const to = nodeById(edge.to);
      if (!from || !to) continue;
      const x1 = from.x + nodeWidth(from) / 2;
      const y1 = from.y + (from.type === 'group' ? 24 : nodeHeight(from) / 2);
      const x2 = to.x + nodeWidth(to) / 2;
      const y2 = to.y + (to.type === 'group' ? 24 : nodeHeight(to) / 2);
      const midX = (x1 + x2) / 2;
      const path = svgEl('path', {
        d: 'M' + x1 + ' ' + y1 + ' C' + midX + ' ' + y1 + ', ' + midX + ' ' + y2 + ', ' + x2 + ' ' + y2,
        class: 'board-edge',
      });
      svg.appendChild(path);
      if (edge.label) {
        const text = svgEl('text', { x: midX, y: (y1 + y2) / 2 - 6, class: 'board-edge-label', 'text-anchor': 'middle' });
        text.textContent = edge.label;
        svg.appendChild(text);
      }
    }
    if (pending && pending.type === 'connect') {
      const from = nodeById(pending.from);
      if (from) {
        const x1 = from.x + nodeWidth(from);
        const y1 = from.y + 24;
        const path = svgEl('path', {
          d: 'M' + x1 + ' ' + y1 + ' C' + (x1 + 60) + ' ' + y1 + ', ' + (pending.x - 40) + ' ' + pending.y + ', ' + pending.x + ' ' + pending.y,
          class: 'board-edge temp',
        });
        svg.appendChild(path);
      }
    }
  }

  function hashColor(handle) {
    let hash = 0;
    for (let i = 0; i < String(handle).length; i += 1) hash = (hash * 31 + String(handle).charCodeAt(i)) % 360;
    return 'hsl(' + hash + ', 70%, 64%)';
  }

  function presenceNode() {
    if (!built) return;
    const layer = host.querySelector('.canvas-people');
    if (!layer) return;
    layer.replaceChildren();
    if (!Array.isArray(people)) return;
    for (const person of people) {
      if (!person || person.handle === me) continue;
      const tag = el('div', 'canvas-person');
      tag.style.left = (Number(person.x) || 0) + 'px';
      tag.style.top = (Number(person.y) || 0) + 'px';
      const dot = el('span', 'canvas-person-dot');
      dot.style.background = hashColor(person.handle);
      tag.append(dot, el('span', null, person.handle));
      if (person.editing) tag.append(el('span', 'canvas-person-note', 'editing'));
      layer.appendChild(tag);
    }
  }

  // ---------------------------------------------------------------- node content

  function nodeMeta(node) {
    const bits = [node.author || 'hub'];
    if (node.updated_at) {
      const when = Date.parse(node.updated_at);
      if (Number.isFinite(when)) {
        const s = Math.max(0, Math.round((Date.now() - when) / 1000));
        bits.push(s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd');
      }
    }
    return bits.join(' · ');
  }

  function actionMeta(node) {
    const actions = Array.isArray(callbacks.actions) ? callbacks.actions : [];
    return actions.find((action) => action.id === (node.data && node.data.action)) || null;
  }

  function nodeBody(node) {
    const wrap = document.createDocumentFragment();
    if (node.type === 'note') {
      if (node.title) wrap.appendChild(el('p', 'board-node-title', node.title));
      if (node.text) wrap.appendChild(el('p', 'board-node-text', node.text));
      if (!node.title && !node.text) wrap.appendChild(el('p', 'board-node-text muted', 'Empty note — select it to write.'));
      return wrap;
    }
    if (node.type === 'ticket') {
      const head = el('p', 'board-node-kicker');
      head.append(el('span', 'board-node-tag', 'TICKET'), el('strong', null, '#' + ((node.data && node.data.ticket_id) || '?')));
      wrap.appendChild(head);
      if (node.title) wrap.appendChild(el('p', 'board-node-title', node.title));
      if (node.text) wrap.appendChild(el('p', 'board-node-text', node.text));
      const link = el('a', 'board-node-link', 'Open in Sonar ↗');
      link.href = typeof callbacks.ticketUrl === 'function'
        ? callbacks.ticketUrl((node.data && node.data.ticket_id) || '')
        : '#';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.addEventListener('click', (event) => event.stopPropagation());
      wrap.appendChild(link);
      return wrap;
    }
    if (node.type === 'site') {
      const site = (node.data && node.data.site) || node.title || 'site';
      const head = el('p', 'board-node-kicker');
      head.append(el('span', 'board-node-tag site', 'SITE'), el('strong', null, site));
      wrap.appendChild(head);
      if (node.text) wrap.appendChild(el('p', 'board-node-text', node.text));
      return wrap;
    }
    if (node.type === 'action') {
      const meta = actionMeta(node);
      const head = el('p', 'board-node-kicker');
      head.append(el('span', 'board-node-tag action', 'ACTION'), el('strong', null, meta ? meta.label : 'Unknown action'));
      wrap.appendChild(head);
      if (node.title) wrap.appendChild(el('p', 'board-node-title', node.title));
      if (node.text) wrap.appendChild(el('p', 'board-node-text', node.text));
      const params = (node.data && node.data.params) || {};
      const summary = Object.entries(params).filter(([, value]) => value).map(([key, value]) => key + ': ' + value).join(' · ');
      if (summary) wrap.appendChild(el('p', 'board-node-params', summary));
      const run = el('button', 'button small board-run', 'Run');
      run.type = 'button';
      run.disabled = !canWrite;
      run.addEventListener('click', (event) => {
        event.stopPropagation();
        run.disabled = true;
        run.textContent = 'Running…';
        if (typeof callbacks.onRun === 'function') callbacks.onRun(node);
      });
      wrap.appendChild(run);
      if (node.result) {
        const result = el('div', 'board-node-result' + (node.result.ok ? '' : ' bad'));
        result.appendChild(el('strong', null, node.result.title || (node.result.ok ? 'Done' : 'Failed')));
        if (node.result.summary) result.appendChild(el('p', null, node.result.summary));
        result.appendChild(el('span', 'board-node-meta', 'by ' + node.result.by + ' · ' + nodeMeta({ author: '', updated_at: node.result.at })));
        wrap.appendChild(result);
      }
      return wrap;
    }
    return wrap;
  }

  function buildNode(node) {
    const wrap = el('div', 'board-node type-' + node.type + (node.id === selection ? ' selected' : ''));
    wrap.dataset.node = node.id;
    wrap.style.left = node.x + 'px';
    wrap.style.top = node.y + 'px';
    if (node.type === 'group') {
      wrap.style.width = (node.w || 340) + 'px';
      wrap.style.height = (node.h || 420) + 'px';
      const head = el('div', 'board-group-head');
      const title = el('span', 'board-group-title', node.title || 'Lane');
      const count = el('span', 'board-group-count', String((board.nodes || []).filter((entry) => entry.group === node.id && entry.type !== 'group').length));
      head.append(title, count);
      wrap.appendChild(head);
      const hint = el('p', 'board-group-hint', 'Drag the lane to move it · select to rename or copy');
      wrap.appendChild(hint);
      const resize = el('span', 'board-resize');
      resize.addEventListener('pointerdown', (event) => startResize(event, node));
      wrap.appendChild(resize);
    } else {
      wrap.style.width = nodeWidth(node) + 'px';
      wrap.appendChild(nodeBody(node));
      const meta = el('div', 'board-node-foot');
      meta.append(el('span', 'board-node-meta', nodeMeta(node)));
      wrap.appendChild(meta);
      if (node.type !== 'action') {
        const connect = el('button', 'board-connect', '↗');
        connect.type = 'button';
        connect.title = 'Link this node to another';
        connect.addEventListener('pointerdown', (event) => startConnect(event, node));
        wrap.appendChild(connect);
      }
    }
    if (people.some((person) => person.handle !== me && person.editing && person.node_id === node.id)) {
      wrap.classList.add('being-edited');
    }
    if (editingId === node.id) wrap.classList.add('editing');
    wrap.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      setSelection(node.id);
      if (!canWrite) return;
      startDrag(event, node);
    });
    return wrap;
  }

  function paintNodes() {
    if (!built) return;
    const layer = host.querySelector('.canvas-nodes');
    if (!layer) return;
    layer.replaceChildren();
    if (!board) return;
    const groups = (board.nodes || []).filter((node) => node.type === 'group');
    const others = (board.nodes || []).filter((node) => node.type !== 'group');
    for (const node of groups.concat(others)) layer.appendChild(buildNode(node));
    requestAnimationFrame(drawEdges);
  }

  // ---------------------------------------------------------------- gestures

  function worldPoint(event) {
    const viewport = host.querySelector('.canvas-viewport');
    const rect = viewport.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left - view.x) / view.zoom,
      y: (event.clientY - rect.top - view.y) / view.zoom,
    };
  }

  function startPan(event) {
    const target = event.target;
    if (target.closest && target.closest('.board-node')) return;
    if (target.closest && target.closest('.canvas-tools')) return;
    pending = { type: 'pan', startX: event.clientX, startY: event.clientY, x: view.x, y: view.y, moved: false };
    host.querySelector('.canvas-viewport').classList.add('panning');
    event.preventDefault();
  }

  function startDrag(event, node) {
    if (event.target.closest('button') || event.target.closest('a') || event.target.closest('input')) return;
    const point = worldPoint(event);
    const children = node.type === 'group'
      ? (board.nodes || []).filter((entry) => entry.group === node.id)
      : [];
    pending = {
      type: 'drag',
      node,
      offsetX: point.x - node.x,
      offsetY: point.y - node.y,
      children: children.map((child) => ({ id: child.id, x: child.x, y: child.y })),
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    if (typeof callbacks.onBusy === 'function') callbacks.onBusy(true);
    event.stopPropagation();
  }

  function startResize(event, node) {
    if (!canWrite) return;
    pending = {
      type: 'resize',
      node,
      startW: node.w || 340,
      startH: node.h || 420,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    if (typeof callbacks.onBusy === 'function') callbacks.onBusy(true);
    event.stopPropagation();
    event.preventDefault();
  }

  function startConnect(event, node) {
    if (!canWrite) return;
    const point = worldPoint(event);
    pending = { type: 'connect', from: node.id, x: point.x, y: point.y };
    event.stopPropagation();
    event.preventDefault();
  }

  function onPointerMove(event) {
    if (!pending) {
      if (board && host && host.contains(event.target)) sendPresence(event);
      return;
    }
    if (pending.type === 'pan') {
      view.x = pending.x + (event.clientX - pending.startX);
      view.y = pending.y + (event.clientY - pending.startY);
      pending.moved = true;
      applyTransform();
      return;
    }
    if (pending.type === 'drag') {
      const point = worldPoint(event);
      const node = pending.node;
      const x = Math.round(point.x - pending.offsetX);
      const y = Math.round(point.y - pending.offsetY);
      const dx = x - node.x;
      const dy = y - node.y;
      pending.x = x;
      pending.y = y;
      pending.moved = true;
      const dom = host.querySelector('[data-node="' + node.id + '"]');
      if (dom) {
        dom.style.left = x + 'px';
        dom.style.top = y + 'px';
      }
      for (const child of pending.children) {
        const childDom = host.querySelector('[data-node="' + child.id + '"]');
        if (childDom) {
          childDom.style.left = (child.x + dx) + 'px';
          childDom.style.top = (child.y + dy) + 'px';
        }
      }
      drawEdges();
      return;
    }
    if (pending.type === 'resize') {
      const zoom = view.zoom || 1;
      const w = Math.round(clamp(pending.startW + (event.clientX - pending.startX) / zoom, 180, 1400));
      const h = Math.round(clamp(pending.startH + (event.clientY - pending.startY) / zoom, 160, 2000));
      pending.w = w;
      pending.h = h;
      pending.moved = true;
      const dom = host.querySelector('[data-node="' + pending.node.id + '"]');
      if (dom) {
        dom.style.width = w + 'px';
        dom.style.height = h + 'px';
      }
      drawEdges();
      return;
    }
    if (pending.type === 'connect') {
      const point = worldPoint(event);
      pending.x = point.x;
      pending.y = point.y;
      drawEdges();
    }
  }

  function onPointerUp(event) {
    if (!pending) return;
    const gesture = pending;
    pending = null;
    host.querySelector('.canvas-viewport').classList.remove('panning');
    if (gesture.type === 'pan') {
      if (gesture.moved) scheduleViewSave();
      drawEdges();
      return;
    }
    if (typeof callbacks.onBusy === 'function') callbacks.onBusy(false);
    if (gesture.type === 'drag') {
      if (!gesture.moved) return;
      const wanted = { x: gesture.x, y: gesture.y };
      // Dropping a note over a lane puts it in that lane; the hub keeps the lane's column in step.
      if (gesture.node.type !== 'group') {
        const under = document.elementFromPoint(event.clientX, event.clientY);
        const dom = under && under.closest ? under.closest('.board-node.type-group') : null;
        if (dom && dom.dataset.node && dom.dataset.node !== gesture.node.id) wanted.group = dom.dataset.node;
      }
      if (typeof callbacks.onPatch === 'function') callbacks.onPatch(gesture.node, wanted);
      return;
    }
    if (gesture.type === 'resize') {
      if (!gesture.moved) return;
      if (typeof callbacks.onPatch === 'function') callbacks.onPatch(gesture.node, { w: gesture.w, h: gesture.h });
      return;
    }
    if (gesture.type === 'connect') {
      const under = document.elementFromPoint(event.clientX, event.clientY);
      const dom = under && under.closest ? under.closest('.board-node') : null;
      const targetId = dom && dom.dataset.node;
      if (targetId && targetId !== gesture.from && typeof callbacks.onConnect === 'function') {
        callbacks.onConnect(nodeById(gesture.from), nodeById(targetId));
      }
      drawEdges();
    }
  }

  function sendPresence(event, editing, force) {
    const point = worldPoint(event);
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const dom = under && under.closest ? under.closest('.board-node') : null;
    lastPresence = {
      x: Math.round(point.x),
      y: Math.round(point.y),
      node_id: dom ? dom.dataset.node : lastPresence.node_id,
      editing: editing === undefined ? Boolean(lastPresence.editing) : Boolean(editing),
    };
    const at = Date.now();
    if (!force && at - lastPresenceSent < 120) return;
    lastPresenceSent = at;
    if (typeof callbacks.onPresence === 'function') callbacks.onPresence(Object.assign({}, lastPresence));
  }

  function setEditing(id) {
    editingId = id || null;
    lastPresence.editing = Boolean(id);
    lastPresence.node_id = editingId;
    paintNodes();
    if (typeof callbacks.onPresence === 'function') callbacks.onPresence(Object.assign({}, lastPresence, { editing: Boolean(id), node_id: id || null }), true);
  }

  function zoomAt(factor, clientX, clientY) {
    const viewport = host.querySelector('.canvas-viewport');
    const rect = viewport.getBoundingClientRect();
    const px = (clientX === undefined ? rect.width / 2 : clientX - rect.left);
    const py = (clientY === undefined ? rect.height / 2 : clientY - rect.top);
    const before = { x: (px - view.x) / view.zoom, y: (py - view.y) / view.zoom };
    const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    view.zoom = Math.round(zoom * 100) / 100;
    view.x = px - before.x * view.zoom;
    view.y = py - before.y * view.zoom;
    applyTransform();
    scheduleViewSave();
  }

  function fit() {
    if (!board || !Array.isArray(board.nodes) || !board.nodes.length) return;
    const viewport = host.querySelector('.canvas-viewport');
    const rect = viewport.getBoundingClientRect();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of board.nodes) {
      const w = nodeWidth(node);
      const h = nodeHeight(node);
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + w);
      maxY = Math.max(maxY, node.y + h);
    }
    const pad = 60;
    const zoom = clamp(Math.min((rect.width - pad * 2) / Math.max(1, maxX - minX), (rect.height - pad * 2) / Math.max(1, maxY - minY)), MIN_ZOOM, 1.2);
    view.zoom = Math.round(zoom * 100) / 100;
    view.x = Math.round((rect.width - (maxX - minX) * view.zoom) / 2 - minX * view.zoom);
    view.y = Math.round((rect.height - (maxY - minY) * view.zoom) / 2 - minY * view.zoom);
    applyTransform();
    scheduleViewSave();
  }

  function addAtCenter(type) {
    if (!canWrite || typeof callbacks.onAdd !== 'function') return;
    const viewport = host.querySelector('.canvas-viewport');
    const rect = viewport.getBoundingClientRect();
    const point = {
      x: Math.round((rect.width / 2 - view.x) / view.zoom - 140),
      y: Math.round((rect.height / 2 - view.y) / view.zoom - 80),
    };
    callbacks.onAdd(Object.assign({ type, x: point.x, y: point.y }, type === 'group' ? { w: 340, h: 420 } : {}));
  }

  // ---------------------------------------------------------------- build

  function build() {
    if (built || !host) return;
    host.replaceChildren();
    const tools = el('div', 'canvas-tools');
    const adds = el('div', 'canvas-add');
    const ADD = [['note', 'Note'], ['ticket', 'Ticket'], ['site', 'Site'], ['action', 'Action'], ['group', 'Lane']];
    for (const [type, label] of ADD) {
      const button = el('button', 'canvas-add-btn', '+ ' + label);
      button.type = 'button';
      button.dataset.add = type;
      button.addEventListener('click', () => addAtCenter(type));
      adds.appendChild(button);
    }
    const toolsView = el('div', 'canvas-view-tools');
    const out = el('button', 'canvas-zoom-btn', '−');
    out.type = 'button';
    out.title = 'Zoom out';
    out.addEventListener('click', () => zoomAt(0.85));
    const label = el('span', 'canvas-zoom', '100%');
    const zoomIn = el('button', 'canvas-zoom-btn', '+');
    zoomIn.type = 'button';
    zoomIn.title = 'Zoom in';
    zoomIn.addEventListener('click', () => zoomAt(1.18));
    const fitButton = el('button', 'canvas-zoom-btn wide', 'Fit');
    fitButton.type = 'button';
    fitButton.addEventListener('click', fit);
    toolsView.append(out, label, zoomIn, fitButton);
    tools.append(adds, toolsView);

    const viewport = el('div', 'canvas-viewport');
    viewport.tabIndex = 0;
    const world = el('div', 'canvas-world');
    const svg = svgEl('svg', { class: 'canvas-edges', width: '1', height: '1' });
    world.append(svg, el('div', 'canvas-nodes'), el('div', 'canvas-people'));
    const hint = el('p', 'canvas-hint', 'Drag to pan · Ctrl/⌘ + wheel to zoom · double-click to drop a note');
    viewport.append(world, hint);

    viewport.addEventListener('pointerdown', (event) => {
      if (event.target.closest('.board-node') || event.target.closest('.canvas-tools') || event.target.closest('.canvas-hint')) return;
      startPan(event);
      setSelection(null);
    });
    viewport.addEventListener('dblclick', (event) => {
      if (!canWrite || event.target.closest('.board-node') || event.target.closest('.canvas-tools')) return;
      const point = worldPoint(event);
      if (typeof callbacks.onAdd === 'function') callbacks.onAdd({ type: 'note', x: Math.round(point.x - 40), y: Math.round(point.y - 20) });
    });
    viewport.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        zoomAt(event.deltaY < 0 ? 1.12 : 0.89, event.clientX, event.clientY);
        return;
      }
      view.x -= event.deltaX;
      view.y -= event.deltaY;
      applyTransform();
      scheduleViewSave();
    }, { passive: false });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    viewport.addEventListener('pointerleave', () => { lastPresence.node_id = lastPresence.node_id || null; });

    host.append(tools, viewport);
    built = true;
    applyTransform();
    paintNodes();
    presenceNode();
    if (presenceTimer) clearInterval(presenceTimer);
    presenceTimer = setInterval(() => {
      if (!built || document.hidden || !callbacks.onPresence) return;
      if (typeof callbacks.onPresence === 'function') callbacks.onPresence(Object.assign({}, lastPresence));
    }, 8000);
  }

  window.BoardCanvas = {
    /** Called by app.js once the board view exists. Binds gestures once and remembers the callbacks. */
    mount(hostEl, opts) {
      callbacks = opts || {};
      host = hostEl;
      me = callbacks.me || '';
      canWrite = Boolean(callbacks.canWrite);
      if (!built) build();
      else {
        canWrite = Boolean(callbacks.canWrite);
        for (const button of host.querySelectorAll('.canvas-add-btn')) button.disabled = !canWrite;
        paintNodes();
      }
      return this;
    },

    /** Paint one board. A different board id resets the camera to the one saved on the hub. */
    setBoard(next, opts) {
      const options = opts || {};
      const changed = next && next.id !== boardId;
      board = next || null;
      boardId = next ? next.id : null;
      canWrite = Boolean(options.canWrite);
      callbacks.canWrite = canWrite;
      if (Array.isArray(options.people)) people = options.people;
      if (options.editingId !== undefined) editingId = options.editingId;
      if (!board) {
        if (built) {
          const layer = host.querySelector('.canvas-nodes');
          if (layer) layer.replaceChildren();
        }
        return;
      }
      if (changed && board.view) {
        view = {
          x: Number(board.view.x) || 0,
          y: Number(board.view.y) || 0,
          zoom: clamp(Number(board.view.zoom) || 1, MIN_ZOOM, MAX_ZOOM),
        };
      }
      if (selection && !board.nodes.some((node) => node.id === selection)) selection = null;
      if (built) {
        for (const button of host.querySelectorAll('.canvas-add-btn')) button.disabled = !canWrite;
        applyTransform();
        paintNodes();
        presenceNode();
      }
    },

    setPresence(next, self) {
      people = Array.isArray(next) ? next : [];
      if (self) me = self;
      presenceNode();
      if (built) {
        for (const dom of host.querySelectorAll('.board-node')) {
          const nodeId = dom.dataset.node;
          dom.classList.toggle('being-edited', people.some((person) => person.handle !== me && person.editing && person.node_id === nodeId));
        }
      }
    },

    setEditing(id) { setEditing(id || null); },

    select(id) { setSelection(id || null); },

    fit,

    destroy() {
      if (presenceTimer) clearInterval(presenceTimer);
      presenceTimer = null;
      if (viewTimer) clearTimeout(viewTimer);
      viewTimer = null;
      pending = null;
      board = null;
      boardId = null;
      selection = null;
      built = false;
      if (host) host.replaceChildren();
      host = null;
      callbacks = {};
    },

    view: getView,
  };
}());
