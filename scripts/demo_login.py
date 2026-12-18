"""Sign in to a deployment as the demo account and save the session as a Playwright storage state.

    CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... python scripts/demo_login.py https://fuzer.example.com demo-state.json

The deployment sits behind Cloudflare Access, and the demo account signs in with an Access service token: the one whose
Client ID the server names in FUZER_CF_DEMO_CLIENT_ID. Reads the token from the environment only, and uses only the
standard library. Open the deployment signed in with `browser.new_context(storage_state="demo-state.json")` (Python or
Node Playwright). The file holds the CF_Authorization cookie Access set, which lasts as long as the Access application's
session: keep it out of the repository. A context can instead send the two headers itself (`extra_http_headers`).
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from http.cookies import SimpleCookie
from urllib.parse import urlsplit


def main(base: str, state: str) -> None:
    client_id, secret = os.environ.get("CF_ACCESS_CLIENT_ID"), os.environ.get("CF_ACCESS_CLIENT_SECRET")
    if not client_id or not secret:
        sys.exit("Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in the environment")
    base = base.rstrip("/")
    request = urllib.request.Request(base + "/auth/me", headers={"CF-Access-Client-Id": client_id,
                                                                  "CF-Access-Client-Secret": secret})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.load(response)
            cookies = SimpleCookie()
            for header in response.headers.get_all("Set-Cookie") or []:
                cookies.load(header)
    except urllib.error.HTTPError as e:
        sys.exit(f"Access refused the service token: HTTP {e.code} {e.read()[:200].decode(errors='replace')}")
    user = body.get("user")
    if not user:
        sys.exit("Access let the token through, but Fuzer did not sign it in: is FUZER_CF_DEMO_CLIENT_ID its Client ID?")
    host = urlsplit(base).hostname
    saved = [{"name": name, "value": morsel.value, "domain": host, "path": morsel["path"] or "/",
              "expires": time.time() + int(morsel["max-age"] or 3600), "httpOnly": True,
              "secure": base.startswith("https://"), "sameSite": "Lax"} for name, morsel in cookies.items()]
    with open(state, "w") as f:
        json.dump({"cookies": saved, "origins": []}, f)
    print(f"Signed in as {user['display_name']} ({user['actor']}) in {body.get('project')}; session saved to {state}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
