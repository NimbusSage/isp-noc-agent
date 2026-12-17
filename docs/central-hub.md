# Setting up a central hub (or moving to a new machine)

> Operator manual index lives in the repo root [README](../README.md).

The hub is the machine that runs the ticket server and its batch agents for the whole team, with a team login for the model provider instead of one person's. The same steps move NocAgent to any new machine. Colleagues' own machines join the team through [team.md](team.md); they do not need any of this.

Run these steps in order. Nothing here changes the old machine except step 1, and the old machine keeps working until you cut over in step 9.

## 1. On the old machine: make the pack and an encrypted backup current

The site pack carries the shared, non-secret settings. The backup carries the secrets (`.env`, the credential store, OAuth files, the secret overlays).

```bash
python3 scripts/pack.py status --fetch          # the pack should be "ahead: 0" and "changes: 0"
python3 scripts/doctor.py --only team,resources
```

Create a passphrase file that never appears in your shell history or on a command line, then take an encrypted backup. Keep the passphrase in your password manager; the backup is useless without it, and the old machine does not need to keep the file.

```bash
umask 077; mkdir -p ~/.config/nocagent
read -rsp 'Backup passphrase: ' P; printf '%s' "$P" > ~/.config/nocagent/backup_passphrase; unset P; echo
BACKUP_PASSPHRASE_FILE=~/.config/nocagent/backup_passphrase python3 scripts/backup_runtime_config.py
ls -l /root/nocagent-backups | tail -3          # the newest file ends in .tgz.enc
```

The nightly timer runs without a passphrase, so its archives are plain `.tgz` files with `.env` and `credentials.enc` side by side. Do not copy one of those between machines. To make the nightly archives encrypted as well, give the backup service the passphrase file: `sudo systemctl edit noc-backup.service` and add `Environment=BACKUP_PASSPHRASE_FILE=/root/.config/nocagent/backup_passphrase`. That protects archives that leave the machine; it does not protect against someone who already controls it.

## 2. Prepare the new machine

An LXC or VM on your network. It needs `git`, `python3` (3.9 or newer), Node.js 20 or newer (22 LTS is a good choice), `openssl` and `openssh-client`. `sshpass` is only used by the device bring-up skills. The machine must reach the same devices and services the old one does: the routers and radios, UISP, LibreNMS, MyMate, Oxidized and Sonar.

Install **OpenCode 2**. The default install script and `npm install -g opencode-ai` install OpenCode 1, and the unattended permission profile (`deploy/opencode-batch.json`) is written for 2.x, so a hub built that way would run its agents without it:

```bash
curl -fsSL https://opencode.ai/v2/install | bash
opencode --version        # must print v2.x
```

## 3. Get the code

```bash
git clone https://github.com/<your-account>/<your-fork-or-the-public-repo>.git /opt/nocagent
cd /opt/nocagent
(cd server && npm ci)
(cd mcp-server && npm ci && npm run build)
python3 scripts/doctor.py --tier 0
```

Any path works; `scripts/install.sh` writes the service units for wherever the checkout is.

## 4. Join the team's site pack

The hub has no personal git login, so give it a deploy key for the private pack repository (a read-only key is enough unless this machine will publish):

```bash
python3 scripts/pack.py deploy-key
```

Add the public key it prints under the pack repository's Settings, Deploy keys. Then fetch the pack. It lists everything it would install and asks first:

```bash
python3 scripts/pack.py join git@github.com:<org>/<pack-repo>.git
python3 scripts/team.py me <your-handle>
```

## 5. Bring over the secrets

Copy the encrypted archive across (the passphrase travels separately, in your password manager), then place it. `--dry-run` shows the plan without writing; existing files are kept, so the pack from step 4 stays authoritative:

```bash
scp old-machine:/root/nocagent-backups/nocagent-config-<stamp>.tgz.enc /root/
umask 077; mkdir -p ~/.config/nocagent
read -rsp 'Backup passphrase: ' P; printf '%s' "$P" > ~/.config/nocagent/backup_passphrase; unset P; echo
export BACKUP_PASSPHRASE_FILE=~/.config/nocagent/backup_passphrase
python3 scripts/backup_runtime_config.py --install /root/nocagent-config-<stamp>.tgz.enc . --dry-run
python3 scripts/backup_runtime_config.py --install /root/nocagent-config-<stamp>.tgz.enc .
shred -u /root/nocagent-config-<stamp>.tgz.enc ~/.config/nocagent/backup_passphrase
```

