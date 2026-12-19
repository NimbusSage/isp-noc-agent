#!/usr/bin/env node
// proxmox_query.mjs - read-only Proxmox VE API questions, one call per question, compact JSON out.
//
// Every request is an HTTPS GET to the registered datacenter API. There is no write endpoint here:
// users, groups, roles, ACLs and effective permissions are read for inspection and PAM-parity planning,
// never changed. A Proxmox API token cannot open a shell or run commands inside a guest; see the
// proxmox skill for that boundary.
//
// Usage:
//   node scripts/proxmox_query.mjs datacenters                 registered proxmox* resources + token presence
//   node scripts/proxmox_query.mjs version [--dc <resource>]   API version and reachability
//   node scripts/proxmox_query.mjs users [--dc <resource>]     users, enabled state, groups, token IDs
//   node scripts/proxmox_query.mjs groups [--dc <resource>]    groups and their members
//   node scripts/proxmox_query.mjs roles [--dc <resource>]     roles and their privileges
//   node scripts/proxmox_query.mjs acl [--dc <resource>]       every ACL row the token can read
//   node scripts/proxmox_query.mjs domains [--dc <resource>]   authentication realms (pam, pve, ...)
//   node scripts/proxmox_query.mjs status [--dc <resource>]    cluster quorum and node online state
//   node scripts/proxmox_query.mjs guests [--dc <resource>]    VMs and containers (cluster resources)
//   node scripts/proxmox_query.mjs permissions [<userid>] [--dc <resource>]
//                                                              effective permissions of the token (or one user)
//   node scripts/proxmox_query.mjs user <userid> [--dc <resource>]
//                                                              one user + groups + ACLs + roles + effective permissions
//
// The default datacenter resource name is "proxmox". Extra datacenters are registered as
// "proxmox_<name>" (scripts/resources.py set proxmox_<name> https://<pve-host>:8006). Token credentials
// come from the environment (or .env, read by this script): <RESOURCE_UPPER>_TOKEN_ID and
// <RESOURCE_UPPER>_TOKEN_SECRET, for example PROXMOX_TOKEN_ID / PROXMOX_TOKEN_SECRET or
// PROXMOX_HQ_TOKEN_ID / PROXMOX_HQ_TOKEN_SECRET. An optional <RESOURCE_UPPER>_CA_FILE verifies the TLS
// certificate; without it the check is skipped for the request because PVE often uses a self-signed
// certificate (same rule as the MyMate helper).
//
// Read-only token setup: a privilege-separated API token for a dedicated PVE user, with PVEAuditor at
// "/" on BOTH the user and the token (a separated token's power is the intersection of the two). A
// token whose user is not allowed to read users/ACLs gets HTTP 403; the script reports that status.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getResource, resolveResource, loadCatalog } from './resources.mjs';
import { parseDotenvValue } from './cred_store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_LIST = 500;
const MAX_PERMISSION_PATHS = 200;
const MAX_API_MESSAGE_CHARS = 200;
const DC_RE = /^[a-z][a-z0-9_]{0,40}$/;
const USERID_RE = /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$/;
const TOKEN_ID_RE = /^[A-Za-z0-9_.@-]+![A-Za-z0-9_.-]+$/;
const DEFAULT_DC = 'proxmox';
const CAUTION =
  'PVE ACLs control GUI/API actions only. A PAM Linux account gets shell access from the node OS account and sudo rules, not from this ACL.';
const EMPTY_READ_WARNING =
  'Empty list: PVE hides rows a token cannot read. Grant PVEAuditor on / (includes Sys.Audit) to BOTH the user and the privilege-separated token.';

function envValue(name) {
  const direct = process.env[name];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const dotenv = (process.env.NOC_DOTENV || '').trim() || resolve(ROOT, '.env');
  try {
    return parseDotenvValue(readFileSync(dotenv, 'utf8'), name).trim();
  } catch {
    return '';
  }
}

