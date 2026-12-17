# Working as a team

> Operator manual index lives in the repo root [README](../README.md).

NocAgent works for one person with no extra setup. This page is for an organization where several people share one setup: the same service addresses, topology and device table, a role for each person, their own tokens, and logs that say who did what.

Two files and two scripts make that work:

- `site-pack/team.json` is the roster: who is on the team, their role, which credential pools are shared or personal, and which models the team has approved. Manage it with `scripts/team.py`.
- The site pack itself (`profile.json` with the service registry, `devices.md`, `topology/`, the roster, and so on) is shared through a **private** git repository. Manage that with `scripts/pack.py`. The public repository never sees any of it.

## Shared and personal

| Shared through the pack | Personal to each person |
|---|---|
| Service addresses (the `resources` block of `profile.json`), Sonar group and category IDs, topology, the device table, ticket-context notes, calendar names, the roster, the approved model list, org-private skills | `SONAR_TOKEN`, Google OAuth files, the `.env` file, their handle (`~/.config/nocagent/user.json`), the model they run, and whatever device logins the team gives them |

Registering a service once for everyone is the point: a colleague who joins gets the same UISP, LibreNMS and MyMate addresses without typing them, and brings only their own tokens. `python3 scripts/resources.py list` shows, for every service, whether the credential names it needs are present on this machine. It never prints a value.

## Roles

Every member has one role. A role is a set of capabilities, and `python3 scripts/team.py can <capability>` answers for the current operator (exit 0 means yes).

| Role | `read` | `comment` | `device_write` | `admin` |
|---|---|---|---|---|
| `viewer` | yes | | | |
| `tech` | yes | yes | | |
| `lead` | yes | yes | yes | yes |

`read` is analysis and lookups. `comment` is a Sonar comment, a tracker row or a calendar entry. `device_write` is any change to a device or a setting, and every such change still has to pass its own gates (kill switch, host allowlist, exact-device binding). `admin` is changing the roster. New people start as `viewer`.

The current operator is `NOC_OPERATOR`, else the handle saved by `python3 scripts/team.py me <handle>`. With no roster file, nothing is restricted. With a roster, a missing or unknown operator can read and nothing more. Batch runs from the webhook server are `batch`; the gates in `AGENTS.md` govern them, not the roster.

On a person's own machine the roster is a file that person can edit. There, roles guard against mistakes and against an agent doing more than it was asked; they are not a defence against the person at the keyboard. The enforcing limits are the systems themselves: with a personal Sonar token, Sonar applies that person's own permissions, and a device accepts only the logins it was given.

## Pane scopes on the hub

