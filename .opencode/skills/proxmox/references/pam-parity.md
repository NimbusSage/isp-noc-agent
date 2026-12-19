# PAM shell-account parity for a PVE scope

A Proxmox `pve` or `pam` user is an identity record for the GUI/API. A Linux shell needs an
operating-system account on the node. This reference maps what a PVE account can do to the
smallest shell capability that gives equivalent useful access, without shared root.

## Two accounts, two jobs

| Record | Where it lives | What it gives | Where it does not apply |
|---|---|---|---|
| `<name>@pve` (or external realm) | Proxmox user database, cluster-wide | GUI and API actions per ACL | No Linux shell, SSH, `pct`, `qm`, or file access |
| `<name>@pam` | Linux account on each node + Proxmox entry in realm `pam` | GUI login, own-user node console, SSH, own-user shell | Permissions still come from PVE ACLs for GUI; Linux permissions come from the OS account and sudo |

To mirror one person's access, create a Linux account with the same short name on every
node they need, add it to PVE under realm `Linux PAM standard authentication`, and assign
the same logical scope. The two records keep separate passwords; do not reuse one password.

## Privilege mapping

Use the `user <userid>` output. A role is just a set of privileges; never map a role name.
Look at the privileges and the paths the ACLs apply to.

| PVE privileges | Typical PVE tasks | Shell need | Safe setup |
|---|---|---|---|
| `Sys.Audit`, `VM.Audit`, `Datastore.Audit`, `Pool.Audit`, `SDN.Audit`, `Mapping.Audit` | Read node status, guest list/config, storage, pools | None required | Give `Sys.Audit` on `/nodes/<node>` only if the operator wants the node visible in the GUI; no sudo |
| `VM.Console` | Open VM/CT console in the GUI | None (the PVE console already prompts for guest credentials) | No host sudo |
| `Sys.Syslog` | Read node system log in the GUI | Optional read-only log access | `Sys.Syslog` on `/nodes/<node>`; a narrow `sudo journalctl` rule only if the operator asks |
| `Sys.Console` | Open the node shell in the GUI | Own-user node shell | Custom role with only `Sys.Console` on `/nodes/<node>`; PAM login is still required; no root |
| `VM.PowerMgmt`, `VM.Config.*`, `VM.Allocate`, `VM.Backup`, `VM.Snapshot.*` | Start/stop/configure/backup guests in the GUI | Usually none; only specific guest operations if the operator requires shell automation | Prefer PVE GUI/API. If shell is required, one root-owned wrapper per approved operation (for example one helper that runs one fixed `pct exec <vmid> -- <one command>`), allow-listed for `<username>`; never all of `pct` or `qm` |
| `Datastore.AllocateSpace`, `Datastore.AllocateTemplate`, `Datastore.Audit` | Manage storage and backups in the GUI | None unless a specific backup job must run from shell | Prefer GUI/scheduled PVE jobs; no raw storage commands through sudo |
| `Sys.Modify`, `Sys.PowerMgmt` | Change node network, DNS, time or power state | High risk, node-root equivalent | Do not mirror with sudo. Keep these actions in PVE GUI by the named person; ask the operator and the host owner for a reviewed change when shell is unavoidable |
| `User.Modify`, `Permissions.Modify`, `Realm.Allocate`, `Realm.AllocateUser`, `Group.Allocate`, `Pool.Allocate` | Manage Proxmox users, roles, realms, ACLs | None; these are PVE administration only | Grant in PVE if the person's role requires it; never translate to Linux root or `/etc/passwd` access via sudo |

## Recommended baseline for a node shell

1. On each needed node, the host owner creates the Linux account:
   `adduser <username>` (strong, unique password; no shared accounts).
2. In the GUI: **Datacenter → Permissions → Users → Add**, realm **Linux PAM standard
   authentication**, user `<username>`.
3. Create a custom role (for example `NodeShell`) with only `Sys.Console`, plus
   `Sys.Audit` and `Sys.Syslog` only if the person needs node status and logs in the GUI.
4. Assign that role at `/nodes/<node>` (or `/` when several nodes are needed) to
   `<username>@pam`. Use a group such as `node-shell` if several personal accounts need the
   same scope, so review is simple. Do not give `Administrator`, `PVEAdmin`, or
   `Permissions.Modify`.
5. Optional PAM-only GUI visibility: assign `PVEAuditor` at `/`. That is read-only and
   carries no host privilege.
6. Node → Shell in the GUI now asks for the Linux login and opens a shell as
   `<username>`, not root. SSH with the same PAM account works on nodes that have the Linux
   account; prefer an SSH key and keep password login under the host owner's SSH policy.

## Narrow sudo rule pattern

Only when the operator approved a concrete shell action, use one root-owned wrapper with
fixed arguments and allow only that wrapper:

```bash
# Host owner creates /usr/local/sbin/<approved-helper> (root:root, 0750) that runs one fixed action.
# /etc/sudoers.d/<username> (visudo -f):
<username> ALL=(root) NOPASSWD: /usr/local/sbin/<approved-helper>
```

Rules:

- One wrapper per approved operation. No user-controlled command text inside the wrapper
  that turns it into a general shell.
- No `NOPASSWD: ALL`, no `sudo pct`, no `sudo qm`, no `sudo sh`, no shell escapes.
- All sudo use is logged; review the audit trail with the operator.
- Root stays break-glass: keep the root password sealed, and use root only for an emergency.

## Verification checklist

- [ ] `node scripts/proxmox_query.mjs user <username>@pve` (or the source user) saved as
      the before-state.
- [ ] The PAM account exists on every node the person will use; passwords are personal
      and unique.
- [ ] PVE custom role grants only the approved privileges at the approved paths.
- [ ] The GUI node shell opens as `<username>` (the console prompts for the Linux login).
- [ ] `sudo -l -U <username>` lists only the approved wrapper, if any.
- [ ] The person cannot run unrestricted `pct`, `qm`, `sh`, or edit files as root.
- [ ] Any new PVE ACL is reviewed after the test and the before/after scope matches the
      operator's intent.
