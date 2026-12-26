# Tracker Sheet — Sonar link, MyMate device notes, MyMate ticket link (reference)

Moved out of `SKILL.md` §12. Standard follow-through for every ticket row after `wait-for-ticket --row <n>` returns the Sonar `Ticket #`. Section numbers elsewhere in the skill still refer to the numbering in `SKILL.md`.

## 12. Sonar link + MyMate device notes + MyMate ticket link (standard — every ticket row)

After the sheet row sends and the Sonar `Ticket #` comes back
(`wait-for-ticket --row <n>`), ALWAYS finish the job in Sonar + MyMate.
This is standard operating procedure for every ticket row — not just
sites staying offline. Anything red/down in MyMate, or causing slowness
in the network, gets a dated MyMate device note + a MyMate ticket link
so the map shows what is broken and which ticket owns it.

1. **Link the Sonar ticket** (ticket rows only — alert-only rows have no
   ticket to link):
   - Site-wide issue (whole site down): make the site the ticket's PARENT —
     `updateTicket(id: <ticket_id>, input: { ticketable_type: NetworkSite,
     ticketable_id: <site_id> })` — then verify `ticketable_type` /
     `ticketable_id` read back as `NetworkSite` / `<site_id>`. This is the
     field Sonar's UI, MyMate's Sonar refresh job and every other consumer
     reads as "the ticket's site". `network_sites` is a SEPARATE connection:
     a ticket created in Sonar's own UI carries both, so a connection-only
     link leaves the ticket looking site-less everywhere else while our own
     check still looks satisfied. (Operator-found bug, fixed 2026-12-11: this
     step used to write only the connection; `updateTicket` with the parent
     was proven end-to-end on 118271, then set on the 22 existing
     connection-only tickets.) Posting `linkEntityToTicket(...)`
     as well is harmless and keeps the connection in sync — but never
     INSTEAD of the parent.
     Resolve the site by EXACT normalized name (`network_sites` search +
     post-filter; `Alpha` ≠ `North Alpha`). Ambiguous → ask, never guess.
     Tickets linked before this fix carry only the connection: if you touch
     one, set its parent too.
   - Single-device issue: link to the problem device's InventoryItem —
     `linkEntityToTicket(id: <ticket_id>, input: { linked_entityable_type:
     InventoryItem, linked_entityable_id: <device_id> })` — after an exact
     `NAME` inventory match per `sonar-api`. This stays on the connection
     deliberately: `ticketable_type` accepts only `NetworkSite` or
     `Account`, so a device cannot be a ticket parent (not a gap). **Set the
     ticket's PARENT to that device's site as well** (`ticketable_type:
     NetworkSite`, `ticketable_id: <site_id>`, verified read-back): MyMate's
     Tower Dispatch auto-linker resolves tickets by their site, so a device
     ticket with no parent reads as site-less to it and gets a competing
     site link (§12.4). No exact single match → attach to the device's site
     instead and say so.
2. **Note the problem device(s) in MyMate — EVERY ticket row** (geomaps is
   canonical — odd diffs vs regular maps exist, but the notes API is
   map-agnostic). Target rule (operator SOP):
   - Anything red/down in MyMate, or causing slowness (no-ether, locked-up,
     100m/flapping port, misaligned/degraded link, slow-path hop) → note
     the DIRECT device in question (the problem radio/port/link endpoint).
   - Site-wide power (whole site dark, router + sectors + switch all
     `unreachable`) → note EACH down device at the site (the open-outage
     device list), so every red icon carries the ticket.
   - `GET /api/devices/{id}/notes` first — skip devices that already carry
     this ticket's note (idempotent).
   - `POST /api/devices/{id}/notes` `{ "body": "<note>" }` on each target
     device (the direct problem device, or each down device for site-wide
     power).
   - Format (exact, operator-verified): `{M/D/YYYY} {issue-short},
     {contact-note}, ticket #{n} -<agent name>`, e.g. `MM/DD/YYYY no power,
     contact TH in AM, ticket #<ticket-id> -Ethans Agent`. `<agent name>` is
     this install's `AGENT_NAME` (`python3 scripts/agent_identity.py` prints
     it; default `NOC Agent`). Contact-note follows
     the ticket facts (`contact TH in AM` past 9pm, `SMS sent` /
     `TH contacted` / `Left VM` otherwise).
   - **The leading date is TODAY in CT** (`TZ=America/Chicago date
     +%m/%d/%Y`) — the day the note is written, which is the day the operator
     is looking at the map. NEVER back-date it to when a multi-day outage
     began: a link that has been down since 11/17 and is filed on 11/22 gets
     `11/22/2026`. If the outage start matters, put it in the prose, not in
     the leading date. (Operator correction, worked mistake: a note on a
     device down since 11/17 was written `11/17/2026 recover, ticket #…` on
     11/22 and the operator had to correct it by hand.)
   - **Signature rule (operator, explicit):** EVERY MyMate device note
     written by the agent ends with ` -<agent name>` (space, dash, then
     `AGENT_NAME` — default `NOC Agent`, e.g. `-Ethans Agent`)
     — directly after the ticket reference on ticket rows, or after the
     final fact on alert-only notes. MyMate does store the creating user
     (`author_name`), but the signature in the note body makes attribution
     readable at a glance in the geomap right panel — never omit it, on
     ticket rows and alert-only rows alike.
   - Removal (only for own mistakes): `DELETE /api/notes/{noteId}`.
   - All three routes verified live. Device notes are a
     sub-resource — there is no writable `device_note` field on the device
     record (a PATCH with one is silently ignored).