This places `.env`, the encrypted credential store, the secret overlays and each OAuth file (at the path its `*_OAUTH_FILE` setting names, if that is under your home directory). Add `--with-state` to bring the decision log and circuit-breaker state as well. Anything it cannot place is listed as "not placed"; copy those by hand.

Then change what is specific to the hub in `.env`: the bind address and port you want n8n to call, `AGENT_MODEL`, and `AGENT_NAME`. Use `python3 scripts/env_set.py <NAME>` for any secret.

The last one matters more than it looks. `AGENT_NAME` is what this machine's agent calls
itself in the tech column of tracker rows and on the weekly metrics card. Set it to
`NOC Agent` here; a teammate's own install carries their own name ("Ethan's Agent").
Both agents then write to the same sheets and the same Chat space without anyone having
to guess which box produced a row. It is per install, so it never goes in the shared
site-pack.

## 6. Log in with the team model account

Create the team account with the model provider, then log in on the hub as the user that will run the service:

```bash
opencode auth login
opencode auth list
```

Set the model in `.env` (`AGENT_MODEL`) to one the team account can use (`opencode models` lists them). The roster's approved list should name it; see step 8.

To use OpenRouter models as well, run `opencode auth login`, choose OpenRouter and paste the API key at the hidden prompt; it is stored in `~/.local/share/opencode/auth.json` (mode 0600, never in `.env`). Check the exact model ids with `opencode models`.

Free tiers are small. OpenRouter's `:free` models allow 20 requests per minute and, until you have bought $10 of credit once, 50 requests per day (1,000 after that); the daily count resets at UTC midnight. One ticket analysis takes dozens of model requests (every tool call is one), so 50 a day covers only a couple of tickets. Free models can also be served by providers that log or train on prompts, and ticket text can include customer details: read the provider's data terms and your OpenRouter privacy settings before putting customer data through a free model, and list only the models you accept in `approved_models` (step 8). When the quota runs out, the batch fails and its tickets come back as `needs_human`; watch for that after the cutover.

## 6b. Trusted HTTPS for the hub (only when a browser talks to it)

No port has to be forwarded to get a certificate. The ACME DNS-01 challenge writes one
`_acme-challenge.<host>` TXT record into your own DNS server and the CA reads it from
there, so the hub's name can point at its private address while the box stays
unreachable from the internet. Do not open 80 or 443 "just for the certificate": a
forwarded port is reachable by everyone who finds it, and the certificate does not need
one. If you ever do want the hub reachable from outside, put sign-in in front of
everything on that port first ([permissions-policy.md](permissions-policy.md)).

The steps below are written for Technitium; any server that accepts RFC 2136 works the
same way. `HUB_TLS_DNS_PROVIDER=technitium` (the server's HTTP API) is the fallback for a
server without dynamic updates, but an API token usually can rewrite the whole zone,
while a TSIG key can be allowed to touch only the challenge record.

1. **Name.** In the zone's console add `A hub.example.com -> 10.0.x.y` (the hub's LAN
   address). This is the name people type and the name Google sign-in redirects to.
2. **TSIG key.** Settings > TSIG > Add, algorithm HMAC-SHA256. Copy the key name and the
   secret now; the secret is not shown again.
3. **Allow the update.** In the zone, enable Dynamic Updates for that key, scoped to
   `_acme-challenge.hub.example.com` and type `TXT`. Nothing else should be updatable
   with it.
4. **Settings.** The secret goes in with a hidden prompt; the rest are ordinary values:
   ```bash
   python3 scripts/env_set.py DNSUPDATE_TSIG_SECRET
   ```
   Then set `HUB_TLS_HOSTNAME=hub.example.com`, `HUB_TLS_EMAIL=<address that receives
   expiry notices>`, `DNSUPDATE_NAMESERVER=<the DNS server>`, `DNSUPDATE_TSIG_KEY=<key
   name from step 2>` in `.env` (the section "Hub" in [config.md](config.md)).