The central hub runs each person's agent in a pane, and the roster also says what that pane may hold. A
lead changes it on the dashboard's **Team** page or with `python3 scripts/team.py set-pane <handle>
<read|write|admin|default>`; the person's role is still the ceiling.

| Pane scope | The pane gets | Default for |
|---|---|---|
| `read` | The infrastructure credential pools, the site pack and the checkout; no customer CPE pools, no exact-device bindings, no `NOC_WRITE_*` | viewer, tech |
| `write` | Also the `NOC_WRITE_*` flags and the exact-device bindings the gated write tools need | — |
| `admin` | Also a writable clone of the checkout (`$HOME/nocagent`) and group write on the live `site-pack` for roster and settings changes; repo edits go to the clone and are pushed as a branch through the normal review process | lead |

`default` removes the stored choice so the role decides again. The hub resolves the scope at each
session start and clamps it to the role (a tech granted `admin` gets `write`), and the credential store
is filtered and re-encrypted for that scope, so nobody holds a credential above their scope. `PANE_ORG_WRITE`
can still force the question install-wide: `1` gives every personal pane at least `write`, `0` turns
writes off for all of them, unset lets the roster decide. A roster change is audited in the hub log and
takes effect on that person's next pane.

## Connect your own accounts (dashboard)

With the hub's Google sign-in on, each tech or lead connects their own accounts once from **Settings**.
A viewer sees the status but cannot connect.

**Sonar.** Open the **Sonar** card, follow the link to your Sonar profile, choose **Personal Access
Tokens**, **Create Personal Access Token**, and name it (the card suggests `NOC hub - <handle>`). Copy
the token, paste it, and press **Connect Sonar**. The hub asks Sonar who the token belongs to and refuses
it when the address behind it does not match the roster email on your handle. When Sonar uses a
different mail domain, the name before @ must still match.

**MyMate.** Enter the email and password you use for MyMate and press **Connect MyMate**. The hub checks
that the email is the one on your roster handle, signs in with it, and only stores it after MyMate
accepts the login. When you later change a monitor or add a note, MyMate records your account, not a
shared NOC login; MyMate's own permissions for that account apply.

**Google.** Press **Connect Google** and approve the consent screen with the same work account you use
for the hub. Dashboard sign-in proves who you are; it does not let the hub call Google APIs for you, so
this second consent is what lets Calendar and Sheets work run as you. It requests Calendar events and
read access, Sheets, and read-only Drive, and asks for offline access so the hub can refresh it later.
Revoke it any time with **Disconnect**, or at `myaccount.google.com/permissions`.

After that your own agent panes use your connections from their next start (a pane that is already open
keeps what it started with; reopen it). Sonar comments, categories and bounces carry your name and
Sonar's permissions; MyMate changes show your account; Calendar and tracker writes use your Google
grant through an owner-only OAuth file in that pane's `home/.noc`. Batch runs and the shared account tab
keep the team connections, which is why the shared tab posts as the team account rather than as the
person who opened it. No value is ever returned by the API or shown on any page: a card shows the
address or login that was verified, when it was connected, and a **Disconnect** button.

A lead can see **Sonar**, **MyMate** and **Google** status on the Team page and disconnect a member
there during offboarding; that removes the hub's copy only. A Sonar token still exists in Sonar until
the member or a Sonar admin revokes it there, MyMate keeps its own sessions, and a Google grant is
revoked at `myaccount.google.com/permissions`. The copies live in
`mcp-server/config/member-secrets.enc` (0600, NOCENC2, keyed by `NOC_MCP_PASSPHRASE`), beside — never
inside — the device credential store, and the hub's `.env` and that file are masked from the pane
sandbox.

LibreNMS, UISP and HetrixTools are team services: the hub holds one read-mostly account for each and
every pane uses it, so there is nothing personal to connect. The Settings page lists which of them this
hub has configured, without showing a value.

## Where to host the pack

The pack is your organization's operating knowledge, so treat it as confidential: it holds service addresses, the device table, network topology, naming conventions, calendar names and the roster, and it can hold a golden eval set, which is built from real tickets (subjects and short snippets from your ticketing system) and may contain customer details.

- Use a **private** repository. Never a public one, and not a shared drive, where the folder's permissions become your whole access control.
- A **self-hosted** git server on your own network (Gitea, GitLab, or plain git over SSH) is the safest choice, because the data never leaves your infrastructure. A private repository on a hosted service works if you accept that provider holding the data; require two-factor sign-in for every member and keep the member list short.
- Give each reader the least access that works: read-only for colleagues who only join and pull, write for the leads who publish. A machine with no personal git login uses a deploy key (below).
- Require review of changes to `team.json`, `profile.json` and `skills/`, because those decide what the agent trusts.
- Real eval data stays out of the public repository. The builder (`evals/build_golden_set.py`) and `metrics_rollup.py --incident` write to `site-pack/evals/`, which the public repository ignores, and `evals/golden/` keeps only a fictional example set. If your tickets carry customer details and you do not want them in any shared repository, leave `evals/` out of the pack by listing `/evals/` as the last line of `site-pack/.pack.git/info/exclude`.

## Secrets stay on the machine

A pack never carries a secret. Two files legitimately hold one next to shared settings: `profile.json` (an SNMP community under `conventions`) and `topology/temp-bgp-config.json` (route-reflector passwords). Keep those values in an **overlay** beside each file:

| Shared file (in the pack) | Overlay (this machine only) |
|---|---|
| `site-pack/profile.json` | `site-pack/profile.local.json` |
| `site-pack/topology/temp-bgp-config.json` | `site-pack/topology/temp-bgp-config.local.json` |

An overlay has the same shape as its file and is merged over it when a script reads the file: objects merge key by key, and a list in the overlay replaces the list in the shared file whole. The profile loader, the temp-BGP scripts and the repository scanner all read overlays. Overlays are never tracked: the pack skips every `*.local.*` file, refuses a pulled pack that contains one, and refuses a pack file that contains a value stored in an overlay.

To move the secrets that are in a pack file today:

```bash
python3 scripts/pack.py localize          # lists the fields it would move; changes nothing
python3 scripts/pack.py localize --write  # moves them, keeps a .bak copy of each file
```

`localize` prints the paths of the fields it moves (`conventions.snmp.community`, `rr_credentials[0].password`), never their values. It treats a field as secret when its name says so (`password`, `token`, `community`, `psk`, and similar, except names that point at somewhere else such as `password_env`), and it also removes the same value wherever else it appears in the pack's JSON files, for example in a list of tokens. Back the overlay files up with your other secrets. A colleague who needs the same values gets them from you directly or from a central store, not from the pack.

A moved value can also sit inside free text, such as a `notes` field that says "user: btest pass: ..." or a markdown note with `admin:<password>` in a command. Those are not fields, so `localize` cannot move them, and `pack.py init` refuses while they exist. Review them with:

```bash
python3 scripts/pack.py localize --scrub           # lists file and line; changes nothing
python3 scripts/pack.py localize --scrub --write   # replaces each occurrence with <secret kept locally>
```

Each changed file keeps a `<file>.pre-scrub.bak` copy (the first one is never overwritten), a JSON file is checked to still parse, and the command prints locations, not values. Where a note needs the value, the placeholder is the cue to take it from the credential store, `.env` (for example `BTEST_PASSWORD`) or the overlay.

## A machine with no personal git login (the central hub)

People use their own git access to reach the private repository. A shared machine such as the central hub has none, so give it a deploy key that reaches only the pack repository:

```bash
python3 scripts/pack.py deploy-key
```

This creates `~/.config/nocagent/pack_deploy_key` (mode 0600), pins GitHub's published SSH host keys from `gh api meta` when `gh` is logged in (otherwise it warns, and the first connection trusts what it sees), and prints the public half. In the pack repository open Settings, Deploy keys, Add deploy key, paste it, and tick "Allow write access" if this machine publishes the pack. From then on every git command `pack.py` runs on this machine uses that key and only that key. Use the ssh form of the remote URL (`git@github.com:<org>/<repo>.git`). The command refuses to overwrite an existing key.

## Start a team (a lead)

0. If the pack files hold secrets, run `python3 scripts/pack.py localize --write` first (see above); `init` refuses otherwise.

1. Add yourself as the first member. The first member has to be a lead, and anyone can add them. Handles are not case sensitive and are stored in lowercase:

   ```bash
   python3 scripts/team.py add <handle> --name "<Full Name>" --role lead
   python3 scripts/team.py me <handle>
   ```

2. Fill in the rest of `site-pack/team.json` in an editor if you want it. The file looks like this:

   ```json
   {
     "version": 1,
     "members": {
       "<handle>": { "name": "<Full Name>", "role": "lead", "active": true }
     },
     "pools": { "mikrotik-ssh": { "scope": "shared" } },
     "approved_models": ["<provider>/<model>"]
   }
   ```

   `pools` records whether a device credential pool is `shared` (one login for the team) or `personal` (each person's own). `approved_models` is the list of models you allow for ticket work; `doctor.py` warns when the configured model is not on it, because ticket text can include customer details.

3. Check it: `python3 scripts/team.py check`.

4. Create a **private** repository for the pack. Preview what would be committed (this writes nothing), then publish:

   ```bash
   python3 scripts/pack.py init <private-remote-url> --dry-run
   python3 scripts/pack.py init <private-remote-url>
   python3 scripts/pack.py git push -u origin main
   ```

   `init` refuses to run if any file looks like it holds a credential (tokens, keys, passwords, URL credentials), and so does the commit hook it installs. Addresses, names and IDs are fine; that is what the pack is for. Backups (`*.bak*`), `.env*` files and key files are never tracked. On the hosting side, require review for changes to `team.json`, `profile.json` and `skills/`, because those decide what the agent trusts.

5. Add a colleague, then share the roster:

   ```bash
   python3 scripts/team.py add <handle> --name "<Full Name>" --email <address>
   python3 scripts/pack.py git add team.json
   python3 scripts/pack.py git commit -m "chore: add <handle>"
   python3 scripts/pack.py git push
   ```

   Send them the repository URL and their handle. Neither is a secret. Promote them later with `python3 scripts/team.py set-role <handle> tech`. The `--email` is what the hub's Google sign-in matches, so add it now if the hub has sign-in on; without one, that person's dashboard is the guest page. `team.py set-email <handle> ""` removes a link.

`team.py` refuses to remove the last active lead, and only a lead can change the roster.

## Join a team (a colleague)

Tell your agent `onboard me` and choose the team path, or do it by hand:

```bash
python3 scripts/pack.py join <private-remote-url>
python3 scripts/team.py me <handle>
python3 scripts/doctor.py --only team,resources
```

`join` fetches the pack, prints everything it would install and writes nothing until you say yes (or pass `--yes` after reading the list). It only accepts plain files in the places a pack may use: `profile.json`, `devices.md`, `tech_calendars.json`, `team.json`, and the folders `topology/`, `ticket-context/`, `rename-site/`, `evals/` and `skills/`. Symlinks, other paths and files that look like secrets or backups are refused, and a file that already exists in `site-pack/` is never overwritten.

After joining, create your own tokens (`python3 scripts/env_set.py SONAR_TOKEN`, and the Google OAuth files if you use the sheets and calendar). Do not ask a colleague for theirs and do not copy their `.env`. Ask a lead how the team provides device logins.

Then register the harness you actually use, so your agent has the NOC tools. Build the server once, write that harness's config, and read the report:

```bash
cd mcp-server && npm ci && npm run build && cd ..
python3 scripts/harness_setup.py --harness <name> --write --skills
python3 scripts/harness_setup.py --check --harness <name>
```

`--list` names the harnesses and [harnesses.md](harnesses.md) is the per-harness detail. `--skills` links the shared skills folder for the harnesses that scan one (Codex, Freebuff) and only prints a note for the others, so it is safe to pass anywhere. The file it writes is machine-local: `.codex/`, `.gemini/`, `.agents/` and `.vscode/mcp.json` are all in `.gitignore`. `--check` exits non-zero on anything it cannot verify, so run it again after a checkout moves.

That local entry runs the server from this checkout with this machine's credentials, which covers tickets, comments and the pack. Device work goes through the hub's broker instead: see the next section.

## Keeping the pack current

```bash
python3 scripts/pack.py status --fetch
python3 scripts/pack.py pull
```

`pull` lists what changed before it applies anything. Changes to things the agent trusts are listed first, one line each: a service address (`service uisp changed: <old> -> <new>`), a Sonar group or category ID, a member or role, a credential pool, an approved model, or a file under `skills/`. Everything else is listed by file name. Read the list, then apply it with `python3 scripts/pack.py pull --yes`. A swapped service address is exactly the kind of change this is meant to catch.

`pull` refuses when your copy has local commits the team does not have, and when files you edited would be overwritten. To accept only signed changes, put `{"pack": {"require_signed": true}}` in `~/.config/nocagent/user.json`; a pull then needs a valid signature on the newest commit.

`join`, `pull`, `init` and `team.py` edits refuse to run when `NOC_UNATTENDED=1`, which is how the webhook server starts its batch agents. A batch run cannot change who is on the team or what the agent trusts.

## Working the same ticket

Two people (or a person and the batch) must not analyse the same ticket at once: the second one posts a duplicate comment, or bounces a ticket that is being worked. The claim record answers "is somebody on this?" before anything else happens.

```bash
python3 scripts/claims.py check <ticket_id>      # 0 free or yours, 1 held by someone else
python3 scripts/claims.py claim <ticket_id> --note "btest running"
python3 scripts/claims.py release <ticket_id>
python3 scripts/claims.py list
```

- One holder per ticket. A second claim exits 1 and prints who holds it and until when.
- A claim expires on its own (`CLAIM_TTL_MINUTES`, default 120 minutes), so a crashed run cannot block a ticket for ever. Claiming again renews.
- Only the holder releases it. A lead can force a release; nobody else can.
- `ticket-processing` Step 0.5 makes the agent check before it starts, and the webhook server drops a claimed ticket before it starts a batch. A dropped ticket is recorded as `needs_human` with `escalation_reason` `claimed_by`, and no Chat alert fires: a colleague working a ticket is not a NOC event.
- A claim never changes Sonar. The ticket's status is still the truth for the outside world.

On the hub the record is one shared file (`<state dir>/claims.json`); on a laptop it is that machine's file unless `NOC_BROKER_URL` points at the hub, in which case `claims.py` talks to `/api/v1/claims` there. `scripts/claims.py` is the only way in either way.

## Broker tokens (the hub)

The hub runs the credential broker (`cd mcp-server && npm run broker`): the same tools as the local MCP server, over a Unix socket for the web tier and TLS for laptops. Each person gets a token, and the broker finds their role in the roster on every call, so demoting or disabling someone takes effect on their next request rather than in 30 days.

```bash
python3 scripts/team.py token issue <handle> --label <machine>   # a lead; printed once
python3 scripts/team.py token list
python3 scripts/team.py token revoke <id>
```

The token file `<state dir>/tokens.json` holds SHA-256 hashes only, mode 0600; a copy of it is worth nothing. The plaintext goes to that person once and belongs in their own `.env` as `NOC_BROKER_TOKEN` (`python3 scripts/env_set.py NOC_BROKER_TOKEN` stores it without echoing it), never in a tracked file, a commit or chat. Issuing and revoking need `admin` (a lead) and refuse to run for a batch agent.

### Point an agent at the broker (once per laptop)

The broker's address is **not** `NOC_BROKER_URL`. That setting only tells
`scripts/claims.py` where the hub's claim record is, and it is the webhook's base URL. The
agent speaks MCP to the broker's TLS listener: the hub's certificate name, the broker's
port, and the path `/mcp`.

```json
{
  "mcp": {
    "servers": {
      "network-troubleshooter": {
        "type": "remote",
        "url": "https://<host>:<NOC_BROKER_TLS_PORT>/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:NOC_BROKER_TOKEN}" }
      }
    }
  }
}
```

That file is `opencode.json` for OpenCode, which groups servers under `mcp.servers` in 2.x
and directly under `mcp` in 1.x (both layouts load: checked on 2.1.3 and 2.3.2). The name
`network-troubleshooter` is the one `scripts/harness_setup.py` writes, so the tools keep
that name whichever harness you use. The token stays in that laptop's
`.env` as `NOC_BROKER_TOKEN` and `{env:NOC_BROKER_TOKEN}` is substituted when the harness
starts the server, so the token is never typed into the JSON, a shell history or a chat.

Freebuff takes the same two values in `.agents/mcp.json`, and reads it from your home
directory (`~/.agents/mcp.json`) as well, so one copy can serve every checkout:

```json
{
  "mcpServers": {
    "network-troubleshooter": {
      "type": "http",
      "url": "https://<host>:<NOC_BROKER_TLS_PORT>/mcp",
      "headers": { "Authorization": "Bearer <NOC_BROKER_TOKEN>" }
    }
  }
}
```

Here `<NOC_BROKER_TOKEN>` is the token itself, not a variable name: Freebuff substitutes
environment variables only in a local entry's `env`, never in `headers`. So this file holds a
secret, which is exactly why it belongs under `.agents/` — `.gitignore` covers that folder,
and `git check-ignore -v .agents/mcp.json` proves it for your checkout. Keep the file at mode
600 (`chmod 600 .agents/mcp.json`), and do not paste it into a chat, a commit or a ticket.
Everything else in this section is the same for both harnesses.

`python3 scripts/harness_setup.py --check --harness <name>` reads either shape: a local
entry is checked against the checkout it launches, a broker entry against its address and
its `Authorization` header, and the report says whether the token comes from the environment
or sits in the file. It never prints the token.

The local entry that `harness_setup.py --write` generates is the alternative, and the only
one documented for the other harnesses so far: it runs the server from this checkout, so it
needs the repo's own credentials and cannot reach devices on its own.

Check the address before blaming the agent:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<host>:<NOC_BROKER_TLS_PORT>/health
# 200: the broker is up and the certificate is the hub's
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer not-a-token' \
  https://<host>:<NOC_BROKER_TLS_PORT>/mcp
# 401: something is listening and it demands a real token
```

