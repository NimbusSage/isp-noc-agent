---
name: decision-feedback
description: Use when a past decision turned out right or wrong — a duplicate that was not a duplicate, an IHN bounce that came back, a category that misled the next analyst — and that lesson should reach the metrics and the thresholds instead of being lost in a comment. Covers the one-line record, the kinds and outcomes, and what it does and does not change.
---

# Decision feedback — make the next run better

Thresholds (duplicate, tower confidence, correlated) and the eval set can only be tuned from real outcomes.
A note here is the cheapest improvement available: it costs one command and changes nothing by itself.

## Record it

```bash
python3 scripts/feedback.py <ticket_id> --kind analysis --outcome incorrect --note "Tower was fine; CPE reboot fixed it"
python3 scripts/feedback.py <ticket_id> --kind duplicate --outcome correct
python3 scripts/feedback.py <ticket_id> --kind bounce --outcome incorrect --note "CS sent it straight back, same complaint"
```

| `--kind` | About |
|---|---|
| `analysis` | the bottleneck analysis and its status (HEALTHY / DEGRADED) |
| `duplicate` | a duplicate match and its score |
| `category` | the category the ticket was given |
| `bounce` | an IHN or correlated return to CS Level 2 |
| `tower` | the tower the ticket was attributed to |
| `notification` | what was (or was not) sent |
| `other` | anything else worth keeping |

`--outcome` is `correct`, `incorrect`, `partial` or `unclear` (the default). Write the note as the fact that
settled it, not as an opinion: "CS sent it back with the same complaint", "customer confirmed a CPE reboot
fixed it", "the other ticket was a different site".

## Where it goes

One line in `logs/decisions/<YYYY-MM>.jsonl` with `kind: "feedback"`, your handle as `operator`, the ticket
id, the kind, the outcome and the note. It therefore sits next to the decision it is about and the same
`jq` queries find both:

```bash
jq 'select(.kind == "feedback")' logs/decisions/<YYYY-MM>.jsonl
jq 'select(.ticket_id == "<ticket_id>")' logs/decisions/<YYYY-MM>.jsonl
```

Over the hub: `POST /api/v1/feedback` with `{"ticket_id", "kind", "outcome", "note"}`.

## What it does not do

- It does not reopen, re-categorise or comment on the ticket, and it does not change a threshold.
- It does not replace the ticket comment: if the customer or CS needs the correction, post it there too.
- It is not a place for blame. Write what the record got wrong, not who.