5. **Check, then issue.** Staging first: it proves the DNS path without spending the
   production rate limit, and its certificate is not trusted by browsers.
   ```bash
   python3 scripts/hub_tls.py --check
   python3 scripts/hub_tls.py --issue --staging
   python3 scripts/hub_tls.py --issue
   ```
6. **Caddy.** The script renders the site block (`tls` with the files lego renews, and
   `reverse_proxy` to `HUB_TLS_UPSTREAM`, default `127.0.0.1:8080`), then you reload:
   ```bash
   sudo python3 scripts/hub_tls.py --write-caddy
   sudo systemctl reload caddy
   ```
   After a run the key is `0640 root:caddy` when that group exists and lego's state
   directories are `0755`, so the proxy can reach the key without it becoming
   world-readable. Without the directory step the proxy cannot even traverse in: lego
   creates them `0700`, and Caddy fails with a permission error that looks like a
   missing certificate.

   The rendered file also carries the hardening, so a fresh install gets it and not only
   this one: a TLS 1.2 floor, `read_header 20s`, the browser security headers, and — the
   part that matters after an incident — a **JSON access log on stderr**. Read it with
   `journalctl -u caddy -o cat | grep http.log.access`, one line per request with the
   client address, method, path and status. Caddy redacts `Cookie` and `Authorization`.
   Do not remove the `log` block to quiet the journal: a request that reached the hub
   otherwise leaves no record at all, because a reverse proxy logs nothing by default.
7. **Renewal.** `sudo bash scripts/install.sh --with-hub-tls` installs and enables
   `noc-hub-tls.timer`, which runs `hub_tls.py --renew` daily; lego only replaces the
   certificate inside 30 days and reloads Caddy. Check it with
   `systemctl list-timers noc-hub-tls` and `journalctl -u noc-hub-tls`.

Proof that it worked, from a machine on the LAN:

```bash
openssl s_client -connect <host>:443 -servername <host> </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate
curl -sSI https://<host>/ | head -3
```

The name still appears in public Certificate Transparency logs, so it is not secret; the
hub itself remains reachable only from your network.

### Use the hub's name, never its IP

The certificate covers one DNS name and Caddy picks the site from the name the client
sends in the TLS handshake (SNI). `https://<LAN IP>/` sends the IP, matches no site, and
the handshake is aborted before any HTTP is served: curl reports
`tlsv1 alert internal error` and `%{http_code}` is `000`. No CA issues a certificate for
a private address, so there is nothing to fix on the hub; this is what the name is for.
Its A record points at the LAN address, so a machine on the VPN resolves it to the hub
with no hosts file:

```bash
getent hosts <host>                       # <LAN IP>, a private address
curl -sSI https://<host>/ui/ | head -1    # HTTP/2 200
```

If one machine's split DNS does not resolve the name, aim that curl at the hub without
changing anything on the hub:

```bash
curl -sSI --resolve <host>:443:<LAN IP> https://<host>/ui/ | head -1
```

Two addresses that look right and are not:

- The bare IP in a browser. `http://<LAN IP>/` is redirected to `https://<LAN IP>/` and
  stops at the handshake above. Type the name.
- The webhook's own port. It speaks plain HTTP and only Caddy holds the certificate, so
  `https://<host>:<WEBHOOK_PORT>` (for example `:8080`) is never the address. Every check
  in these docs goes through 443 with the name.

## 7. Check everything before it takes tickets

```bash
node server/index.js --check-config --env-file .env
python3 scripts/doctor.py
python3 scripts/pack.py status --fetch
```

All rows should be PASS or intentionally not configured. Then follow "Send a test ticket" in [webhook-api.md](webhook-api.md) against the hub's own address. Do not point n8n at the hub yet.

## 8. Roster, pools and approved models

```bash
python3 scripts/team.py list
python3 scripts/team.py add <handle> --name "<Full Name>"          # a colleague, as a viewer
python3 scripts/team.py set-role <handle> tech
python3 scripts/team.py set-pane <handle> read|write|admin|default  # that person's agent pane
```

Edit `site-pack/team.json` for `approved_models` (the models you allow for ticket work, written as `<provider>/<model>`) and `pools` (whether each device credential pool is `shared` or `personal`), run `python3 scripts/team.py check`, then publish:

```bash
python3 scripts/pack.py git add team.json
python3 scripts/pack.py git commit -m "chore: roster and approved models"
python3 scripts/pack.py git push
```