function envNames(dc) {
  const prefix = dc.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return {
    tokenId: `${prefix}_TOKEN_ID`,
    tokenSecret: `${prefix}_TOKEN_SECRET`,
    caFile: `${prefix}_CA_FILE`,
  };
}

function credentialsFor(dc) {
  const names = envNames(dc);
  const tokenId = envValue(names.tokenId);
  const tokenSecret = envValue(names.tokenSecret);
  if (!tokenId || !tokenSecret) {
    throw new Error(`missing ${names.tokenId} / ${names.tokenSecret}; set them with scripts/env_set.py (do not paste a secret into chat)`);
  }
  if (!TOKEN_ID_RE.test(tokenId)) {
    throw new Error(`${names.tokenId} is not a PVE token ID (expected user@realm!tokenname)`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(tokenSecret)) {
    throw new Error(`${names.tokenSecret} contains whitespace or control characters`);
  }
  return { tokenId, tokenSecret, caFile: envValue(names.caFile) };
}

function cleanMessage(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_API_MESSAGE_CHARS);
}

function apiErrorDetail(text) {
  try {
    const body = JSON.parse(text);
    if (typeof body?.message === 'string' && body.message.trim()) return cleanMessage(body.message);
    if (body?.errors && typeof body.errors === 'object') {
      const parts = Object.entries(body.errors).map(([k, v]) => `${k}: ${cleanMessage(String(v))}`);
      if (parts.length) return cleanMessage(parts.join('; '));
    }
  } catch {
    // Not JSON: no API message to report.
  }
  return '';
}

// One read-only GET against <base>/api2/json<apiPath>. The token goes only in the Authorization header:
// never in a URL, error, or log line.
function proxmoxGet(dc, apiPath, { timeoutMs = 20000 } = {}) {
  if (!apiPath.startsWith('/') || apiPath.includes('..')) throw new Error('invalid API path');
  const base = getResource(dc);
  const { tokenId, tokenSecret, caFile } = credentialsFor(dc);
  let url;
  try {
    url = new URL(`${base}/api2/json${apiPath}`);
  } catch {
    throw new Error(`${dc}: registered URL is not a valid http(s) URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`${dc}: registered URL must be http(s)`);
  const u = url;
  const mod = u.protocol === 'https:' ? https : http;
  const ca = caFile ? readFileSync(caFile) : null;
  const headers = {
    Accept: 'application/json',
    Authorization: `PVEAPIToken=${tokenId}=${tokenSecret}`,
  };
  return new Promise((resolvePromise, reject) => {
    const req = mod.request(
      {
        method: 'GET',
        host: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers,
        // A PVE install usually has a self-signed certificate. Pin it with <PREFIX>_CA_FILE when available.
        ...(u.protocol === 'https:' ? { rejectUnauthorized: ca !== null, ...(ca ? { ca } : {}) } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new Error(`Proxmox response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const pathOnly = apiPath.split('?')[0];
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const detail = apiErrorDetail(text);
            reject(new Error(`Proxmox GET ${pathOnly} failed: HTTP ${res.statusCode}${detail ? ` (${detail})` : ''}`));
            return;
          }
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            reject(new Error(`Proxmox GET ${pathOnly} returned non-JSON`));
            return;
          }
          if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'data')) {
            reject(new Error(`Proxmox GET ${pathOnly} response had no data field`));
            return;
          }
          resolvePromise(body.data);
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Proxmox request timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    req.end();
  });
}

const asBool = (v, fallback = false) => {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  return Number(v) !== 0;
};

function listFromObjectOrArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([id, row]) => ({ id, ...(row && typeof row === 'object' ? row : {}) }));
  }
  return [];
}

function splitList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

