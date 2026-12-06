#!/bin/sh
# NocAgent pane sandbox: one mount namespace per agent pane.
#
# The hub runs this instead of the pane's CLI (PANE_SANDBOX=1):
#
#   pane-sandbox.sh <handle> <pane dir> <repo dir> <command> [args...]
#
# What the pane sees, and why:
#
#   /srv/noc/mnt/repo  the checkout, read-only. The agent needs AGENTS.md, the skills and the scripts;
#                      it must not be able to change the code the service is running.
#   masked inside it   .env, mcp-server/config (the encrypted credential store), .secrets, backups and
#                      logs/pane (other people's sessions). The pane has no path to a secret at all, so
#                      a prompt cannot talk it into one.
#   /srv/noc/mnt/home  that tech's own directory, writable, and the only writable thing besides /tmp.
#   /srv/noc/mnt/repo/site-pack
#                      writable for an admin pane only (PANE_SANDBOX_RW): the organization's own data,
#                      never the code the service runs. Every path is checked to be inside the checkout.
#   /srv/noc/mnt/node  the hub's own node installation, read-only: the agent CLIs are node programs with
#                      `#!/usr/bin/env node`, and they live under the hub's home where the pane user cannot
#                      go. Binding just that tree is what lets a pane start at all.
#   /tmp               a private tmpfs: no other process's temporary files, nothing left on the host.
#
# PANE_SANDBOX_ROOT is where the pane directories really live on the host (/srv/noc/home/<handle>); the
# private mount root is separate, so binding a directory never has to reach through a shadowed path.
#
# The process runs as the unprivileged pane user with its bounding, inheritable and ambient capability
# sets emptied, so a pane cannot regain privileges. Nothing here writes to the host: the trust
# directories, the masks and every mount live only inside this namespace and vanish with it.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "pane-sandbox: must run as root (the hub runs it)" >&2
  exit 77
fi

if [ "$#" -lt 4 ]; then
  echo "usage: pane-sandbox.sh <handle> <pane dir> <repo dir> <command> [args...]" >&2
  exit 64
fi

handle=$1
pane_dir=$2
repo_dir=$3
shift 3

PANE_USER=${PANE_SANDBOX_USER:-nocpane}
ROOT=${PANE_SANDBOX_ROOT:-/srv/noc/home}
MOUNT=${PANE_SANDBOX_MOUNT:-/srv/noc/mnt}
USERBIN=${PANE_SANDBOX_SETPRIV:-/usr/bin/setpriv}

# A handle is what the hub already validated, checked again here: this script is the one place that turns
# a name into a path.
case "$handle" in
  ''|*[!A-Za-z0-9._-]*) echo "pane-sandbox: bad handle" >&2; exit 64 ;;