What the broker enforces, which no file on a laptop can:

- `viewer` and `tech` get the read tools; device writes need `lead`, and every write still passes its own kill switch, write scope, transport acknowledgement and exact-device binding. The broker narrows; it never widens.
- `run-script` runs only the scripts in `scripts/broker_scripts.json`, by name, with typed arguments and a minimum role per script — the hub does the device work with the credentials it already holds, so a tech's agent never needs a device login of its own.
- Personal credential pools (`"pools": {"<deviceType>": {"scope": "personal"}}` in the roster, or in the store) are served only to the person tagged `user:<handle>`; everyone else sees the shared entries only.
- The audit log names the person, not just `batch`.

Sessions stay private: the broker shares tools and credentials, never a model context, a transcript or a vector store. Each person's agent run is their own.

## Who did what

Each record in `logs/decisions/<YYYY-MM>.jsonl` and each entry in the MCP audit log carries an `operator` field: the handle of the person, or `batch` for the webhook server and the agents it starts. Over the broker the audit entry carries the person whose token was used. A single-person install without a handle has no field. To see one person's decisions:

```bash
jq 'select(.operator == "<handle>")' logs/decisions/<YYYY-MM>.jsonl
```

A note on how a decision turned out goes in the same log with `kind: "feedback"`:

```bash
python3 scripts/feedback.py <ticket_id> --kind analysis --outcome incorrect --note "CPE reboot fixed it"
```