function userRow(u) {
  return {
    userid: String(u.userid ?? ''),
    enable: asBool(u.enable, true),
    expire: Number(u.expire ?? 0),
    groups: splitList(u.groups),
    comments: u.comment ? cleanMessage(String(u.comment)) : null,
    tokens: listFromObjectOrArray(u.tokens).map((t) => ({
      tokenid: String(t.tokenid ?? t.id ?? ''),
      privsep: asBool(t.privsep, true),
      expire: t.expire === undefined ? null : Number(t.expire),
      comment: t.comment ? cleanMessage(String(t.comment)) : null,
    })),
  };
}

function aclRow(a) {
  return {
    path: String(a.path ?? ''),
    type: String(a.type ?? ''),
    ugid: String(a.ugid ?? ''),
    roleid: String(a.roleid ?? ''),
    propagate: asBool(a.propagate, true),
  };
}

function roleRows(roles) {
  return listFromObjectOrArray(roles)
    .map((r) => ({
      role: String(r.roleid ?? r.role ?? r.id ?? ''),
      privileges: String(r.privs ?? r.privileges ?? '').split(/[,\s]+/).filter(Boolean).sort(),
    }))
    .filter((r) => r.role)
    .sort((a, b) => a.role.localeCompare(b.role));
}

function groupRows(groups) {
  return listFromObjectOrArray(groups)
    .map((g) => ({
      groupid: String(g.groupid ?? g.group ?? g.id ?? ''),
      comment: g.comment ? cleanMessage(String(g.comment)) : null,
      users: splitList(g.users).sort(),
    }))
    .filter((g) => g.groupid)
    .sort((a, b) => a.groupid.localeCompare(b.groupid));
}

