'use strict';
/**
 * Per-member connections: a credential a person connects for their own agent, kept apart from the
 * organization's shared store.
 *
 * The organization's device credentials live in mcp-server/config/credentials.enc and every working
 * pane gets a filtered copy of it. This store is the other half: values that belong to one person and
 * must follow that person -- a Sonar personal access token so a comment or bounce is posted as them, a
 * MyMate login so a monitor change shows their account, and a Google refresh token so Calendar and
 * Sheets work uses their grant. Each can be revoked without touching anyone else. It is a separate
 * encrypted file (same NOCENC2 format and passphrase as the device store), one entry per roster handle,
 * and no API ever returns a value: the Settings and Team pages see presence, the verified address or
 * login, and when it was connected.
 *
 * The store is deliberately small and additive. `FIELDS` is the closed list of what may be stored, so
 * a malformed request cannot add an env var of its own; `envFor()` is the only way a value leaves,
 * and only for a live pane session belonging to that handle.
 */

const fs = require('fs');
const path = require('path');

const STORE_VERSION = 1;
const FIELDS = Object.freeze({ sonar: true, mymate: true, google: true });

function memberKey(handle) {
  return String(handle || '').trim().toLowerCase();
}

function emptyStore() {
  return { version: STORE_VERSION, members: {} };
}

/** A reason code, never an exception message: the page renders its own sentence for each one. */
function reasonCode(err) {
  if (!err) return 'unavailable';
  if (err.code === 'NO_PASSPHRASE') return 'no_passphrase';
  if (err.code === 'empty_store') return 'no_member';
  if (/decryption failed|not found|unreadable|malformed/i.test(String(err.message || ''))) return 'store_unreadable';
  return 'unavailable';
}

