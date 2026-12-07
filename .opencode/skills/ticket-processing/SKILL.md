---
name: ticket-processing
description: Use when processing NOC tickets in a batch or one at a time, covering the ordered Steps 0-5, the auto-close passthroughs, duplicate detection, categorization, path analysis, correlation, the bounce gates, notifications and the return contract.
---

This is the full ticket procedure `AGENTS.md` points to. Load it before the first ticket of a run and
follow it in order; the gates, thresholds and exit codes here are the ones that decide a ticket.

# Ticket Processing

Tickets arrive in batches (the batch prompt names the batch and result files). Process each ticket in order through every step. Request format: `docs/webhook-api.md`.

### Step 0: Passthrough and auto-close

"Sys Admin" = `ticket_group_id` equals `sonar.groups.sys_admin.id` (`site-pack/profile.json`), or `ticket_group_name` contains "sys admin".

**HetrixTools blacklist drop (any group; checked first).** The email is the ticket's incoming reply (`ticket_replies`), not its description: one line per monitored IP, `<ip>[<label>] | Before: N | Now: M | Report: <url>`. `facts.flags.blacklist.drop_only` computes this rule. ALL must hold:
- Subject is `Blacklist Monitoring Notification` (case-insensitive).
- Every reply is an incoming email from `hetrixtools.com`, and every `Before:` line parses.
- On every line of every reply, M is lower than N: the IP is on fewer blacklists.
Then: set status CLOSED via `updateTicket`; NO Google Chat; NO comment. Return `auto_closed_blacklist`. If any count rose or stayed the same, do not close: NOC reviews it. Return `needs_human` without categorizing or checking duplicates, and name each IP, label and Before/Now count in the Chat alert.

**Out-of-office auto-reply (Sys Admin only; checked before the general forward).** ALL must hold:
- Subject contains (case-insensitive) any of: `out of office`, `of office` (catches the `Our of Office` typo), `automatic reply`, `auto reply`, `auto-reply`, `autoreply`, `ooo`.
- Body/description contains (case-insensitive) any of: `currently traveling`, `will respond as time permits`, `on vacation`, `on leave`, `away from the office`, `will be out of the office`, `out of the office`, `currently away`.
- If the description was not sent, fetch the ticket (Step 1) first.
Then: set status CLOSED via `updateTicket`; NO Google Chat; NO comment. Return `auto_closed_ooo`.

**Sys Admin ticket (any other).** Send all ticket details to Google Chat; do NOT analyze, categorize or check duplicates. Return `passthrough`.

**Proxmox Backup Server.** Check whether the subject EXACTLY matches `Garbage Collect Datastore 'backups' successful`:
- Success (subject AND description contain "successful"): set CLOSED via `updateTicket`; NO Google Chat. Return `auto_closed`.
- Failure (subject OR description contains "failed"): do NOT close. Read the most recent comment for details (VM/CT numbers, errors, what failed), post a comment summarizing the failure, send Google Chat. Return `pbs_failure`.

**Maintenance.** Only when the subject contains `Maintenance` (covers `Scheduled Maintenance`, `Future Maintenance`): set CLOSED via `updateTicket`; NO Google Chat; NO comment. Return `auto_closed_maintenance`.

### Step 0.5: Someone else is on it

```bash
python3 scripts/claims.py check <ticket_id>   # 0 free or yours, 1 held by someone else
```

Exit 0: take it with `claim <ticket_id>`. Exit 1: print the holder and expiry, post nothing, change nothing,
return `needs_human` with `escalation_reason` `claimed_by` and `claimed_by:<handle>` in `evidence`. Never
release another person's claim (`--force` is a lead's call) or decide one has expired; the record expires on
its own. The server already drops a claimed ticket before starting a batch.

### Step 1: Fetch ticket details

Use the webhook's details; if missing, fetch with the `sonar-api` ticket query (`id subject status priority description ticket_group{id name} ticket_categories{entities{id name}} created_at ticket_replies{entities{created_at incoming author_email body}}`). A ticket opened by email keeps the email in `ticket_replies`, not in `description`. The token stays in the environment, never on a command line (`scripts/gql_client.py`).

### Step 2: Duplicate detection

Load `duplicate-detection`: extract tower site and issue type, search open tickets with the same site + issue, score it.
- `>= 85%` (`DUPLICATE_HIGH_THRESHOLD`): auto-handle (comment, reassign to CS Level 2) -> `handled_duplicate`.
- `50-84%` (`DUPLICATE_MED_THRESHOLD`): informational comment only.
- `< 50%`: not a duplicate.

### Step 3: Categorize