`doctor.py` warns when the configured model is not on the approved list, because ticket text can include customer details. See [team.md](team.md) for the roles.

## 8b. Start the credential broker (when people work from their own machines)

The broker is the hub serving the MCP tools to the team: a Unix socket for anything on this box and, if
you enable it, TLS for laptops. It is what makes roles and personal credential pools real, and it is what
lets a tech's agent work devices without holding a device credential.

```bash
cd <repo>/mcp-server && npm run build
python3 scripts/team.py token issue <handle> --label <machine>   # one per person, printed once
```

In the hub's `.env` (`python3 scripts/env_set.py` prompts for each value, so nothing lands in your
shell history):

```
NOC_BROKER_TLS_PORT=<port>
NOC_BROKER_TLS_CERT=<HUB_TLS_STATE_DIR>/certificates/<host>.crt
NOC_BROKER_TLS_KEY=<HUB_TLS_STATE_DIR>/certificates/<host>.key
NOC_BROKER_BIND=<LAN IP>
```

The two certificate paths are the pair `scripts/hub_tls.py` renews. `python3 scripts/hub_tls.py
--check` prints the state directory and the certificate (`.../certificates/<host>.crt`); the key is
the same name with `.key`. Both are readable only by root, which is the user the unit runs as. `NOC_BROKER_BIND` is the address the TLS listener
listens on, and **loopback (`127.0.0.1`, the default) means no laptop can reach it**: set it to
the hub's LAN address — the same one `WEBHOOK_BIND` uses — or leave the TLS port unset and serve
only the socket. Confirm what it actually holds once it runs:

```bash
ss -ltn 'sport = :<NOC_BROKER_TLS_PORT>'     # <LAN IP>:<port>, not 127.0.0.1
```

Then run it as a service: `sudo bash scripts/install.sh --enable-broker` installs and enables
`noc-broker.service` (the same restart policy and hardening as the webhook, `node dist/http.js` from
`mcp-server/`). The unit is installed either way and stays off until you pass the flag, because it
refuses to start without a token file. It logs one line at start-up naming the socket, the TLS port and
the token file, and `GET /health` answers on both listeners. Check it with a token before handing
tokens out:

```bash
curl -s --unix-socket <state dir>/broker.sock http://localhost/health
curl -s https://<host>:<NOC_BROKER_TLS_PORT>/health
```

The socket speaks plain HTTP; `https://` there makes curl exit 35 with no certificate
available. The TLS listener answers the same path without a token, so the same check
works from a laptop over `https://<host>:<NOC_BROKER_TLS_PORT>/health`. The second line must be
run on the hub first and then from a laptop over the VPN: if it works here and not there, the
listener is bound to loopback (`NOC_BROKER_BIND`) or a firewall on the hub drops the port.

Each person then sets `NOC_BROKER_URL` and `NOC_BROKER_TOKEN` in their own `.env`. Never publish a token in
the pack, a commit or chat; `python3 scripts/team.py token revoke <id>` ends one immediately.

## 8c. The browser dashboard

The hub also serves the team console at `/ui/` from the webhook server itself: Overview, Inbox (the
tickets the agent escalated, with its evidence), Activity (a live feed of every decision), Sites,
Security (any ticket whose text tried to instruct the agent, traced back to the delivery that carried
it), claims, queue, breaker, a handoff draft, and the roster for a lead (see [team.md](team.md)). With
sign-in off it takes the reader's own token pasted into the page. Nothing extra has to be installed for
it, it adds no model quota, and it is off the public internet like everything else here.

To use it over the hub's name, point the certificate's proxy at the webhook port instead of the default
upstream, then re-render the Caddy block:

```bash
# .env: the page is served by noc-agent, so the proxy must reach the address and port
# the webhook is actually listening on. A hub that serves the LAN has WEBHOOK_BIND on
# its LAN address, where 127.0.0.1 is not listening: the certificate would be valid and
# Caddy would answer 502.
HUB_TLS_UPSTREAM=<WEBHOOK_BIND>:<WEBHOOK_PORT>
```

Confirm the binding before you write it: `ss -ltn 'sport = :<WEBHOOK_PORT>'` prints the
address in its first column.

```bash
sudo python3 scripts/hub_tls.py --write-caddy
sudo systemctl reload caddy
curl -sSI https://<host>/ | head -3     # 302 to /ui/
```

