---
name: team-claims
description: Use when you are about to work a ticket and more than one person or agent may be looking at it — check the shared claim record, take the ticket, release it when done, and understand why a claimed ticket is left alone. Covers the CLI, the hub versus local record, expiry, batch runs and the claimed_by escalation.
---

# Team claims — one person on a ticket

A claim says "I am working this". It is not a ticket status, it changes nothing in Sonar, and it is not a
lock on a device: it stops a colleague (or a batch run) from re-analysing the same ticket and posting a
second comment or a second bounce at the same moment.

## The three commands you need

```bash
python3 scripts/claims.py check <ticket_id>     # exit 0 free or yours, 1 held by someone else
python3 scripts/claims.py claim <ticket_id> [--note "<what you are doing>"]
python3 scripts/claims.py release <ticket_id>
```

- `check` prints `free:`, `yours:` or `held by <handle> until <time>`.
- `claim` takes the ticket for you and renews it if it is already yours. Exit 1 means somebody else holds
  it — that is the answer, not a reason to retry with different arguments.
- `release` only works for the holder. `--force` exists for a lead and needs `python3 scripts/team.py can admin`
  to pass; a viewer or tech is refused.

Also useful:

```bash
python3 scripts/claims.py list [--json]         # everything active right now
python3 scripts/claims.py sweep                 # drop expired claims (the other commands do this too)
```

## What to do when a ticket is claimed

1. Print the holder and the expiry. Do not guess why they have it.
2. Post no comment, change no group or category, touch no device.
3. Return `needs_human` with `escalation_reason` `claimed_by` and `claimed_by:<handle>` in `evidence`.
4. Move on to the next ticket. In a batch, the earlier ticket's result is unchanged; do not retry later in
   the same run.

Never release somebody else's claim to unblock yourself. If the holder is gone and the ticket is urgent, a
lead releases it; that is a conversation, not an agent decision.

## Where the record lives

| `NOC_BROKER_URL` | Record | Who may read it |
|---|---|---|
| set | the hub, `GET/POST/DELETE /api/v1/claims` | anyone with a personal broker token |
| not set | `logs/claims.json` on this machine | anyone who can read the file |

The hub path authenticates with `NOC_BROKER_TOKEN` (a personal token from
`python3 scripts/team.py token issue <handle>`). The token is never printed by a script and never belongs in
a tracked file, a commit or chat.

A claim expires on its own (`CLAIM_TTL_MINUTES`, default 120 minutes) so a crashed run cannot hold a ticket
for ever. Renewing is just claiming again.

## Batch runs

The webhook server checks the record before it starts a batch and removes claimed tickets. A removed ticket
is recorded as `needs_human` with `escalation_reason` `claimed_by`, so it appears in the decision log and
`/api/v1/state` instead of silently disappearing. Batch runs claim as `batch:<job>` and their claims never
block the next batch.

## Limits worth knowing

- A claim is advisory against a person who edits Sonar directly; it cannot stop that.
- Two agents claiming at the same instant on two different machines: the hub is the arbiter, the local file
  is not shared between machines.
- Do not claim a whole shift of tickets up front. Claim the ticket you are working now.