Rain Fade (weather keywords), Slow Speeds (speed keywords), Outage (outage keywords), else Other. Add categories with `updateTicket`, preserving existing ones.

### Step 3.5: Path analysis (slow speeds / slow tower only)

Load `path-analyzer` and `ticket-context` (plus `mymate`, `librenms` to corroborate) and run the live triage there. Never call an external analyzer API; never guess RouterOS syntax (probes: `site-pack/topology/verified-probes.md` for output formats only). Router commands go only through MCP `run-diagnostics` (or `tool-cli.js`): never `ssh`/`sshpass`, never read `mcp-server/config/credentials.json`, never pass a password. Env vars: the `path-analyzer` Env table.
1. Resolve the start device (Step A cascade: Sonar `Tower:` -> TH expansion -> MyMate outages/links -> LibreNMS corroboration only). Tower confidence 0-100; below `PATH_TOWER_THRESHOLD` (default 75) post a low-confidence note, return `needs_human`, no bounce.
2. Traceroute from the tower router, find the fiber router (`site-pack/topology/fiber-topology.md`, `fiber-map.json`, BGP RR hint), then btests: tower-to-fiber baseline, hop-to-fiber series, direct /30 per pair. `python3 scripts/path_probe.py` does Steps B-H in one call; MCP `bandwidth-test` takes no user or password (the pool authenticates).
3. `|D_k - (R_{k+1}-R_k)| / D_k > 40%` is `unexplainable variance`. Variance, or `D_k` below 60% of the pair median: `wireless-health`, appended to the SAME comment. Multipath only if `ip route print where dst-address=0.0.0.0/0 and active` shows more than one distinct gateway.
4. Post ONE unified comment via `scripts/sonar_comment.py --verify`: header `Direct Path Analysis - {tower}` plus `<!-- path-analyzer -->` (keeps `correlated-issues` indexing), `&quot;` for attributes, never `BODYPLACEHOLDER`. Post every successful result (HEALTHY or DEGRADED); retry once if verification fails.
5. Analysis failure (tower unreachable, fiber router not found, btest auth failure): post nothing (`comment-formatting`); Chat line `Analysis: ✗ path analysis failed (…)`; return `needs_human`.

### Step 3.5b: Rain-fade readiness auto-trigger (60 GHz path + weather trail)

After the path comment, if ALL of these hold, run the readiness mode (see `path-analyzer` -> Rain-Fade Readiness, `.opencode/skills/path-analyzer/references/rain-fade-readiness.md`):
1. The analyzed path contains a 60 GHz Wave hop (LibreNMS `os=airos-af60`/Wave hardware, or `site-pack/devices.md` naming the radios, and BOTH mgmt URLs are known).
2. The ticket trail (subject, description, or any comment) cites weather (`rain|storm|weather|wet|thunder|lightning` or same meaning in other words).
3. No previous comment on the ticket contains the `Rain Fade Readiness` header or the `<!-- rain-fade-readiness -->` marker (one readiness comment per ticket, ever).
Then run `python3 scripts/rain_fade_readiness.py --wave-ap <AP_URL> --wave-st <ST_URL> --audit-config` (timeout 600s; never add `--speedtest` here: the built-in speed test loads the radios and runs only when the operator asks for it), post ONE comment under header `Rain Fade Readiness - {site}` with `<!-- rain-fade-readiness -->` from the JSON it prints, never a bounce, no group/category change, and return the normal status (`needs_human`/`categorized`) with `rain_fade:<tier>:<kill_mm_h>` added to `evidence[]`. Script failure or missing credentials: skip silently (note in evidence), do not escalate for it.

### Step 3.6: Correlate (DEGRADED only)

Load `correlated-issues`. Take the bottleneck devices (red/orange callouts), search active NOC tickets for analysis comments (header `Direct Path Analysis`; legacy `Network Bottleneck Analyzer` in stored comments), parse all hops, post one correlation comment here listing tickets whose path has the same device. Skip when HEALTHY, failed, not run, or deferred to peak.

### Bounce gate (Steps 3.6b, 3.7)

A group move to CS Level 2 happens ONLY via `python3 scripts/sonar_bounce.py bounce <ticket_id> --reason IHN|CORRELATED --confidence <score> [--upstream-id <id>] [--evidence "<csv>"] [--dry-run]`. Never write the `updateTicket` group change yourself. The gate enforces the circuit breaker, the `BOUNCE_AUTONOMOUS_ENABLED` kill switch, the confidence threshold and the anti-loop marker. Group/category IDs and the Sonar base URL resolve from env (`CS_LEVEL2_GROUP_ID`, `IHN_BOUNCE_CATEGORY_ID`, `SLOW_SPEEDS_CATEGORY_ID`, `NIGHT_PEAK_CATEGORY_ID`), then `site-pack/profile.json` (`sonar.groups.*`, `sonar.categories.*`, `org.sonar_base_url`); pass `--add-categories`/`--remove-categories` only to override. Never hard-code IDs.