Keep the port bound to loopback or the hub's LAN address (`WEBHOOK_BIND`) and do not forward it: the page
is a static shell, but the token it asks for is the key to every tool the person's role can reach. A
browser that reaches the hub over plain HTTP sends that token in the clear, so use the certificate, or a
VPN, or both.

### The agent pane (optional)

**Agent** in the rail gives each tech and lead a private terminal on the hub running the team's own
agent CLI — the answer to "the ticket agent has free quota, but I want my own session" without
inventing a second agent. It needs two things this hub does not install by default:

```bash
(cd server && npm ci)            # adds node-pty and ws; node-pty compiles, so build-essential + python3
# .env:
# PANE_ENABLED=1
# PANE_COMMAND=freebuff           # or the harness you want a tech to have
# PANE_AGENTS=freebuff,opencode=/usr/local/bin/opencode   # tabs; path when not on the hub's PATH
sudo systemctl restart noc-agent
```

**Turn the sandbox on as well** unless you have a reason not to. Without it a pane runs as the hub's
user, which is `root` here: the per-directory separation is real for the page, but a prompt in a pane
could read `.env` or change the code the service runs. The sandbox is one account and one mount
namespace per session, and it costs one command:

```bash
# one time: the unprivileged account a pane runs as, and where its directories live
sudo useradd --system --home /srv/noc/home --no-create-home --shell /usr/sbin/nologin nocpane
sudo install -d -m 0755 /srv/noc /srv/noc/home /srv/noc/mnt
# the CLI a pane runs must be readable by that account; nvm installs under /root with the owner's
# umask, so the package (not the whole tree) needs opening up once, and again after an update:
sudo chmod -R a+rX /root/.nvm/versions/node/<version>/lib/node_modules/freebuff
# .env:
# PANE_SANDBOX=1
# PANE_SANDBOX_USER=nocpane
# PANE_DIR=/srv/noc/home
sudo systemctl restart noc-agent
```

What a sandboxed pane sees: the checkout read-only at `/srv/noc/mnt/repo` (so `AGENTS.md` and the
skills load, and the running code cannot be edited), `.env`, `mcp-server/config`, `.secrets`,
`backups` and every pane directory including the other techs' masked away, its own directory writable
at `/srv/noc/mnt/home` (with `work/` as the place to write), a private `/tmp`, and the hub's node
runtime read-only at `/srv/noc/mnt/node`. It runs as `PANE_SANDBOX_USER` with bounding, inheritable and
ambient capabilities emptied. The masks are mounts that exist only inside that session's namespace:
nothing on the host is copied, unmounted or left behind. With `PANE_AGENTS`, a second agent binary
outside the checkout, the node tree and `PATH` is handled the same way: the hub binds its own
directory read-only at `<mount>/tools/<agent>` and starts the tab there, so `/root/.opencode/bin/opencode`
works without opening `/root` to the pane user.

It also requires the Google sign-in below: the pane is a WebSocket, and a browser cannot put a header
on one, so the signed session cookie is the only credential it accepts. Without sign-in the check
refuses to start with `PANE_ENABLED` set, rather than fall back to the token box.

**A shared account for techs who would rather not spend their own quota.** Sign the team's CLI in once
in one directory and name it:

```bash
# .env
# PANE_SHARED_HOME=/srv/noc/home/team    # must sit inside PANE_SANDBOX_ROOT
```

That adds one more tab, `NOC agent (shared)`, next to the personal ones, and every session on it runs in
that one home, so the login is done once. It gets the same read-scope organization context as a personal
pane: at every session the hub copies its filtered credential store into `$HOME/.noc/`, sets the service
tokens and the site pack, and names the person who opened the tab in `NOC_OPERATOR`, so `scripts/` and
the MCP tools work as they do on the box. Sonar still posts under the team token on this tab, so a
comment is attributed to the team account rather than the opener; a person who wants their own
attribution connects a token on **Settings** and uses their personal pane. It is always
`read`: it holds no `NOC_WRITE_*` flag and no exact-device binding, so it cannot plan a device change.
The sandbox is the same as every other pane — read-only checkout, masked hub secrets, unprivileged user,
private `/tmp` — so it cannot reach the hub's own `.env`, its credential store or another pane's
directory. The audit line for those sessions carries `"shared": true` next to the handle, so the
operator can see who used the team account. The same account used from a shell on the hub, by contrast,
is unrestricted, exactly like any other login there: the sandbox is a property of the pane, not of the
account. Sign the account in by opening the tab once yourself; a pane that has never been signed in
shows the CLI's own login prompt.

