---
name: repo-auto-update
description: Use when a run starts, or when a checkout may be older than the commit the team pushed — it moves this repository forward to the upstream commit with a fast-forward only, or returns the one reason a person must settle first. Covers the statuses, exit codes, restart rules and what never to do by hand.
---

# Repo Auto-Update — one safe fast-forward, or a clear reason to stop

The team pushes to one branch. Every checkout that runs agents should stand on that branch, so a
fix lands when a tech starts a run instead of when someone remembers to pull. This skill is the
procedure; `scripts/self_update.py` does the work.

## Start of a run

```bash
python3 scripts/self_update.py --json      # one call, cheap, throttled to every 10 minutes
```

Read `status`:

| status | what it means | what you do |
|--------|---------------|-------------|
| `up_to_date` | this checkout is the newest commit | nothing, continue |
| `throttled` | a check ran within the interval | nothing, continue |
| `unreachable` | no network, no permission, or the remote is gone | nothing, continue; the checkout still works |
| `disabled` | `NOC_SELF_UPDATE=off` on this machine | nothing, continue |
| `update_available` | the branch has newer commits | `--apply` before the first ticket |
| `blocked` | a gate refused; `reason` and `next` say why | report it to the user, then carry on with the run |
| `failed` | a git command failed; nothing was merged | report it, carry on |
| `updated` | the checkout moved (`previous` → `to`) | read `restart_required` and `deps_changed` below |

```bash
python3 scripts/self_update.py --apply     # the fast-forward itself
```

`--apply` re-checks every gate under a lock, then runs exactly one `git merge --ff-only`. There is no
step between the checks and the merge where another agent can slip a file in.

## After `updated`

- `restart_required: yes` — a file under `server/` changed, so the running service still runs the old
  code. Say so in one line. On a hub where the operator agreed to it, run it the same way:
  `python3 scripts/self_update.py --apply --restart-unit noc-agent`. Otherwise the operator restarts.
- `rebuild_required: yes` — `mcp-server/` changed; it needs `npm run build` in `mcp-server/`. You do not
  run builds; report it.
- `deps_changed: yes` — a `package.json` or lock file changed. Nobody but the operator installs packages.
- New skills and new agent instructions take effect on the next run, not this one. Finish the current
  ticket on the tree you started with if the update touched a skill you are already following.

## When it says `blocked`

The refusal is the correct answer; do not work around it. Report `reason`, `detail` and `next` in one or
two sentences, then continue the run on the current tree (batch runs: `needs_human`).

| reason | what happened | the person's move |
|--------|---------------|-------------------|
| `dirty` | tracked files have uncommitted changes | commit them, or undo them |
| `diverged` | this checkout has commits the remote does not have | decide: push them, or drop them |
| `worktree` | a linked worktree, not the main checkout | update the main checkout |
| `mid-op` | a merge, rebase, cherry-pick, revert or bisect is open | finish it, or `git rebase --abort` |
| `detached` | HEAD is on no branch | check out `master` |
| `unsigned` | `--require-signature` was set and the commit has no valid signature | check who pushed it |
| `busy` | another run holds the lock | wait a few seconds, run again |

Never use `git pull`, `git reset`, `git checkout`, `git stash`, `git clean` or `--no-verify` to get past a
block, and never edit a file to make a conflict disappear. In this checkout the operator settles those,
usually in a worktree.

## What a fast-forward never touches

`.env`, `site-pack/`, `mcp-server/config/credentials*` and `backups/` are ignored by git, so an update
cannot change them. It also does not install anything, restart anything (without `--restart-unit`), or
write outside the checkout except this state file inside the git directory:
`<git dir>/nocagent-self-update.json` (`last_check`, `previous`, `current`).

## Settings

From the environment, then `.env` (see `.env.example`, section "Updates"):

- `NOC_SELF_UPDATE` — `off` disables the check on this machine (a pinned or air-gapped box)
- `NOC_UPDATE_REMOTE` — remote name, default `origin` (never a URL: a URL can carry a token)
- `NOC_UPDATE_BRANCH` — branch, default: the upstream of `HEAD`, else `master`
- `NOC_SELF_UPDATE_INTERVAL_MIN` — throttle for a plain check, default `10`

`--force` checks now, `--require-signature` refuses any commit git cannot verify,
`--restart-unit UNIT` restarts one systemd unit after a successful update.

## Exit codes

`0` up to date / updated / throttled / unreachable / disabled · `2` usage · `3` blocked (a person must
decide) · `4` a git command failed · `5` the checkout moved but the new tree failed its own sanity check
(Python under `scripts/` does not compile, or `server/index.js` has a syntax error) — report that loudly
and name the `previous` commit.

## Hub rollout

The hub is the same script. Two ways to make its updates land by themselves: a systemd timer that runs
`--apply --restart-unit noc-agent` (crontab syntax in `docs/operations.md`), or the agent rule above at
the start of each run. The version a hub serves can be compared against what a tech runs with
`--json` on both (`to`, `from`).