**Gate order: run the gate BEFORE posting the comment that carries the anti-loop marker.** The gate scans the last 5 comments for the marker and exits 5 if found, so a comment posted first blocks the bounce. Never edit or delete comments to get past it.

Exit codes (authoritative: docstring of `scripts/sonar_bounce.py`): 0 done; 1 usage; 2 Sonar API error; 3 circuit breaker open; 4 blocked by config (kill switch off, IDs/thresholds unresolved); 5 anti-loop marker present; 6 confidence missing or below threshold. On any non-zero exit: do NOT retry or do the mutation yourself; post the path comment WITHOUT the bounce/marker block; return `needs_human` with `escalation_reason` `circuit_breaker_open` (3), `kill_switch_off` (4), `anti_loop_marker` (5), else `bounce_gate_error`; Chat fires (Rule 4).

### Step 3.6b: Correlated auto-return (DEGRADED downstream -> CS)

Load `correlated-auto-return` and `peak-scheduler`. Bounce the CURRENT ticket only if it is downstream of a correlated upstream ticket. Gates:
1. Current analysis DEGRADED with at least one critical red hop (not amber-only).
2. A correlated ticket matches that red device by exact IP AND exact name (name-only fuzzy fails).
3. Re-check weather (`ticket-context` set plus judgment over subject, description, all `ticket_comments.body`) and night/peak on BOTH tickets; either weather-excluded, or night/peak outside the window: skip (defer via `peak-scheduler`).
4. Not already bounced: the last 5 downstream comments lack `Correlated Upstream Issue — Auto-Returned`.

Downstream = farther from the internet feed. If the correlated ticket's `analyzer_site` equals the bottleneck device's site it is the upstream root: bounce the current (transiting) ticket. If neither equals it, bounce the one with the larger hop index `k` (tie-break: older `created_at` is upstream). Log `downstream_reason`. Other downstream tickets are bounced when processed as current, never in the same run.

Score per `correlated-auto-return` (IP exact +30, name exact +25, …; log `correlated_confidence_breakdown`). `corr_conf >= CORRELATED_CONFIDENCE_THRESHOLD` (default 75): gate `--reason CORRELATED --upstream-id <upstream_id> --confidence <corr_conf>`; NO category change; keep OPEN/PENDING_INTERNAL; silent. Only after the gate succeeds post ONE comment on the downstream ticket (template and heading `Correlated Upstream Issue — Auto-Returned to CS` in `correlated-auto-return`). Return `correlated_bounced`, log the upstream id; the upstream ticket stays `needs_human`. Below the threshold: no bounce, keep the correlation comment, return `needs_human`/`categorized`, notify. One bounce per ticket, ever.

### Step 3.7: IHN auto-return (perfect HEALTHY only)

Load `ihn-auto-return` and `peak-scheduler`. If the analysis is perfect HEALTHY, decide whether to return the ticket to CS Level 2 as IHN/tower-connection. All must pass before scoring:
1. **Type:** NOC slow speeds/slow tower ticket (category or keywords), not a handled duplicate or closed.
2. **Weather (absolute for the bounce):** scan subject, description and ALL `ticket_comments.body` for the weather category, `rain|storm|weather|precipitation|rain fade|weather fade|wet weather|bad weather|thunder|lightning|wind damage`, or the same meaning in other words ("went out during the storm, still slow"). Any hit: no bounce, return `needs_human` with a weather note. Exception: a scheduled peak-queue drain still runs the analysis and posts the full path; only the bounce is blocked.
3. **Night/peak** = night/peak category, subject `[NIGHT CHECK]`, or a case-insensitive match of `night check|n check|night checks|peak hours|peak time|nighttime|overnight|evening speeds|congestion at peak|7pm|19:00|20:00|night peak`. Peak window = `PEAK_WINDOW_START`-`PEAK_WINDOW_END` (default 20:00-21:00) in `PEAK_WINDOW_TZ` (default America/Chicago).
   - Not night/peak, or inside the window: bounce-eligible (inside the window this run is the required peak check).
   - Night/peak outside the window: if the last 20 comments contain `Peak Window Retest` / `Peak retest at`, do NOT re-enqueue; return `needs_human` with note `Peak retest already completed, not re-queueing`. Otherwise enqueue via `peak-scheduler` (`logs/pending_peak_checks.json`: `ticket_id`, `tower_site`, `analyzer_site`, `search_last`, `enqueued_at`, `subject`), post NO analyzer comment, skip scoring, return `queued_for_peak`.