**A personal pane is a working NOC agent.** A tech's or lead's own pane carries the organization's
context, so the skills in `AGENTS.md` do what they say instead of stopping at a missing token: at every
session the hub copies its encrypted credential store into that pane's `home/.noc/` (0600, owned by the
pane account, pointed at by `NOC_CREDENTIALS_ENC` and `NOC_MCP_CONFIG`), gives the session writable
`NOC_STATE_DIR` and `NOC_LOG_DIR` directories of its own, and sets `NOC_OPERATOR` to the handle the
roster already knows — so `scripts/`, `node mcp-server/dist/tool-cli.js` and the Sonar tools work as they
do on the box, and a comment is posted as the person who signed in. Nothing is transferred by hand and
nothing goes stale: the checkout, the site pack and the store are the hub's own, re-read at every
session. That is what "in sync" means here — the hub is the copy of record, and a laptop joins it once
with `python3 scripts/pack.py join` (site pack, connections and the roster) so its agent works from the
same state.

**Your own connections.** The **Settings** tab is the one-time setup page. A tech pastes a Sonar
personal access token, enters their MyMate login, and gives a separate Google consent for Calendar and
Sheets. The hub verifies each one before storing it under that handle alone
(`NOC_MEMBER_SECRETS_ENC`, default `mcp-server/config/member-secrets.enc`, same passphrase and format as
the device store): Sonar must report the roster email (or the same name before @ on another mail
domain), MyMate must accept a real login for that same
address, and the Google consent must come from the Google account signed in to the hub. At every session that person's own
panes get those connections instead of the team's, so their Sonar work carries their name and
permissions, MyMate changes show their account, and Calendar and tracker writes use their own Google
grant. The pane gets a private OAuth file in its own `home/.noc`, built from the hub's OAuth client and
that person's refresh token; the shared account tab and the batch keep the team connections. No page or
API returns a value: **Settings** shows the verified address or login and when it was connected, and
**Team** shows a lead whether each member is connected. Disconnecting removes the hub's copy (a lead can
do it for someone during offboarding); the Sonar token is revoked in Sonar and the Google grant at
`myaccount.google.com/permissions`. LibreNMS, UISP and HetrixTools remain shared services the hub holds
once, and **Settings** lists their presence so a tech can see what is ready without being handed a
credential.

The hub's control secrets are not part of that context. `HUB_*`, the webhook and governance tokens, the
broker and every `PANE_*` value stay behind the allowlist in `server/pane.js`. What else a pane may hold
is a per-person **pane scope** in the roster, set from the dashboard's **Team** page or with
`python3 scripts/team.py set-pane <handle> <read|write|admin|default>`:

- `read` (the default for a viewer or a tech) is the read side: the infrastructure credential pools, the
  site pack and the checkout. Customer CPE pools and exact-device bindings are left out. It reads,
  analyses and comments.
- `write` adds the `NOC_WRITE_*` device-write flags and the exact-device bindings those tools need, so a
  lead can let one person's pane run the gated writes without opening it to everyone.
- `admin` (the default for a lead) adds a writable clone of the checkout at `$HOME/nocagent` and makes
  the live site pack writable by the pane account (group write; the code stays read-only), so that pane
  can change the roster and settings the scripts own and push repo changes as a branch through the
  normal remote-and-review process. It never runs from the checkout it edits.

A pane scope never exceeds the person's role: the hub clamps it at session start, `admin` is refused to
anyone who is not a lead, and a role change drops a stored scope the new role cannot carry. The
credential store is filtered and re-encrypted for that scope at every session, so lowering a scope takes
effect the next time the pane opens. `PANE_ORG_WRITE` remains an install-wide override: `1` gives every
personal pane at least `write`, `0` takes writes away from all of them including a lead's, and unset (the
default) lets the roster decide. `PANE_ORG_CONTEXT=0` turns the whole thing off and makes every pane
read-only. The shared tab below takes this path only in `read` — it is an account, not a person, so it
never carries a write scope, and its copy of the store leaves out every credential tagged for one person.

