#!/usr/bin/env python3
"""Print the organizational context this pane session is allowed to use.

Run this inside a hub agent pane (the hub starts one for you):

    python3 scripts/hub_context.py            # the whole answer
    python3 scripts/hub_context.py --check    # just "ok" or why not

The hub injects two values into a pane's environment: `NOC_HUB_URL` and a `NOC_HUB_TOKEN` that belongs
to that one session. The hub answers with what the session may read — where the checkout and the site
pack are, and the connection registry (`scripts/resources.py list`: names and locations, and whether a
credential is configured, never the credential). Nothing here returns a secret; the tools that need one
run on the hub, not in the pane.

Outside a pane the variables are absent and this script says so instead of guessing an address. Stdlib
only, because a pane has the checkout and the node tree read-only and may have nothing else to run.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request


def main(argv: list[str]) -> int:
    url = (os.environ.get("NOC_HUB_URL") or "").rstrip("/")
    token = os.environ.get("NOC_HUB_TOKEN") or ""
    check = "--check" in argv
    if not url or not token:
        print(
            "hub_context: NOC_HUB_URL / NOC_HUB_TOKEN are not set. "
            "This script is meant to run inside a hub agent pane, which sets them for the session.",
            file=sys.stderr,
        )
        return 2
    request = urllib.request.Request(
        url + "/api/v1/pane/context",
        headers={"x-noc-pane-token": token, "accept": "application/json"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as error:
        detail = ""
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error", "")
        except Exception:  # noqa: BLE001 - the status is the answer
            pass
        print(f"hub_context: the hub refused this session ({error.code}{': ' + detail if detail else ''})", file=sys.stderr)
        return 1
    except (urllib.error.URLError, OSError) as error:
        print(f"hub_context: cannot reach the hub at {url} ({error})", file=sys.stderr)
        return 1

    if check:
        print("ok")
        return 0
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