4. **Perfect HEALTHY (strict):** `summary.status == healthy`, `bottleneck_count == 0`, empty `bottlenecks[]`, every hop green per `comment-formatting`. Any amber/warning fails.

Score tower correctness 0-100 per `ihn-auto-return` (signal table there; exact literal match +40 is the largest; log `confidence_breakdown`).
- `tower_conf >= IHN_TOWER_THRESHOLD` (default 80): gate `--reason IHN --confidence <tower_conf> --evidence "<csv>"` (swaps the slow-speeds/night-peak categories for the CX/TH-side category, moves the ticket to CS Level 2), THEN post the single unified comment (path + IHN block; header `Direct Path Analysis - {tower}`; marker `Automated NOC Review — No Network Issue`; legacy `Network Bottleneck Analyzer -` only in stored comments). Keep OPEN/PENDING_INTERNAL, silent. Return `auto_bounced_ihn` (`auto_bounced_ihn_peak` inside the peak window); log confidence.
- Below the threshold: no bounce; post the unified path comment WITHOUT the IHN block plus `Healthy but low tower confidence {n}% — needs human`; return `needs_human`/`categorized`; Chat with the confidence.

**Anti-loop (single bounce max):** before bouncing read the last 5 comments. If one contains `Automated NOC Review — No Network Issue` (or the ticket has the CX/TH-side category with CS Level 2 history) this is a return: do NOT bounce again. Rerun `path-analyzer` once on the same site, post `Re-evaluation — Returned from CS (Previously Auto-Bounced)` with the fresh path and "Not re-bouncing per single-bounce policy — leaving for NOC tech", return `needs_human` with Chat. Never re-bounce the same id.

### Step 3.8: Peak drain (server-timed)

The server drains `logs/pending_peak_checks.json` 5 minutes into the next peak window (20:05 by default), one item per `PEAK_RETEST_SPACING_MS` (default 600000), re-runs Steps 3.5 and 3.7 and bounces if still HEALTHY. See `peak-scheduler`.

### Step 3.9: Governance (deterministic, mostly server-side)

- Circuit breaker (`scripts/circuit_breaker.py`, rolling 7 days): if `analysis_failed` + `bounce_reverted` exceed `BREAKER_MAX_ERROR_RATE` (default 15%) over at least `BREAKER_MIN_RUNS` (default 10) runs, ALL IHN/correlated bounces are blocked and Chat alerts; triage, categorization and notification continue. A bounced ticket back in NOC records `bounce_reverted`.
- Run the bounce gate and honor its exit codes before ANY bounce or bounce/correlation comment. Operator controls: `python3 scripts/circuit_breaker.py status|open <reason>|clear`, `GET /governance`, `POST /governance/breaker` (webhook auth); tiers and kill switches: `docs/governance.md`, `docs/permissions-policy.md`.

### Step 4: Notification

Load `google-chat`.
- **No notification:** `handled_duplicate` (Rule 1); `auto_bounced_ihn`, `auto_bounced_ihn_peak`, `correlated_bounced` (1b); `queued_for_peak` (1c; the scheduler notifies after the retest if still not bounced); `auto_closed`, `auto_closed_ooo`, `auto_closed_maintenance`, `auto_closed_blacklist` (Rule 2).
- **Rule 3:** Sys Admin passthrough: send.
- **Rule 4:** everything else: send, e.g. `needs_human`, `categorized` with warnings, API errors, undetermined tower site, medium-confidence duplicate (50-84%), healthy but low tower confidence (include the %), conflicting categories, `pbs_failure`, any uncertainty.

Add the analysis status: `<b>Analysis:</b> ✓ Bottleneck analysis complete`, `✗ Analysis failed (site not found/API error)`, or `N/A (not slow speeds)`.

### Step 5: Return status

One per ticket: `handled_duplicate`, `categorized`, `needs_human`, `passthrough` (Sys Admin forwarded), `auto_closed` (PBS success), `auto_closed_ooo`, `auto_closed_maintenance`, `auto_closed_blacklist` (HetrixTools counts all dropped), `pbs_failure`, `auto_bounced_ihn`, `auto_bounced_ihn_peak`, `correlated_bounced`, `queued_for_peak` (counts as needs_human for the batch).

Every entry also carries `classification {category, complexity, priority}`, `confidence` (0-100, the decisive score), `requires_human_review`, `escalation_reason` (null or machine-friendly, e.g. `low_tower_confidence`, `weather_excluded`, `circuit_breaker_open`, `suspected_prompt_injection`) and `evidence[]`, as the Output Contract in `server/batch_prompt_template.md` defines.