**What a credential-free session may know.** A viewer's pane (and any pane with `PANE_ORG_CONTEXT=0`) can
ask the hub, with the token that belongs to its own session (`NOC_HUB_URL`, `NOC_HUB_TOKEN`), for the
context it is entitled to:

```bash
python3 scripts/hub_context.py           # JSON: checkout, site pack, registered connections
python3 scripts/hub_context.py --check   # "ok", or why not
```

The answer names the site pack's directory and size and prints the connection registry — the same table
`scripts/resources.py list` prints, including whether a credential is configured, never the credential
itself. A session that was given no credential can therefore still see what the organization has and
where it lives, and cannot walk away with a value. The token is generated per session, is cleared when
the session ends, and only ever opens this read-only endpoint.

What the pane is and is not, before you turn it on:

- **Private per person.** Each handle gets `<NOC_STATE_DIR>/pane/<handle>/` with its own `HOME` and
  `TMPDIR`, created 0700. The relay pipes bytes and stores no transcript; the ring buffer that replays
  the screen after a reload lives in memory and dies with the session.
- **Device changes follow the pane's scope.** The pane environment is an allowlist that refuses the
  hub's own secrets and anything secret-looking even when `PANE_ENV` names it; `NOC_WRITE_*` arrives
  only for a `write` or `admin` scope. The typed executors keep their own kill switch, transport check,
  write scope and exact-device binding, so a scope decides who may plan a change, never whether the
  change skips a gate.
- **An admin pane writes the live site pack, not the running code.** Only `site-pack/` is rebound
  writable (and given group write for the pane account); the checkout stays read-only, and repo changes
  go to that pane's own clone. A pane's `team.py` edit is the live roster, so treat an admin pane like a
  lead's shell — the audit line records the scope.
- **The CLI runs as the hub's user.** `PANE_COMMAND` is the seam for OS-level separation: point it at
  your own wrapper (for example `systemd-run --uid=<pane user> --pipe …`) if you want the pane in a
  different account, and own that unit yourself.
- **Full terminal interaction.** A tab per agent (`PANE_AGENTS`), each its own pty and home, so
  opening OpenCode does not end freebuff. The web terminal keeps the app's mouse mode; **Shift+drag**
  selects, **Ctrl+Shift+C** / **Ctrl+Shift+V** copy and paste, **Copy**, **Paste** and **Copy link**
  are buttons, and a link in the terminal opens on click. A TUI's own OSC 52 copy (freebuff's `c` on its sign-in prompt) is written to the system
  clipboard too, so the login link comes out by whichever route the person reaches for.
- **Limits are the point.** One session per person (a second tab takes the first over), `PANE_MAX_SESSIONS`
  at once across the hub, `PANE_IDLE_MINUTES` (20) without input, `PANE_MAX_HOURS` (3) per session, and
  `PANE_DETACH_GRACE_SECONDS` (120) for a closed tab. Every open, refusal and close is a line in
  `<NOC_LOG_DIR>/pane_audit.jsonl`; a refusal names its reason (`unauthenticated`, `role`, `origin`,
  `capacity`).
- **Restart behaviour.** Panes end with the service. A tech mid-thought loses the session, not the
  files they saved in their directory.
- **First open is slower.** A pane gets a fresh `HOME`, so a CLI that bootstraps itself (freebuff
  downloads its runtime, about 50 MB) does that once per person, and then asks that person to sign in —
  their own account, their own quota. Budget one slow first session per tech instead of debugging it
  mid-shift; a home that already exists is reused, and nothing about a pane is shared between people.

The page bundles its terminal renderer (`server/ui/vendor/`, xterm.js + canvas and fit addons, MIT). A
hub updating an existing install must re-run `npm ci` in `server/` or the check reports the pane closed
for a missing module, and the view says so instead of failing silently.

### Google sign-in (optional, recommended before you onboard techs)

With this on, `/ui/` and `/api/v1` take a company Google account instead of a pasted token, and an
employee who is not on the roster sees only the service status. It needs the host name from step 6b
(the redirect URI must match it exactly) and an OAuth client in Google Cloud.