At the end of a shift, `python3 scripts/handoff.py draft` prints what is claimed, what just happened and what is queued for the peak window; `handoff.py note` adds a line the record does not know. Nothing is posted by either.

## The dashboard (on the hub)

The hub serves a console at `/ui/` (the bare host name redirects to it): Overview, Inbox, Activity, Sites and — for a lead — Team. It is the browser view of the same team state and decision log the scripts write: the queue and breaker, what is claimed, the tickets the agent escalated with the evidence behind them, a live feed of every decision, device action and governance event, site history, and a shift handoff drafted on demand.

**Sign-in is Google, and it is opt-in.** With every `HUB_OAUTH_*`/`HUB_PUBLIC_URL`/`HUB_SESSION_SECRET` value set ([config.md](config.md)), `/ui/` asks for a company Google account and the server keeps the session; unset, the page asks for a pasted team token exactly as it did before. A partly configured group refuses to start rather than fall back to the weaker way in. Client setup and the redirect URI are [central-hub.md](central-hub.md) step 8c.

| Who | Sees |
|---|---|
| Not signed in | the sign-in page; `/ui/` and `/` redirect there and `/api/v1` answers 401 |
| Signed in, company domain, **not on the roster** | their own address, whether the service is up, and "ask a lead". No claims, no queue, no ticket ids |
| `viewer` | the read-only views: overview, inbox, activity and sites — outcomes only, with device actions and security detail filtered out |
| `tech` | the above, plus claiming and releasing, feedback, the handoff draft and **Agent** (their own pane) |
| `lead` | the above, plus force-releasing someone else's claim, the roster, and issuing or revoking broker tokens |