function permissionPaths(perms) {
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return [];
  return Object.entries(perms)
    .map(([path, privs]) => {
      const entries = privs && typeof privs === 'object' ? Object.entries(privs) : [];
      return {
        path,
        privileges: entries.map(([p]) => p).sort(),
        not_propagated: entries.filter(([, v]) => Number(v) === 0).map(([p]) => p).sort(),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

function registeredDatacenterNames() {
  const names = new Set(['proxmox']);
  try {
    for (const name of Object.keys(loadCatalog())) {
      if (/^proxmox(_[a-z0-9_]+)?$/.test(name)) names.add(name);
    }
  } catch {
    // Catalog unreadable: the default name still gets checked.
  }
  const profilePath = (process.env.NOC_PROFILE_FILE || '').trim() || resolve(ROOT, 'site-pack', 'profile.json');
  try {
    const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
    for (const name of Object.keys(profile?.resources || {})) {
      if (/^proxmox(_[a-z0-9_]+)?$/.test(name)) names.add(name);
    }
  } catch {
    // No profile on this machine: datacenters will show as unregistered.
  }
  return [...names].sort();
}

function parseOptions(argv) {
  let dc = DEFAULT_DC;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dc') {
      const value = argv[i + 1];
      if (!value || !DC_RE.test(value)) throw new Error('--dc needs a resource name like proxmox or proxmox_<name>');
      dc = value;
      i++;
    } else if (argv[i].startsWith('--')) {
      throw new Error(`unknown option ${argv[i]}`);
    } else {
      rest.push(argv[i]);
    }
  }
  return { dc, rest };
}

export async function run(argv) {
  const { dc, rest } = parseOptions(argv);
  const [cmd, arg] = rest;
  const commands = ['datacenters', 'version', 'users', 'groups', 'roles', 'acl', 'domains', 'status', 'guests', 'permissions', 'user'];
  if (!cmd || !commands.includes(cmd)) {
    throw new Error('usage: proxmox_query.mjs datacenters|version|users|groups|roles|acl|domains|status|guests|permissions [<userid>]|user <userid> [--dc <resource>]');
  }
  if (cmd === 'datacenters') {
    if (arg) throw new Error('datacenters takes no argument');
    const rows = registeredDatacenterNames().map((name) => {
      let resolved;
      try {
        resolved = resolveResource(name);
      } catch (e) {
        resolved = { name, value: '', source: '', problems: [e instanceof Error ? e.message : 'unreadable'] };
      }
      const names = envNames(name);
      return {
        resource: name,
        url: resolved.value || null,
        source: resolved.source || null,
        registered: Boolean(resolved.value),
        token_id_env: names.tokenId,
        token_secret_env: names.tokenSecret,
        token_id_set: Boolean(envValue(names.tokenId)),
        token_secret_set: Boolean(envValue(names.tokenSecret)),
        problems: resolved.problems || [],
      };
    });
    return {
      datacenters: rows,
      note: 'Register with scripts/resources.py set <resource> <url>; set token values with scripts/env_set.py. No secret value is printed.',
    };
  }
  if (cmd === 'user') {
    if (!arg || !USERID_RE.test(arg)) throw new Error('user needs a userid like <name>@<realm>');
  } else if (cmd === 'permissions') {
    if (arg && !USERID_RE.test(arg)) throw new Error('permissions takes an optional userid like <name>@<realm>');
  } else if (arg) {
    throw new Error(`${cmd} takes no positional argument`);
  }

  if (cmd === 'version') {
    const data = await proxmoxGet(dc, '/version');
    return { datacenter: dc, version: data?.version ?? null, release: data?.release ?? null };
  }
  if (cmd === 'permissions') {
    const data = await proxmoxGet(dc, `/access/permissions${arg ? `?userid=${encodeURIComponent(arg)}` : ''}`);
    const paths = permissionPaths(data);
    return {
      datacenter: dc,
      userid: arg || 'self',
      total_paths: paths.length,
      paths: paths.slice(0, MAX_PERMISSION_PATHS),
      truncated: paths.length > MAX_PERMISSION_PATHS,
      ...(paths.length ? {} : { warning: EMPTY_READ_WARNING }),
      ...(arg ? {} : { note: 'Effective permissions of the token making this request.' }),
    };
  }
  if (cmd === 'users') {
    const data = await proxmoxGet(dc, '/access/users?full=1');
    const users = listFromObjectOrArray(data).map(userRow).sort((a, b) => a.userid.localeCompare(b.userid));
    return {
      datacenter: dc,
      total: users.length,
      users: users.slice(0, MAX_LIST),
      truncated: users.length > MAX_LIST,
      ...(users.length ? {} : { warning: EMPTY_READ_WARNING }),
    };
  }
  if (cmd === 'groups') {
    const data = await proxmoxGet(dc, '/access/groups');
    const groups = groupRows(data);
    return {
      datacenter: dc,
      total: groups.length,
      groups: groups.slice(0, MAX_LIST),
      truncated: groups.length > MAX_LIST,
      ...(groups.length ? {} : { warning: EMPTY_READ_WARNING }),
    };
  }
  if (cmd === 'roles') {
    const data = await proxmoxGet(dc, '/access/roles');
    const roles = roleRows(data);
    return { datacenter: dc, total: roles.length, roles: roles.slice(0, MAX_LIST), truncated: roles.length > MAX_LIST };
  }
  if (cmd === 'acl') {
    const data = await proxmoxGet(dc, '/access/acl');
    const acls = listFromObjectOrArray(data).map(aclRow).sort((a, b) =>
      a.path.localeCompare(b.path) || a.type.localeCompare(b.type) || a.ugid.localeCompare(b.ugid) || a.roleid.localeCompare(b.roleid));
    return {
      datacenter: dc,
      total: acls.length,
      acls: acls.slice(0, MAX_LIST),
      truncated: acls.length > MAX_LIST,
      ...(acls.length ? {} : { warning: EMPTY_READ_WARNING }),
    };
  }
  if (cmd === 'domains') {
    const data = await proxmoxGet(dc, '/access/domains');
    const realms = listFromObjectOrArray(data).map((r) => ({
      realm: String(r.realm ?? r.realmid ?? ''),
      type: String(r.type ?? ''),
      comment: r.comment ? cleanMessage(String(r.comment)) : null,
    })).filter((r) => r.realm).sort((a, b) => a.realm.localeCompare(b.realm));
    return { datacenter: dc, total: realms.length, realms };
  }
  if (cmd === 'status') {
    const data = await proxmoxGet(dc, '/cluster/status');
    const rows = listFromObjectOrArray(data).map((r) => ({
      type: String(r.type ?? ''),
      name: String(r.name ?? ''),
      online: r.online === undefined ? null : asBool(r.online),
      quorate: r.quorate === undefined ? null : asBool(r.quorate),
    }));
    return { datacenter: dc, status: rows };
  }
  if (cmd === 'guests') {
    const data = await proxmoxGet(dc, '/cluster/resources?type=vm');
    const guests = listFromObjectOrArray(data)
      .map((r) => ({
        id: String(r.id ?? ''),
        type: String(r.type ?? ''),
        node: String(r.node ?? ''),
        vmid: r.vmid === undefined ? null : Number(r.vmid),
        name: r.name ? cleanMessage(String(r.name)) : null,
        status: String(r.status ?? ''),
        pool: r.pool ? String(r.pool) : null,
        template: r.template === undefined ? false : asBool(r.template),
      }))
      .sort((a, b) => (a.vmid ?? 0) - (b.vmid ?? 0));
    return { datacenter: dc, total: guests.length, guests: guests.slice(0, MAX_LIST), truncated: guests.length > MAX_LIST };
  }

  // cmd === 'user': one request per view, combined into the parity input the operator needs.
  const userid = arg;
  const [usersData, groupsData, aclData, rolesData, permsData] = await Promise.all([
    proxmoxGet(dc, '/access/users?full=1'),
    proxmoxGet(dc, '/access/groups'),
    proxmoxGet(dc, '/access/acl'),
    proxmoxGet(dc, '/access/roles'),
    proxmoxGet(dc, `/access/permissions?userid=${encodeURIComponent(userid)}`),
  ]);
  const users = listFromObjectOrArray(usersData).map(userRow);
  const user = users.find((u) => u.userid === userid) || null;
  const groups = groupRows(groupsData);
  const memberGroups = groups
    .filter((g) => g.users.includes(userid) || (user && user.groups.includes(g.groupid)))
    .map((g) => g.groupid);
  const acls = listFromObjectOrArray(aclData).map(aclRow);
  const directAcls = acls.filter((a) => a.type === 'user' && a.ugid === userid);
  const groupAcls = acls.filter((a) => a.type === 'group' && memberGroups.includes(a.ugid));
  const tokenAcls = acls.filter((a) => a.type === 'token' && a.ugid.startsWith(`${userid}!`));
  const allRoleIds = [...new Set([...directAcls, ...groupAcls, ...tokenAcls].map((a) => a.roleid))].sort();
  const allRoles = Object.fromEntries(roleRows(rolesData).map((r) => [r.role, r.privileges]));
  const roles = Object.fromEntries(allRoleIds.map((role) => [role, allRoles[role] ?? null]));
  const allPerms = permissionPaths(permsData);
  return {
    datacenter: dc,
    userid,
    user,
    groups: memberGroups,
    direct_acls: directAcls,
    group_acls: groupAcls,
    token_acls: tokenAcls,
    roles,
    effective_permissions: {
      total_paths: allPerms.length,
      paths: allPerms.slice(0, MAX_PERMISSION_PATHS),
      truncated: allPerms.length > MAX_PERMISSION_PATHS,
    },
    caution: CAUTION,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  run(process.argv.slice(2))
    .then((out) => {
      console.log(JSON.stringify(out, null, 2));
    })
    .catch((err) => {
      console.error(`proxmox_query: ${err instanceof Error ? err.message : 'unknown error'}`);
      process.exit(1);
    });
}