esac
case "$pane_dir" in
  "$ROOT"/*) : ;;
  *) echo "pane-sandbox: pane directory is not under $ROOT" >&2; exit 64 ;;
esac
[ -d "$pane_dir" ] || { echo "pane-sandbox: pane directory does not exist" >&2; exit 66; }
[ -d "$repo_dir" ] || { echo "pane-sandbox: repository does not exist" >&2; exit 66; }
id -u "$PANE_USER" >/dev/null 2>&1 || { echo "pane-sandbox: user $PANE_USER does not exist" >&2; exit 67; }
[ -x "$USERBIN" ] || { echo "pane-sandbox: setpriv not found at $USERBIN" >&2; exit 69; }

mkdir -p "$MOUNT"
[ -d "$MOUNT" ] || { echo "pane-sandbox: cannot prepare $MOUNT" >&2; exit 73; }

# The namespace's own /bin/sh does the mounting; the fixed arguments come first and the pane's argv is
# passed through untouched after them.
exec /usr/bin/unshare --mount --pid --fork --kill-child --mount-proc -- /bin/sh -c '
set -eu
user=$1; repo=$2; pane=$3; root=$4; setpriv=$5; hostroot=$6; nodedir=$7
shift 7
mount --make-rprivate /

# A private place to hang the mounts: the host keeps only the empty mount point.
mount -t tmpfs -o mode=0755 tmpfs "$root"
mkdir -p "$root/repo" "$root/home"
mount --bind -o ro "$repo" "$root/repo"

# The pane directory is bound over its own name; every other pane directory is behind a mask, so no
# path inside this namespace reaches another person. The host directory is masked too: the bind has
# already taken the one directory this pane is allowed, so hiding the rest costs nothing and stops a
# pane from even listing who else has one.
mount --bind "$pane" "$root/home"
if [ -d "$hostroot" ]; then mount -t tmpfs -o mode=0700 tmpfs "$hostroot"; fi

# The runtime the hub itself uses, read-only, at a path the pane user can reach.
if [ -n "$nodedir" ] && [ -d "$nodedir" ]; then
  mkdir -p "$root/node"
  mount --bind -o ro "$nodedir" "$root/node"
fi

if [ -e "$root/repo/.env" ]; then mount --bind /dev/null "$root/repo/.env"; fi
if [ -d "$root/repo/.secrets" ]; then mount -t tmpfs -o mode=0700 tmpfs "$root/repo/.secrets"; fi
if [ -d "$root/repo/backups" ]; then mount -t tmpfs -o mode=0700 tmpfs "$root/repo/backups"; fi
if [ -d "$root/repo/mcp-server/config" ]; then mount -t tmpfs -o mode=0700 tmpfs "$root/repo/mcp-server/config"; fi
if [ -d "$root/repo/logs/pane" ]; then mount -t tmpfs -o mode=0700 tmpfs "$root/repo/logs/pane"; fi

# Agent binaries that live outside the node tree (OpenCode is a single-file binary): the hub passes
# only the configured agent directory, read-only, mounted at <root>/tools/<agent>. Nothing under the
# pane home or the hub state is reachable through it.
if [ -n "${PANE_SANDBOX_BINDS:-}" ]; then
  old_ifs=$IFS
  IFS=";"
  for pair in $PANE_SANDBOX_BINDS; do
    [ -n "$pair" ] || continue
    host_path=${pair%%=*}
    guest_path=${pair#*=}
    case "$guest_path" in
      "$root"/tools/*) : ;;
      *) echo "pane-sandbox: bind target is outside $root/tools" >&2; exit 64 ;;
    esac
    [ -d "$host_path" ] || { echo "pane-sandbox: bind source is not a directory" >&2; exit 66; }
    mkdir -p "$guest_path"
    mount --bind -o ro "$host_path" "$guest_path"
  done
  IFS=$old_ifs
fi

# An admin pane may change the organization data: the hub asks for the site pack (or another directory
# inside the checkout) to be rebound writable. The code stays read-only; a guest path outside the
# checkout, or a host path outside the repository, is refused.
if [ -n "${PANE_SANDBOX_RW:-}" ]; then
  old_ifs=$IFS
  IFS=";"
  for pair in $PANE_SANDBOX_RW; do
    [ -n "$pair" ] || continue
    host_path=${pair%%=*}
    guest_path=${pair#*=}
    case "$guest_path" in
      "$root"/repo/?*) : ;;
      *) echo "pane-sandbox: writable guest path is outside $root/repo" >&2; exit 64 ;;
    esac
    case "$host_path" in
      "$repo"/?*) : ;;
      *) echo "pane-sandbox: writable host path is outside the repository" >&2; exit 64 ;;
    esac
    [ -d "$host_path" ] || { echo "pane-sandbox: writable source is not a directory" >&2; exit 66; }
    mount --bind "$host_path" "$guest_path"
  done
  IFS=$old_ifs
fi

# Private scratch: what a pane leaves in /tmp dies with the session.
mount -t tmpfs -o mode=1777 tmpfs /tmp

cd "$root/repo"
exec "$setpriv" --reuid="$user" --regid="$user" --init-groups \
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs -- "$@"
' sh "$PANE_USER" "$repo_dir" "$pane_dir" "$MOUNT" "$USERBIN" "$ROOT" "${PANE_SANDBOX_NODE:-}" "$@"