function createMemberSecrets(opts = {}) {
  const file = opts.file || '';
  const passphrase = opts.passphrase || '';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let queue = Promise.resolve();
  let cred = null;

  async function store() {
    if (!cred) cred = await import('../scripts/cred_store.mjs');
    return cred;
  }

  function ready() {
    return Boolean(file && passphrase);
  }

  function reason() {
    if (!file) return 'no_store_path';
    if (!passphrase) return 'no_passphrase';
    return '';
  }

  async function load() {
    if (!ready()) {
      const err = new Error('the member connection store is not configured');
      err.code = passphrase ? 'empty_store' : 'NO_PASSPHRASE';
      throw err;
    }
    const { readStore } = await store();
    if (!fs.existsSync(file)) return emptyStore();
    const data = readStore(file, passphrase).data;
    if (!data || typeof data !== 'object' || !data.members || typeof data.members !== 'object') {
      throw new Error('member connection store is malformed');
    }
    return { version: STORE_VERSION, members: data.members };
  }

  async function save(data) {
    const { writeStoreAtomic } = await store();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeStoreAtomic(file, { version: STORE_VERSION, members: data.members }, passphrase, { format: 'v2' });
  }

  /** Read-modify-write in arrival order, so two connects at once cannot drop one of them. */
  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => { /* the next caller still gets its turn */ });
    return run;
  }

  async function status(handle) {
    const out = {
      ready: ready(), reason: reason(),
      sonar: { connected: false },
      mymate: { connected: false },
      google: { connected: false },
    };
    if (!ready()) return out;
    try {
      const entry = (await load()).members[memberKey(handle)] || {};
      const sonar = entry.sonar;
      if (sonar && typeof sonar.token === 'string' && sonar.token) {
        out.sonar = {
          connected: true,
          email: typeof sonar.email === 'string' ? sonar.email : '',
          name: typeof sonar.name === 'string' ? sonar.name : '',
          verified: sonar.verified === true,
          connected_at: typeof sonar.connected_at === 'string' ? sonar.connected_at : null,
        };
      }
      const mymate = entry.mymate;
      if (mymate && typeof mymate.user === 'string' && mymate.user && typeof mymate.pass === 'string' && mymate.pass) {
        out.mymate = {
          connected: true,
          user: mymate.user,
          connected_at: typeof mymate.connected_at === 'string' ? mymate.connected_at : null,
        };
      }
      const google = entry.google;
      if (google && typeof google.refresh_token === 'string' && google.refresh_token) {
        out.google = {
          connected: true,
          email: typeof google.email === 'string' ? google.email : '',
          connected_at: typeof google.connected_at === 'string' ? google.connected_at : null,
        };
      }
      return out;
    } catch (err) {
      out.ready = false;
      out.reason = reasonCode(err);
      log('Member connection store could not be read', { reason: out.reason });
      return out;
    }
  }

  /** The environment a live pane session gets. Never throws: a pane without it falls back to the org token. */
  async function envFor(handle) {
    if (!ready()) return {};
    try {
      const entry = (await load()).members[memberKey(handle)] || {};
      const out = {};
      if (entry.sonar && typeof entry.sonar.token === 'string' && entry.sonar.token) out.SONAR_TOKEN = entry.sonar.token;
      if (entry.mymate && typeof entry.mymate.user === 'string' && entry.mymate.user
        && typeof entry.mymate.pass === 'string' && entry.mymate.pass) {
        out.MYMATE_USER = entry.mymate.user;
        out.MYMATE_PASS = entry.mymate.pass;
      }
      return out;
    } catch (err) {
      log('Member connection store could not be read for a pane', { reason: reasonCode(err) });
      return {};
    }
  }

  /** The person's Google refresh token, for the pane's own OAuth file. Internal: never an API response. */
  async function googleFor(handle) {
    if (!ready()) return null;
    try {
      const google = (await load()).members[memberKey(handle)] || {};
      const record = google.google;
      if (!record || typeof record.refresh_token !== 'string' || !record.refresh_token) return null;
      return {
        refresh_token: record.refresh_token,
        email: typeof record.email === 'string' ? record.email : '',
        scopes: typeof record.scopes === 'string' ? record.scopes : '',
        connected_at: typeof record.connected_at === 'string' ? record.connected_at : null,
      };
    } catch (err) {
      log('Member Google connection could not be read for a pane', { reason: reasonCode(err) });
      return null;
    }
  }

  /** Store a verified Sonar token. `record.email`/`name` are what Sonar reported for that token. */
  async function setSonar(handle, record) {
    const key = memberKey(handle);
    if (!key) throw new Error('a member handle is required');
    if (!record || typeof record.token !== 'string' || !record.token) throw new Error('a token is required');
    return serial(async () => {
      const data = await load();
      const existing = data.members[key] && typeof data.members[key] === 'object' ? data.members[key] : {};
      data.members[key] = {
        ...existing,
        sonar: {
          token: record.token,
          email: typeof record.email === 'string' ? record.email : '',
          name: typeof record.name === 'string' ? record.name : '',
          sonar_user_id: record.id === undefined || record.id === null ? null : String(record.id),
          verified: record.verified === true,
          connected_at: new Date().toISOString(),
        },
      };
      await save(data);
      return status(key);
    });
  }

  /** Store a MyMate login after the hub has logged in with it. */
  async function setMyMate(handle, record) {
    const key = memberKey(handle);
    if (!key) throw new Error('a member handle is required');
    if (!record || typeof record.user !== 'string' || !record.user) throw new Error('a MyMate user is required');
    if (typeof record.pass !== 'string' || !record.pass) throw new Error('a MyMate password is required');
    return serial(async () => {
      const data = await load();
      const existing = data.members[key] && typeof data.members[key] === 'object' ? data.members[key] : {};
      data.members[key] = {
        ...existing,
        mymate: { user: record.user, pass: record.pass, connected_at: new Date().toISOString() },
      };
      await save(data);
      return status(key);
    });
  }

  /** Store a Google refresh token for this person, after the consent flow proved the address. */
  async function setGoogle(handle, record) {
    const key = memberKey(handle);
    if (!key) throw new Error('a member handle is required');
    if (!record || typeof record.refresh_token !== 'string' || !record.refresh_token) throw new Error('a refresh token is required');
    return serial(async () => {
      const data = await load();
      const existing = data.members[key] && typeof data.members[key] === 'object' ? data.members[key] : {};
      data.members[key] = {
        ...existing,
        google: {
          refresh_token: record.refresh_token,
          email: typeof record.email === 'string' ? record.email : '',
          scopes: typeof record.scopes === 'string' ? record.scopes : '',
          connected_at: new Date().toISOString(),
        },
      };
      await save(data);
      return status(key);
    });
  }

  async function clear(handle, field = 'sonar') {
    const key = memberKey(handle);
    if (!FIELDS[field]) throw new Error('unknown connection');
    return serial(async () => {
      if (!ready()) return status(key);
      const data = await load();
      const entry = data.members[key];
      if (entry && typeof entry === 'object') {
        delete entry[field];
        if (Object.keys(entry).length === 0) delete data.members[key];
        await save(data);
      }
      return status(key);
    });
  }

  /** Handles with one connection set, for the Team page (presence only). */
  async function handlesWith(field) {
    if (!ready() || !FIELDS[field]) return [];
    try {
      const data = await load();
      const has = {
        sonar: (entry) => entry.sonar && typeof entry.sonar.token === 'string' && entry.sonar.token,
        mymate: (entry) => entry.mymate && typeof entry.mymate.user === 'string' && entry.mymate.user,
        google: (entry) => entry.google && typeof entry.google.refresh_token === 'string' && entry.google.refresh_token,
      }[field];
      return Object.entries(data.members)
        .filter(([, entry]) => entry && typeof entry === 'object' && has(entry))
        .map(([handle]) => handle);
    } catch (err) {
      log('Member connection store could not be listed', { reason: reasonCode(err) });
      return [];
    }
  }

  return { ready, reason, status, envFor, googleFor, setSonar, setMyMate, setGoogle, clear, handlesWith, file };
}

module.exports = { createMemberSecrets, FIELDS, memberKey, STORE_VERSION };
