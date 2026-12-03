---
name: shift-handoff
description: Use when a shift ends, or the operator asks what is in progress and what happened, and the next person should not have to read the whole ticket queue. Covers drafting the handoff from claims, the decision log and the peak queue, adding a note, and what belongs in a handoff versus what stays in the ticket.
---

# Shift handoff — what the next person needs

Three things the next person cannot see from the ticket list: what is being worked right now, what just
happened that did not produce a comment, and what is waiting for the peak window.

## Draft it

```bash
python3 scripts/handoff.py draft [--hours 12] [--json]
```

It prints Markdown drawn from records that already exist:

- **In progress** — active claims (`scripts/claims.py`): ticket, holder, expiry, the note the holder wrote.
- **Ticket outcomes** — counts by status for the last N hours, from `logs/decisions/`.
- **Worth reading** — bounces, feedback and `needs_human` outcomes with their note, newest last.
- **Queued for the peak window** — tickets in `logs/pending_peak_checks.json`.

`--json` prints the same data for a dashboard or a script. Nothing is posted by the draft.

## Post it

Load the `google-chat` skill and send the draft as the handoff message when the operator asks for it. Keep
the draft's wording: it is generated from the record, so a claim it lists is a claim that exists.

## Add what the record does not know

```bash
python3 scripts/handoff.py note "Tower 12 backhaul btest fails after 40%; watched twice, no ticket yet"
python3 scripts/handoff.py show [--date YYYY-MM-DD]
```

The note lands in `logs/handoff/<date>.md` with your handle and the time. Use it for things that are true
but are not a ticket decision yet: a pattern you noticed, a device you are watching, a vendor callback you
are waiting for. One or two sentences per line.

## What belongs where

| Put it in | When |
|---|---|
| the ticket's comments | anything the customer, CS or the next analyst must see about that ticket |
| a handoff note | context that is not a decision and would be noise on the ticket |
| a claim note | what you are actively doing, for the length of the claim |
| the decision log (`decision-feedback`) | a judgement about a past decision turning out right or wrong |

## Do not

- Do not invent a summary. If the draft is empty, the shift was quiet: say that.
- Do not copy ticket bodies or customer details into the handoff; reference the ticket id.
- Do not release a claim you are handing over until the next person has taken it, so it never looks unowned
  in the gap.
