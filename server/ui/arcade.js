/* NOC Agent arcade: three small games, drawn on a canvas, no assets and no dependencies.
 *
 * The page's CSP allows only this origin's scripts and styles, so everything here is code and drawing:
 * no images, no fonts, no audio files. Scores go to the hub (`POST /api/v1/arcade/score`) and the
 * leaderboard is one best run per person per game.
 *
 * app.js calls Arcade.start(root, submit) when the view opens and Arcade.stop() when it leaves, so a
 * game never keeps running, or keeps a tab awake, behind another view.
 */
(function () {
  'use strict';

  const W = 560;
  const H = 340;
  const ROUND_MS = 45000;
  const COLORS = {
    bg: '#0b0e14',
    grid: 'rgba(255,255,255,0.05)',
    text: '#e7ebf2',
    dim: '#8592a6',
    accent: '#4fd6c0',
    warn: '#f2b455',
    bad: '#ff6f6f',
    violet: '#c58cff',
    blue: '#7aa2ff',
  };
  const LANES = [
    { color: COLORS.accent, key: '1', label: '1' },
    { color: COLORS.warn, key: '2', label: '2' },
    { color: COLORS.violet, key: '3', label: '3' },
  ];

  const running = new Map(); // canvas id -> game instance
  let submitScore = null;
  let refreshBoard = null;
  let lastBoard = null;

  function ctxOf(canvas) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    canvas.width = W;
    canvas.height = H;
    return ctx;
  }

  function pointer(canvas, event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * W,
      y: ((event.clientY - rect.top) / rect.height) * H,
    };
  }

  function rounded(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function hud(ctx, game) {
    ctx.fillStyle = COLORS.dim;
    ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('SCORE ' + game.score, 14, 22);
    ctx.textAlign = 'right';
    const left = Math.max(0, Math.ceil((ROUND_MS - game.elapsed) / 1000));
    ctx.fillStyle = left <= 10 ? COLORS.warn : COLORS.dim;
    ctx.fillText(left + 's', W - 14, 22);
    ctx.textAlign = 'left';
  }

  function endScreen(ctx, game, hint) {
    ctx.fillStyle = 'rgba(11,14,20,0.82)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = COLORS.text;
    ctx.font = '700 26px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(game.score + ' ' + (game.unit || 'points'), W / 2, H / 2 - 22);
    ctx.fillStyle = COLORS.accent;
    ctx.font = '600 14px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(hint || 'Round over', W / 2, H / 2 + 8);
    ctx.fillStyle = COLORS.dim;
    ctx.font = '13px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText('Press Play for another round', W / 2, H / 2 + 32);
    ctx.textAlign = 'left';
  }

  function finish(id, game) {
    game.done = true;
    if (game.raf) cancelAnimationFrame(game.raf);
    game.raf = null;
    running.delete(id);
    if (typeof submitScore === 'function') submitScore(game.id, game.score);
    const ctx = game.ctx;
    endScreen(ctx, game, game.hint);
  }

  function loop(game, step) {
    let last = performance.now();
    const frame = (now) => {
      if (game.done || game.paused) return;
      const dt = Math.min(64, now - last);
      last = now;
      game.elapsed += dt;
      step(dt);
      if (game.elapsed >= ROUND_MS && !game.done) finish(game.id, game);
      if (!game.done) game.raf = requestAnimationFrame(frame);
    };
    game.raf = requestAnimationFrame(frame);
  }

  function background(ctx) {
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    for (let x = 0; x < W; x += 40) {
      ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke();
    }
    for (let y = 0; y < H; y += 40) {
      ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke();
    }
  }

  // ---------------------------------------------------------------- Fiber Splicer
  // Strands fall down three lanes; splice one by pressing its number (or clicking its lane) while it
  // is inside the slit. A strand that reaches the floor without a splice breaks the combo.
  function splicer(canvas, ctx) {
    const game = { id: 'splicer', unit: 'splices', score: 0, elapsed: 0, combo: 0, strands: [], spawnIn: 300, speed: 0.055 };
    const laneW = W / 3;
    const slitY = H - 54;

    function spawn() {
      const lane = Math.floor(Math.random() * 3);
      game.strands.push({ lane, y: -18, spliced: false, flag: 0 });
    }

    function splice(lane) {
      if (game.done) return;
      const hit = game.strands.find((s) => !s.spliced && s.lane === lane && s.y > slitY - 26 && s.y < slitY + 22);
      if (hit) {
        hit.spliced = true;
        game.combo = Math.min(6, game.combo + 1);
        game.score += 10 * game.combo;
        return;
      }
      game.combo = 0;
    }

    const onKey = (event) => {
      const lane = ['1', '2', '3'].indexOf(event.key);
      if (lane >= 0) { event.preventDefault(); splice(lane); }
    };
    const onPointer = (event) => {
      const p = pointer(canvas, event);
      splice(Math.max(0, Math.min(2, Math.floor(p.x / laneW))));
    };
    window.addEventListener('keydown', onKey);
    canvas.addEventListener('pointerdown', onPointer);
    game.cleanup = () => {
      window.removeEventListener('keydown', onKey);
      canvas.removeEventListener('pointerdown', onPointer);
    };

    loop(game, (dt) => {
      game.speed = 0.055 + (game.elapsed / ROUND_MS) * 0.06;
      game.spawnIn -= dt;
      if (game.spawnIn <= 0) {
        spawn();
        game.spawnIn = Math.max(320, 900 - game.elapsed * 0.012);
      }
      for (const s of game.strands) {
        s.y += game.speed * dt;
        if (s.y > H + 20) s.dead = true;
      }
      const broken = game.strands.some((s) => !s.spliced && !s.dead && s.y > slitY + 22);
      if (broken) {
        game.combo = 0;
        game.score = Math.max(0, game.score - 5);
        for (const s of game.strands) if (s.y > slitY + 22) s.dead = true;
      }
      game.strands = game.strands.filter((s) => !s.dead && !s.spliced);

      background(ctx);
      // slit
      ctx.fillStyle = 'rgba(79,214,192,0.14)';
      ctx.fillRect(0, slitY - 2, W, 4);
      for (let i = 0; i < 3; i++) {
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.beginPath(); ctx.moveTo(i * laneW, 0); ctx.lineTo(i * laneW, H); ctx.stroke();
      }
      for (const s of game.strands) {
        const color = LANES[s.lane].color;
        const x = s.lane * laneW + laneW / 2;
        ctx.strokeStyle = color;
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(x, s.y - 46);
        ctx.lineTo(x, s.y);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x, s.y, 4, 0, Math.PI * 2); ctx.fill();
      }
      hud(ctx, game);
      ctx.textAlign = 'center';
      ctx.fillStyle = COLORS.dim;
      ctx.font = '600 12px ui-monospace, monospace';
      ['1', '2', '3'].forEach((k, i) => ctx.fillText(k, i * laneW + laneW / 2, H - 16));
      if (game.combo > 1) {
        ctx.fillStyle = COLORS.accent;
        ctx.fillText('x' + game.combo, W / 2 + 90, 22);
      }
      ctx.textAlign = 'left';
    });
    return game;
  }

  // --------------------------------------------------------------- Spectrum Tuner
  // The carrier drifts; keep the tuner on it. The window narrows as the round goes on.
  function tuner(canvas, ctx) {
    const game = { id: 'tuner', unit: 'points', score: 0, elapsed: 0, carrier: W / 2, tuner: W / 2, drift: Math.PI, hold: 0 };
    const onKey = (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'a') { game.tuner = Math.max(16, game.tuner - 26); event.preventDefault(); }
      if (event.key === 'ArrowRight' || event.key === 'd') { game.tuner = Math.min(W - 16, game.tuner + 26); event.preventDefault(); }
    };
    const onPointer = (event) => { game.tuner = Math.max(16, Math.min(W - 16, pointer(canvas, event).x)); };
    window.addEventListener('keydown', onKey);
    canvas.addEventListener('pointermove', onPointer);
    canvas.addEventListener('pointerdown', onPointer);
    game.cleanup = () => {
      window.removeEventListener('keydown', onKey);
      canvas.removeEventListener('pointermove', onPointer);
      canvas.removeEventListener('pointerdown', onPointer);
    };

    loop(game, (dt) => {
      const t = game.elapsed / 1000;
      game.drift += dt * 0.0022 * (1 + t / 12);
      game.carrier = W / 2 + Math.sin(game.drift) * (W / 3) * Math.sin(t / 5.5 + 0.7);
      const band = Math.max(34, 128 - t * 2.1);
      const locked = Math.abs(game.tuner - game.carrier) <= band / 2;
      if (locked) {
        game.hold += dt;
        game.score += Math.round(dt * 0.22 * (1 + (128 - band) / 90));
      } else {
        game.hold = 0;
      }

      background(ctx);
      const bandX = game.carrier - band / 2;
      ctx.fillStyle = locked ? 'rgba(79,214,192,0.16)' : 'rgba(255,255,255,0.06)';
      ctx.fillRect(bandX, 60, band, H - 130);
      ctx.strokeStyle = locked ? COLORS.accent : 'rgba(255,255,255,0.16)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(bandX + 0.5, 60.5, band, H - 130);

      // waveform of the carrier
      ctx.strokeStyle = 'rgba(122,162,255,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x < W; x += 4) {
        const y = H / 2 + Math.sin((x + t * 220) / 34) * (locked ? 26 : 12);
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // carrier marker and tuner
      ctx.fillStyle = COLORS.blue;
      ctx.beginPath(); ctx.arc(game.carrier, H / 2, 5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = locked ? COLORS.accent : COLORS.text;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(game.tuner, H - 60);
      ctx.lineTo(game.tuner, H - 18);
      ctx.stroke();
      ctx.fillStyle = locked ? COLORS.accent : COLORS.dim;
      ctx.font = '600 12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(locked ? 'LOCK' : 'out of lock', game.tuner, H - 8);
      ctx.textAlign = 'left';
      hud(ctx, game);
    });
    return game;
  }

  // ------------------------------------------------------------ Rain Fade Defender
  // Rain cells fall toward the dish; evaporate them. Each one that lands costs link margin.
  function fade(canvas, ctx) {
    const game = { id: 'fade', unit: 'cells', score: 0, elapsed: 0, cells: [], link: 100, spawnIn: 500 };
    const dish = { x: W / 2, y: H - 34 };

    function evaporate(x, y) {
      let best = null;
      let bestD = 30;
      for (const c of game.cells) {
        const d = Math.hypot(c.x - x, c.y - y);
        if (d < bestD) { bestD = d; best = c; }
      }
      if (!best) return;
      best.dead = true;
      game.score += 5;
    }
    const onPointer = (event) => { const p = pointer(canvas, event); evaporate(p.x, p.y); };
    const onKey = (event) => {
      if (event.key !== ' ') return;
      event.preventDefault();
      const lowest = game.cells.slice().sort((a, b) => b.y - a.y)[0];
      if (lowest) evaporate(lowest.x, lowest.y);
    };
    canvas.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    game.cleanup = () => {
      canvas.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };

    loop(game, (dt) => {
      game.spawnIn -= dt;
      if (game.spawnIn <= 0) {
        const heavy = game.elapsed > ROUND_MS / 2;
        game.cells.push({
          x: 30 + Math.random() * (W - 60),
          y: -14,
          r: heavy && Math.random() < 0.35 ? 13 : 8,
          v: 0.055 + Math.random() * 0.05 + game.elapsed / ROUND_MS * 0.04,
        });
        game.spawnIn = Math.max(180, 620 - game.elapsed * 0.009);
      }
      for (const c of game.cells) {
        c.y += c.v * dt;
        if (c.y >= dish.y - 6 && Math.hypot(c.x - dish.x, c.y - dish.y) < 62) {
          c.dead = true;
          game.link = Math.max(0, game.link - c.r);
        } else if (c.y > H + 20) {
          c.dead = true;
        }
      }
      game.cells = game.cells.filter((c) => !c.dead);
      if (game.link <= 0 && !game.done) {
        game.hint = 'Link lost at ' + Math.round(game.elapsed / 1000) + 's';
        finish(game.id, game);
      }

      background(ctx);
      // dish
      ctx.strokeStyle = game.link > 40 ? COLORS.accent : COLORS.bad;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(dish.x, dish.y, 26, Math.PI, 0); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(dish.x, dish.y); ctx.lineTo(dish.x, H); ctx.stroke();
      ctx.fillStyle = 'rgba(79,214,192,0.10)';
      ctx.beginPath(); ctx.arc(dish.x, dish.y, 58, Math.PI, 0); ctx.fill();

      for (const c of game.cells) {
        ctx.fillStyle = c.r > 10 ? COLORS.bad : COLORS.blue;
        ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
      }

      // link margin
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      rounded(ctx, 14, H - 18, 150, 8, 4); ctx.fill();
      ctx.fillStyle = game.link > 40 ? COLORS.accent : COLORS.bad;
      rounded(ctx, 14, H - 18, Math.max(0, 150 * game.link / 100), 8, 4); ctx.fill();
      ctx.fillStyle = COLORS.dim;
      ctx.font = '600 11px ui-monospace, monospace';
      ctx.fillText('LINK ' + game.link + '%', 14, H - 24);
      hud(ctx, game);
    });
    return game;
  }

  const MAKERS = { splicer, tuner, fade };

  // A card with an empty black rectangle looks broken. Draw the board and the rules for it, so a
  // canvas that has never been played still says what it is and what to do.
  function idle(canvas, id) {
    const ctx = ctxOf(canvas);
    if (!ctx) return;
    const titles = { splicer: 'Fiber Splicer', tuner: 'Spectrum Tuner', fade: 'Rain Fade Defender' };
    const hints = { splicer: '1 2 3 — or tap a lane', tuner: '← → — or move the pointer', fade: 'click a cell — or space' };
    background(ctx);
    ctx.textAlign = 'center';
    ctx.fillStyle = COLORS.text;
    ctx.font = '700 22px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(titles[id] || id, W / 2, H / 2 - 18);
    ctx.fillStyle = COLORS.dim;
    ctx.font = '600 13px ui-monospace, monospace';
    ctx.fillText(hints[id] || '', W / 2, H / 2 + 10);
    ctx.fillStyle = COLORS.accent;
    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText('45 seconds • press Play', W / 2, H / 2 + 40);
    ctx.textAlign = 'left';
  }

  function stopOne(id) {
    const game = running.get(id);
    if (!game) return;
    game.done = true;
    if (game.raf) cancelAnimationFrame(game.raf);
    game.raf = null;
    if (typeof game.cleanup === 'function') game.cleanup();
    running.delete(id);
    // A round that was cut short goes back to its attract frame, not a frozen half-played board.
    if (game.canvas) idle(game.canvas, id);
  }

  function play(id, canvas) {
    stopOne(id);
    const ctx = ctxOf(canvas);
    if (!ctx) return;
    const maker = MAKERS[id];
    if (!maker) return;
    const game = maker(canvas, ctx);
    game.canvas = canvas;
    game.ctx = ctx;
    running.set(id, game);
  }

  window.Arcade = {
    /** Called by app.js when the view opens; `submit` posts a finished score. Bound once per page. */
    start(root, submit) {
      submitScore = submit || null;
      if (root.dataset.arcadeBound === '1') return;
      root.dataset.arcadeBound = '1';
      for (const canvas of root.querySelectorAll('canvas[data-game]')) {
        const id = canvas.dataset.game;
        const button = root.querySelector('[data-play="' + id + '"]');
        if (!button) continue;
        button.addEventListener('click', () => play(id, canvas));
        idle(canvas, id);
      }
    },

    /** Leaving the view (or the tab) pauses what is running rather than scoring a half-played round. */
    stop() {
      for (const id of Array.from(running.keys())) stopOne(id);
    },

    /** A finished round: the page posts it and redraws the board. */
    finished(id, score) {
      if (typeof refreshBoard === 'function') refreshBoard();
      return { id, score };
    },

    /** app.js hands over the last payload so the cards can show this person's best. */
    board(payload) {
      lastBoard = payload || null;
      return lastBoard;
    },
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) window.Arcade.stop();
  });
}());
