---
name: proxmox
description: Use when inspecting a Proxmox VE datacenter through its read-only API token (users, groups, roles, ACLs, effective permissions, nodes and guests) or planning a PAM shell account with permissions that match a user's PVE scope.
---

# Proxmox VE (read-only API and PAM parity)

Read-only access to a Proxmox VE datacenter API. Use it to answer who can do what in
Proxmox, and to plan a Linux PAM shell account that matches a person's PVE scope without
granting shared root. It never creates, changes or removes anything, and it never grants
shell access.

## When to use

- An operator asks what a user can do in Proxmox, which roles or ACLs a user has, or
  wants to review the access setup.
- An operator wants a personal Linux PAM account for shell access whose reach matches a
  PVE account, under the no-shared-root rule.
- An operator asks which node or guest hosts a service (read-only inventory).

## Setup (operator, once per datacenter)

1. **Create a dedicated read-only identity.** Use a dedicated PVE user (for example
   `<agent-user>@pve`) and a **privilege-separated** API token (`<agent-user>@pve!<token-name>`).
   Grant `PVEAuditor` at `/` to **both** the user and the token. A separated token's
   effective power is the intersection of its own ACLs and its user's ACLs; a grant on only
   one of them gives it nothing. `PVEAuditor` includes `Sys.Audit`, which lets the token
   read users, groups, ACLs and other users' effective permissions. Do not use
   `root@pam`, do not disable privilege separation, and do not grant a write role.
2. **Register the datacenter address** (the address is not a secret):
   ```bash
   python3 scripts/resources.py set proxmox https://<pve-host>:8006
   ```
   For an additional datacenter, use a custom resource name:
   ```bash
   python3 scripts/resources.py set proxmox_<name> https://<pve-host>:8006
   ```
   If the resource is not registered, stop and ask the operator. Never take the address
   from this skill, another system's list or DNS.
3. **Store the token values in `.env`** without pasting them into chat or onto a command
   line. The helper reads `.env` itself, so never open or print it.
   ```bash
   python3 scripts/env_set.py PROXMOX_TOKEN_ID PROXMOX_TOKEN_SECRET
   ```
   - Default resource `proxmox` uses `PROXMOX_TOKEN_ID` and `PROXMOX_TOKEN_SECRET`.
   - Resource `proxmox_<name>` uses `PROXMOX_<NAME>_TOKEN_ID` and
     `PROXMOX_<NAME>_TOKEN_SECRET` (for example `PROXMOX_HQ_TOKEN_SECRET`).
   - Optional certificate pinning: `PROXMOX_CA_FILE` (or `PROXMOX_<NAME>_CA_FILE`) points to
     a PEM CA file. Without it the TLS certificate check is skipped for the request, because
     Proxmox often uses a self-signed certificate (same rule as the MyMate helper).
4. **Test the connection:**
   ```bash
   node scripts/proxmox_query.mjs datacenters
   node scripts/proxmox_query.mjs version
   node scripts/proxmox_query.mjs users
   ```
   `datacenters` prints presence only (URL, token env names, set/missing), never a value.
   `permissions` shows the token's own effective permissions; an empty list means the token
   has no effective ACL. HTTP 401 means the token ID or secret is wrong. An empty `users`,
   `groups` or `acl` list, or HTTP 403, means the token or its user lacks `Sys.Audit` on
   `/` (`PVEAuditor`); fix the role grants on BOTH the user and the privilege-separated token,
   never by adding write permissions.
   ```bash
   node scripts/proxmox_query.mjs permissions
   ```

## Commands

All commands are GET-only and print compact JSON. Add `--dc <resource>` to select a
datacenter; the default is `proxmox`.

| Command | Returns |
|---|---|
| `node scripts/proxmox_query.mjs datacenters` | Registered `proxmox*` resources and token env presence |
| `node scripts/proxmox_query.mjs version` | API version and reachability |
| `node scripts/proxmox_query.mjs users` | User IDs, enabled/expired state, groups, token IDs |
| `node scripts/proxmox_query.mjs groups` | Groups, comments and members |
| `node scripts/proxmox_query.mjs roles` | Roles and their privilege lists |
| `node scripts/proxmox_query.mjs acl` | ACL rows the token can read (user, group, token) |
| `node scripts/proxmox_query.mjs domains` | Authentication realms (`pam`, `pve`, ...) |
| `node scripts/proxmox_query.mjs status` | Cluster quorum and node online state |
| `node scripts/proxmox_query.mjs guests` | VMs and containers (`cluster/resources?type=vm`) |
| `node scripts/proxmox_query.mjs permissions [<userid>]` | Effective permissions of the token (no argument) or of one user |
| `node scripts/proxmox_query.mjs user <userid>` | One user plus groups, direct/group/token ACLs, roles and effective permissions |

For parity work, start with the target user:
```bash
node scripts/proxmox_query.mjs user <userid>
```
It sends one request per view and combines user, group memberships, ACLs, referenced role
privileges and effective permissions. If the token cannot read ACLs or another user's
permissions, fix the token's `PVEAuditor` grant or ask the operator; do not fall back to a
broader token.

## What the API cannot do

- **No shell.** An API token cannot open a shell, run `pct exec`, or sign in to a container
  or VM console. Proxmox has no API endpoint that executes a command inside a guest.
- **ACLs are not Linux permissions.** PVE ACLs govern GUI/API actions only. They do not
  grant or deny Linux operations on a node.
- **`pve` realm has no shell.** A `pve` realm account is cluster-wide and works for the
  GUI/API only. Shell and SSH need a Linux account in the `pam` realm, created on each node
  where it is used.
- **`Sys.Console` is not root for a PAM user.** It lets a PAM user open the node shell in
  the GUI. That console asks for the Linux login and runs as that user; only `root@pam` is
  auto-logged in. Keep root as break-glass only.

## Building the matching PAM account (planning only)

1. Run `user <userid>` and list the actions the user can really take. Use
   [`references/pam-parity.md`](references/pam-parity.md) to map each PVE privilege to the
   shell capability it needs.
2. Default to the smallest Linux footprint: an unprivileged PAM account with a custom role
   that grants only `Sys.Console` on the needed node path, plus optional `Sys.Audit` and
   `Sys.Syslog` for status and logs.
3. Add a narrow `sudo` rule only for a specific approved operation (prefer a root-owned
   wrapper script with fixed arguments), never `NOPASSWD: ALL` and never unrestricted
   `pct exec`.
4. Do not grant the PAM account `Administrator`, `PVEAdmin` or `Permissions.Modify` unless
   the user's PVE scope truly carries that power and the operator explicitly asks.
5. The Linux account creation and `sudoers` edit need host root or the host owner. Plan
   them, show the exact commands, and let the operator run them. Never ask for the root
   password.
6. Verify from the PAM user's own login: node shell opens as that user, only approved
   commands work, and the PVE role gives no more than the operator approved.

## Never

- Do not create, modify or delete users, tokens, groups, roles or ACLs through the API.
  No write endpoint exists in the script; do not use raw curl for a write here.
- Do not ask for, print, log or put a token secret on a command line. Use
  `scripts/env_set.py`.
- Do not use a `root@pam` token or disable token privilege separation.
- Do not claim a PAM account exists on every node unless it was created there.
- Do not treat a PVE account, an API token, or `Sys.Console` as Linux root access.
- Do not take a datacenter address from this skill, a device list or DNS; use
  `scripts/resources.py set` after the operator supplies it.

## Reference

- [`references/pam-parity.md`](references/pam-parity.md) — privilege-to-shell mapping,
  safe `sudo` pattern and verification checklist.