**What each view reads.** Every view is a read of files the service already writes, so the console adds no bookkeeping of its own and no minute of model quota:

| View | Endpoint | Source |
|---|---|---|
| Overview | `/api/v1/state`, `/api/v1/inbox`, `/api/v1/activity` | claims, queue, breaker, decision log |
| Inbox | `/api/v1/inbox?open=1` | the newest outcome per ticket while that ticket is still open in the NOC group; **All history** adds settled ones |
| Activity | `/api/v1/activity`, `/api/v1/stream` | decision log, governance audit, device audit |
| Sites | `/api/v1/sites`, `/api/v1/site/<name>` | decision log and the peak queue |
| Security | `/api/v1/security` | decision log, joined to `inbound.jsonl` by ticket id |
| Agent | `/api/v1/pane`, `/ws/pane` | a live pty per person and per configured agent (not a file): the only view that runs something |
| Team | `/api/v1/members`, `/api/v1/tokens` | the roster (roles, pane scopes, addresses), the token records |

- **A ticket leaves the inbox by itself.** Its latest `batch_result` is its state, so a later settled outcome (a bounce, a close, a category) drops it without a separate resolved flag. Evidence lines come along, and **Copy agent brief** turns one item into a ready prompt for your own agent.
- **The inbox follows the NOC queue.** **Open in NOC** (the default) asks Sonar for `OPEN` and `PENDING_INTERNAL` tickets in the NOC group, caches the answer for 60 seconds, and hides every ticket no longer there: a bounce, a close or a reassignment is handled, so there is nothing left to claim. If Sonar cannot be reached, the page says the queue check failed and shows all history instead of hiding work; **All history** is always available for a post-mortem.
- **The feed is a stream, not a poll.** `/api/v1/stream` is server-sent events; the server rebuilds the feed from the log every 8 seconds and pushes only what is new, so the browser never reads a file. If the stream drops, the page still refreshes on its own.
- **Links carry the selection.** `#inbox/<ticket>`, `#sites/<site>` and `#security/<ticket>` open that item, so a tech can paste a link to a colleague instead of describing it.
- **Your own agent (the pane).** With `PANE_ENABLED=1` a tech or lead gets **Agent** in the rail: a real terminal on the hub running the team's agent CLI, with its own login in its own home, read-only in the checkout and writable only in a directory of their own (`<state dir>/pane/<handle>/`, 0700, with its own `HOME`), so their conversation, session files and credentials never cross with anyone else's. `PANE_AGENTS` adds a tab per agent (for example `freebuff,opencode`); each tab is its own pty and home, so switching tabs does not end the other one. The terminal keeps a TUI's mouse mode, so **Shift+drag** selects and **Ctrl+Shift+C** copies, while **Copy**, **Paste** and **Copy link** are buttons and a link in the terminal opens on click; the TUI's own OSC 52 copy (freebuff's `c` on its sign-in screen) reaches the system clipboard too. Walking into the view opens a session; a reload inside two minutes reattaches the same one and replays the screen. `NOC_WRITE_*` and the exact-device bindings reach only a pane whose scope allows writes, so no device change can be planned from a read pane; a read pane holds the passphrase for its own filtered copy of the store, which is how `scripts/` and the MCP tools work; the hub records when a session opened, who opened it and why it closed (`pane_audit.jsonl`), never what was typed. Closing the tab is not ending the session, so **End session** is the button that stops it; idle sessions close themselves after 20 minutes and every session after 3 hours. It is the one thing on this hub that spends model quota, and it spends the person's own.
- **Board: one incident, one shared canvas.** **Board** in the rail holds nodes on an infinite canvas: the three starting lanes (what we learned, what we suspect, what we do next) are ordinary group nodes, so you can rename, drag, resize or duplicate a lane and its notes come along. Freestanding notes, ticket and site cards, links, live name tags and a small action catalog sit on the same surface. Every node carries a revision and a write only lands if its revision is newer, so two people typing at once end with the later save and the first sees the winner instead of losing it silently. **Run** on an action is always a person pressing it, and the catalog is closed (`site.summary`, `ticket.summary`, `chat.alert`), role-gated on the server; it cannot fetch an arbitrary URL or change a device. The hub keeps boards in `<state dir>/boards.json` (`BOARDS_FILE`), one file, written through a rename.
- **Who sees a board.** A board is **community** (everyone signed in reads and writes, viewer included) or **restricted** to the roles its audience names — a NOC board is `tech` + `lead`, and a role added to the hub's policy appears as an option without a code change. A board outside your audience is absent from your list and answers 404, not 403, so it does not confirm it exists; leads always see every board. The creator or a lead changes visibility. Sharing between departments is a restricted board whose audience names both. Who may create, edit and hand off is decided on the server for every request; the page only hides what you could not use.
- **Handing a board to your agent.** **Hand to my agent** writes the board as a markdown plan into *your own* pane workspace (`work/plan-<board>.md`), opens **Agent** and pre-fills the prompt with that file's path; press Send and your agent reads it. The hub never types into a pane by itself and never sees another tech's board or session. With the pane off, the button copies the plan instead.
- **The arcade is a break room, with a Hall of Fame next door.** Every role gets **Arcade** in the rail: three solo canvas games (Fiber Splicer, Spectrum Tuner, Rain Fade Defender) and **Packet Duel**, a two-player card match against the router bot or another signed-in person, one per tab. The duel has its own data-center arena, illustrated server-room cards, a talking router bot whose turns you can watch, and **Fullscreen** covers the game surface only. **Hall of Fame** is its own view: podium, full ladder, per-game bests, your own line and recent runs. The hub owns a duel room and every move; the browser only sends a card index. A finished round posts its score to `/api/v1/arcade/score`, and the hub keeps one best run per person per game plus a duel W/L/streak ladder in `<state dir>/arcade.json` (`ARCADE_FILE`). Nothing there is operational: it reads no ticket, device or agent state, and a score never leaves that file. Music and effects have separate switches; every note, sweep and impact is synthesized in the browser from oscillators and noise, with no recordings, samples or third-party tracks.
- **Security detail is tech and above.** The Security view and `/api/v1/security` answer 403 below `tech`, and a viewer's activity feed and stream carry no `device` or `security` events (which host, which write, which operator, who posted what), filtered on the server rather than hidden in the page. A viewer sees what the NOC decided, not the infrastructure it was decided about.
- **A suspected injection is traceable.** When the agent declines an instruction found in ticket text it records `escalation_reason: suspected_prompt_injection`; the Security view joins that verdict to the delivery that carried it — posting address, `X-Forwarded-For` / `X-Real-IP` when the poster sends them, user agent, webhook source, job id, byte count, payload hash and the subject. Every webhook delivery leaves one line in `<state>/inbound.jsonl` for exactly this. The ticket body is never stored there (see below), so the panel shows the facts plus whatever the agent quoted in its evidence, and **Copy incident** turns one attempt into plain text for whoever owns security.

- **Linking a Google account to a handle.** A lead runs `python3 scripts/team.py set-email <handle> <address>` (or `add … --email`). One address maps to one member and the person cannot claim their own; the role is re-read from the roster on every request, so a demotion or a `disable` lands on their next click.
- **Sessions.** A signed cookie (`__Host-noc_session`, HttpOnly, Secure, SameSite=Lax, 8 hours by default, `HUB_SESSION_TTL_HOURS`) with the verified address inside and nothing else: no OAuth token and no ID token ever reaches the browser, and the client secret is only used in the server-to-server code exchange.
- **Writes from the page** also need the `X-NOC-Session` header the page adds and, when the browser sends one, an `Origin` that is this hub, so another site cannot ride the cookie. Refusals are `403 csrf`.
- **Tokens for agents stay separate.** They are bearer credentials on laptops (`NOC_BROKER_TOKEN`); the page never holds one. A lead issues them on the Team page, which shows the value once and logs only its id; `team.py token issue|list|revoke` still works and needs no browser.

**Without sign-in, or from a script,** the same API takes `Authorization: Bearer noc_…` and the page asks for that token: it lives in `sessionStorage` for the tab, is sent to `/api/v1` as a bearer credential, and never appears in a URL, a cookie or the page source.

**Why the shell itself is public.** It holds no data and no secret; every value arrives from `/api/v1` as the reader. It ships with a strict `Content-Security-Policy` (own script and stylesheet, no other origin), `Referrer-Policy: no-referrer` and framing denied, and renders every value with `textContent`.

- **Serve it over TLS.** Sign-in needs the certificate's host name ([central-hub.md](central-hub.md) steps 6b and 8c): the `__Host-` cookie is Secure-only, and a pasted token on plain HTTP is readable by anyone on the path.
- **Polling budget.** A tab refreshes every 30 seconds. `/api/v1` has its own rate limit (`WEBHOOK_TEAM_RATE_LIMIT`, default 300 per window) so several open dashboards cannot exhaust the much smaller governance limit that operator tooling needs.

Nothing about a page changes the privacy rule: the dashboard shows claims, queue and breaker state. It never shows a model context, a transcript or a colleague's session, because none of those exist anywhere shared.

## What this does not do yet

- A claim is advisory to a person editing Sonar directly; it cannot stop that.
- Two machines with no hub (`NOC_BROKER_URL` unset) each keep their own claim file, so claims are shared on the hub and on a single box, not between two laptops.
- The console shows what the agent decided about a ticket — status, site, confidence, evidence — not the ticket itself. Subjects, descriptions and comments are still read in Sonar, and the page never fetches a ticket body.
- The Security view traces a delivery, not a person. The poster address is whoever opened the webhook connection — N8N, or a proxy in front of it — and only a forwarded header moves that further back. Correlating a ticket to a human still means asking N8N and Sonar, and `inbound.jsonl` keeps 2000 lines after 8 MB rather than growing without limit.
- Broker tokens are bearer tokens. Revoking one is immediate, but a token copied off a machine works until it expires or is revoked; there is no per-request hardware binding.