3. **Link the Sonar ticket in MyMate — EVERY ticket row, exactly ONCE**
   (GeoMap ticket symbol — this is separate from device notes; notes are
   per-device text, the link is what renders the symbol over the site/device
   while the ticket is open). One ticket = one link, never both ends of a
   link or every noted device. Only exception: a §7a ticket covers several
   links and gets one per `LINK #N` (`multi-link-tickets.md`). Target rule (operator SOP): direct device
   for device/slowness issues, site for site-wide power. Whole-link
   (two-site) tickets:
   - The link target is the DEVICE THE OPERATOR NAMED AS THE PROBLEM
     DEVICE — only for genuinely single-device issues — never a side
     deduced from MyMate naming perspective. The operator's side-label is
     authoritative even when the device record carries no role suffix.
     Worked example: operator named the problem device
     `Foxtrot TGM 2 Foxtrot WT ST WaveNano` (MyMate
     `foxtrotTGM2foxtrotWT Wave Nano`, hanging off the Foxtrot TGM
     router's ether2) — NOT the other end (`FoxtrotWT2FoxtrotTGM Wave Nano`)
     even though a perspective-based guess calls that one the ST; the wrong
     link was removed (`DELETE /api/sonar-tickets/<link-id>`) and re-posted to
     the named device.
   - **Full-link tickets ALWAYS link the STATION (ST)-side device, never
     the AP/feeding side** (operator rule). When the
     whole link is the problem (misaligned, chain imbalance, low capacity,
     downgraded, flapped/degraded link) — even if the operator's message
     names a side (e.g. "Juliet 2 Kilo AP") — the ticket symbol goes
     on the station/slave radio only. Reason: link problems show their
     symptoms on the ST side and downstream of it (customers hang off the
     ST path), so the map must flag that end. Worked example: a ticket
     linked to the ST device only. Worked correction: a ticket
     was first linked to the AP-side device because the operator
     named "Juliet 2 Kilo AP"; under this rule the link was moved to
     the ST device (`kilo2mikeST ISO 5545`) — the named side still
     drives `town_device` and the device note, but not the link target.
   - Exception: if the **AP-side** device is offline/dead/red in MyMate,
     that is an AP/AP-site issue, NOT a link-quality ticket — link the AP
     device instead and flag in the operator report. This does not override
     the ST rule above: it handles a dead-AP case where there is no link
     problem to chase on the ST side.
   - **Resolve the MyMate site by Sonar id, not by name:**
     `GET /api/sites?sonar_site_id=<site_id>` (helper: `node
     scripts/mymate_query.mjs site-by-sonar-id <site_id>`) returns exactly
     one site or an empty array — no fuzzy match to misread. Use the same
     site id we set as the ticket's parent in §12.1. Fall back to exact
     normalized-name matching only when it returns empty (536 sites carried
     the field on 2026-12-11; older records can have it null). A hit whose
     `name` disagrees with the tower we filed is a real discrepancy — stop
     and ask; never resolve it by switching to the name match.
   - **A link is the lock: GET before POST, never post a second one.** Query
     the target subject AND the ticket's site (`GET
     /api/devices/{id}/sonar-tickets` plus `GET
     /api/sites/{site_id}/sonar-tickets`) — the per-subject check alone
     cannot see a link the auto-linker placed on the other subject, and the
     API 409s only a duplicate on the SAME subject, not a site link plus a
     device link on one ticket. Any hit for this ticket → do not post; report
     which subject carries it and `linked_by_name`. Move it only if it is ours
     and on the wrong subject (own mistake, `editable` true): `DELETE
     /api/sonar-tickets/{linkId}`, then post the correct one. Never delete a
     link the auto-linker made — that job's link is not ours to rewrite.
   - `POST /api/devices/{id}/sonar-tickets` (or
     `POST /api/sites/{site_id}/sonar-tickets`) `{ "reference": "<ticket#>" }`
     (accepts id, `#id`, or Sonar URL), then re-read the list to verify.
     Same shape works for links (`/api/links/{id}/sonar-tickets`) when the
     ticket is a link issue. Worked example: device
     `lima5s LAPGPS` link ↔ ticket `<ticket-id>` + note
     (`MM/DD/YYYY no ether, repair needs scheduled, ticket <ticket-id>`).
   - Refresh/unlink (own mistakes only): `POST
     /api/sonar-tickets/{linkId}/refresh`, `DELETE
     /api/sonar-tickets/{linkId}`. See `mymate` skill (a CLOSED ticket's old link stays as history).

**Alert-only rows skip the Sonar link + MyMate ticket link** (no ticket # to
link, no symbol to render) — including duplicate alert-only rows that
carry an existing Ticket # (§11 rule 2): that ticket's links/notes already
exist from its original filing, so this path never re-posts them. But **alert-only GRID OUTAGE rows still get the
standard MyMate device notes** (operator SOP — worked example:
 4 down devices, one note each): on filing an alert-only
grid-outage row, note EVERY device that is down in MyMate because of the
grid outage (the site's open-outage device list), so every red icon carries
the record. Notes are idempotent (`GET /api/devices/{id}/notes` first, skip
devices already carrying this outage's note). Format — same shape as the
ticket-note standard but with the ticket reference explicitly disclaimed
(no ticket exists, so never leave the `#{n}` slot looking open):

```
{M/D/YYYY} grid outage, alert only — no ticket, ticket # —
```

Every alert-only note still ends with the standard ` -<agent name>` suffix
(signature rule §12.2). Live example: `MM/DD/YYYY grid
outage, alert only — no ticket, ticket # —` on each of the 4 down devices at
the site. Like §12.2, the leading date is TODAY in CT, not the grid
outage's start. Do NOT POST a sonar-tickets
link for alert-only rows.

Non-grid alert-only rows (planned/prearranged power events, anything else the
operator said should just alert) have NO standing note rule — ask the operator
before writing notes for those.

### 12.4 Interaction with MyMate's Tower Dispatch auto-linker (verified 2026-12-11)

MyMate runs its own linker over Tower Dispatch tickets every 5 minutes. These
are the operator-confirmed rules it plays by; they decide what §12.1 and §12.3
must do.

- **It ignores tickets under 10 minutes old**, so a link posted seconds after
  creation always wins and the job never touches that ticket. Our link is the
  authority — post it promptly and never lean on "the job will get it". The
  one real risk is a slow run: past 10 minutes the job may link first, which
  is why §12.3 checks before posting.
- **It skips a ticket that already has ANY MyMate link** (site, device or
  link) — that is its whole notion of "already linked". It does **not** read
  the Sonar parent, so §12.1's parent write never suppresses it.
- **It retries**: every pass re-decides every unlinked Tower Dispatch ticket
  from the last 48 h, resolving MyMate `sonar_site_id` first, then the
  ticket's `ticketable` / `network_sites`. Consequence: a ticket we filed but
  failed to link gets picked up by the next pass, so a *failed* link is
  recoverable — a *wrong* link is not, and is still our mistake to undo.
- **`GET /api/sonar-tickets/autolink-skips`** lists tickets it could not
  place (read works with the `nocagent` account; `node
  scripts/mymate_query.mjs autolink-skips`). Entries clear themselves as soon
  as anyone links the ticket and age out at 48 h — so it is a **fallback
  queue to drain**, never a substitute for linking at filing time. Drain it
  with the sheet row's `Tower1`, which is a stronger key than the subject the
  job had to guess from.
- **Ownership**: the job owns site links for tickets we never touched; we own
  the link for every ticket we file, including device-level ones. A ticket
  carrying two links is always a defect, never a richer record, unless it is
  a §7a ticket with one link per `LINK #N`.