1. **Create the client.** In the Google Cloud project, *APIs & Services -> Credentials -> Create
   credentials -> OAuth client ID -> Web application*. Set the audience/user type to **Internal** so
   only your Workspace domain can consent, which is the first of the two domain checks (the hub also
   checks the `hd` and `email` claims itself).
2. **Redirect URI:** `https://<host>/auth/callback`, exactly, no trailing slash. The same client is
   reused later for each member's Calendar/Sheets consent, so also enable the **Google Calendar API**
   and **Google Sheets API**, and add the scopes `calendar.events`, `calendar.readonly`, `spreadsheets`
   and `drive.readonly` on the OAuth consent screen (Internal).
3. **Put the values in the hub's environment.** The secret goes through `env_set.py`, never a shell
   history or a chat message:

   ```bash
   python3 scripts/env_set.py HUB_OAUTH_CLIENT_ID        # paste the client id
   python3 scripts/env_set.py HUB_OAUTH_CLIENT_SECRET    # paste the client secret
   python3 scripts/env_set.py HUB_OAUTH_ALLOWED_DOMAIN   # the bare work domain, no @ and no path
   python3 scripts/env_set.py HUB_PUBLIC_URL             # https://<host>
   python3 -c "import secrets;print(secrets.token_urlsafe(48))"   # HUB_SESSION_SECRET, once
   python3 scripts/env_set.py HUB_SESSION_SECRET
   sudo systemctl restart noc-agent
   ```

4. **Prove it.** `curl -sSI https://<host>/ui/ | head -1` now answers `302` to `/auth/login`; open the
   page in a browser, sign in, and you land back on `/ui/`. `curl -sS https://<host>/api/v1/state` still
   answers `401` without a session or token.
5. **Link the people**: `python3 scripts/team.py set-email <handle> <address>` for each member (a lead
   can also issue their broker token from the dashboard's Team page).

`node server/index.js --check-config` prints one PASS line for the group; if only part of it is set the
server refuses to start and names the missing values, rather than quietly dropping back to the token box.
Sessions last `HUB_SESSION_TTL_HOURS` (default 8) and signing out drops the cookie.

## 8d. Check the hub from a laptop before onboarding anyone

Run this on a laptop over the VPN, with the hub's name ("Use the hub's name, never its
IP", step 6b). Each comment is the result to expect.

```bash
getent hosts <host>                                            # <LAN IP>
curl -sSI https://<host>/ | head -1                            # HTTP/2 302
curl -sSI https://<host>/ui/ | head -1                         # 200, or 302 to /auth/login with sign-in on
curl -sSI https://<host>/ui/ | grep -i content-security-policy # default-src 'none'; ...
curl -sS  https://<host>/healthz                               # {"status":"ok",...}
curl -sS -o /dev/null -w '%{http_code}\n' https://<host>/api/v1/state   # 401
```

The 401 is a pass: the team API is reachable and refuses an anonymous caller. Sign in
on `/ui/` (or paste a token, on an install without sign-in) and the same read answers 200.
With sign-in on, the 302 on `/ui/` is also a pass: it points at `/auth/login`.

When a line does not match:

| What you see | What it means |
|---|---|
| `tlsv1 alert internal error`, `000`, on the name | the name resolves somewhere else (split DNS); compare `getent hosts <host>` with the hub's A record |
| the same on the bare IP | expected: the certificate is for the name |
| `Connection refused` on 443 | `caddy` is not running, or a firewall on the hub blocks 443 |
| a valid certificate and `502` | `HUB_TLS_UPSTREAM` names an address the webhook is not bound to (8c) |
| `404` from Caddy | the `Host` header is not the certificate's name |

## 9. Cut over

Two machines must never process the same tickets, or each ticket is analysed and commented twice.

1. Install the service on the hub: `sudo bash scripts/install.sh --dry-run`, read the rendered units, then `sudo bash scripts/install.sh --enable-backup`.
2. Confirm `systemctl is-active noc-agent` on the hub and `curl` its `/health`.
3. Point n8n at the hub's address ([n8n-template.md](n8n-template.md)).
4. Watch the first real tickets on the hub (`GET /governance`, `logs/decisions/`).
5. Stop the old service: `sudo systemctl disable --now noc-agent` on the old machine.

Keep the old machine's backups for a while. Rotate any credential that was exposed during the move.
