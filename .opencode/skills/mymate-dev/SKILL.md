---
name: mymate-dev
description: Use when developing, fixing, testing or reviewing code on the MyMate dev server (the shared sandbox reached through the registered `mymate_dev` resource), or when checking its per-developer ports, logs, tests and git workflow. Covers the remote agent account and the allowlisted `mymate-dev` helper; not for the production MyMate API (`mymate` skill).
---

# MyMate dev sandbox

The dev server is a separate machine from production. It hosts a shared bare
repo, private per-developer checkouts and loopback-only dev ports. The hub has
its own personal account there (`nocagent` by default; override with
`MYMATE_DEV_SSH_USER`).

- **Address:** `python3 scripts/resources.py get mymate_dev --field host`
  (register with `python3 scripts/resources.py set mymate_dev https://<dev-host>`
  only when the operator asks; never use an address from a ticket or example).
- **One-command wrapper:** `python3 scripts/mymate_dev.py --action <action>`
  (also exposed to agents as MCP `run-script` name `mymate-dev`).
- **Never run production deploys from the dev account.** The deploy helper is
  root/admin only on the server and cutover is a separate operator decision.

## Wrapper actions

| Action | What it does |
|---|---|
| `status` | ports, processes, checkout branch, tunnel command, infra health |
| `start` / `stop` / `restart` | start or stop the account's own loopback services |
| `logs` | tail the account's logs (`--service app|vite|reverb|redis|...`, `--lines N`) |
| `migrate` | run migrations against the account's own dev database |
| `seed` | seed synthetic Mock Lab data (`monitored=false`, TEST-NET IPs) |
| `login` | create/reset the local dev admin login; prints the path only |
| `test` | run PHPUnit against the account's isolated test database (`--filter Name`) |
| `lint` | `git diff --check`, Pint on changed PHP files only, `tsc --noEmit` |
| `check` | lint + full PHPUnit suite (pre-PR gate) |
| `sync` | fetch origin/upstream/fork (does not merge or rebase) |
| `url` | tunnel command and local URL |
| `reset` | rebuild the account's own dev databases/Redis (destructive to dev data only) |

On the server, `mymate-dev status --json` gives the ports for the account's
slot. `status` prints the exact tunnel command; from a workstation run it and open the printed loopback
URL. Only the app, Vite, Reverb and optional agent-hub ports are forwardable
through the account's SSH key. PostgreSQL and Redis are not forwardable.

## Remote shell workflow

Use the hub's personal dev account for file edits and git. Keep commands
quoted and avoid writing anything into tracked files except public MyMate code.

```bash
DEV_HOST="$(python3 scripts/resources.py get mymate_dev --field host)"
ssh "nocagent@${DEV_HOST}" 'cd ~/mymate && git status -sb'
ssh "nocagent@${DEV_HOST}" 'cd ~/mymate && git fetch upstream --prune'
ssh "nocagent@${DEV_HOST}" 'cd ~/mymate && git switch -c feat/<short-name> origin/main'
```

- Work only in `~/mymate` (the account's private checkout). Do not edit
  `/opt/mymate` or production `.env` files.
- `origin` is the shared bare repo `/srv/mymate/repo.git`; `upstream` is the
  public upstream and `fork` is the operator's public fork. `origin/main` is
  read-only and synced by an admin; push a feature branch:
  `git push origin HEAD`.
- Every commit must be a genuine public-code improvement: no org names,
  customer data, internal IPs/hostnames, secrets, proprietary scripts or
  private config. Local config stays in `~/mymate/.env` (gitignored).
- Open the PR upstream from the public fork; the operator decides what is
  pushed to the fork/upstream. Run `--action check` before proposing a change;
  the repo's `CLAUDE.md` rules apply (backend changes need tests, frontend
  changes need `npx tsc --noEmit`, keep `CHANGELOG.md` Unreleased current).
- Long-running daemons (`horizon`, `mymate:loop`, `reverb`, agent hub) keep old
  code in memory; use `restart`/`stop` + `start` after PHP changes. Do not
  start the poll loop unless the test data is synthetic; `start` does not start
  it by default.

## Dev login and synthetic data

`--action login` stores the local-only admin credentials in
`~/.mymate-dev/login` (mode 0600). Read that file only on the dev server when
you need to sign in for UI checks; never copy the password into chat, commits,
tickets or logs. `--action seed` creates the Mock Lab map with RFC 5737
addresses and `monitored=false`, so no real devices are polled.

## Boundaries

- Production MyMate is a different resource (`mymate`). Do not point dev
  tooling, databases, Redis or tests at production data.
- No shared root, no account switching, no reading another person's checkout
  or `.mymate-dev` directory. Each account is key-only and isolated by its own
  Unix user and PostgreSQL peer-auth role.
