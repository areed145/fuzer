"""Passkey sign-in through Cloudflare Access, the way the other kk6gpv.net sites sign in.

An Access app guards one path of the deployment, /auth/passkey. Getting there means passing Access's login, which on
kk6gpv.net is a passkey through Pocket ID (Face ID or Touch ID, or a phone's passkey by QR code). Access then sends the
request on with a signed token, Cf-Access-Jwt-Assertion. Fuzer checks the token's signature against the team's
published keys, its audience (the Access app's tag, not a secret) and issuer, and starts its own session for the
account with that email. Everything else is unchanged: every API still needs Fuzer's session, and owners still approve
accounts and grant roles in Settings → Users.

On while FUZER_ACCESS_TEAM_DOMAIN (e.g. kk6gpv.cloudflareaccess.com) and FUZER_ACCESS_AUD are set.
"""

import os
import threading

import jwt

TOKEN_HEADER = "Cf-Access-Jwt-Assertion"
TOKEN_COOKIE = "CF_Authorization"
LEEWAY = 60  # seconds of clock difference allowed on exp / nbf
# Every account that signs in through Access has this tenant; the email Access verified is its object id. Never a
# UUID, so no Microsoft identity (tenant and object are UUIDs) can collide with one.
TENANT = "cloudflare-access"

_clients: dict[str, jwt.PyJWKClient] = {}
_lock = threading.Lock()


class AccessTokenError(ValueError):
    pass


def team_domain() -> str:
    value = os.environ.get("FUZER_ACCESS_TEAM_DOMAIN", "").strip().lower()
    return value.removeprefix("https://").rstrip("/")


def audience() -> str:
    return os.environ.get("FUZER_ACCESS_AUD", "").strip()


def enabled() -> bool:
    return bool(team_domain() and audience())


def _keys() -> jwt.PyJWKClient:
    """The team's published keys, cached for an hour and fetched again for a key id not seen yet (Access rotates)."""
    url = f"https://{team_domain()}/cdn-cgi/access/certs"
    with _lock:
        if url not in _clients:
            _clients[url] = jwt.PyJWKClient(url, cache_keys=True, lifespan=3600, timeout=10)
        return _clients[url]


def verify(token: str) -> dict:
    """The token's claims, if Access signed it for this app and it is current; AccessTokenError otherwise."""
    if not enabled():
        raise AccessTokenError("Passkey sign-in is not set up here")
    if not token:
        raise AccessTokenError("No Access token")
    try:
        key = _keys().get_signing_key_from_jwt(token).key
        claims = jwt.decode(token, key, algorithms=["RS256"], audience=audience(),
                            issuer=f"https://{team_domain()}", leeway=LEEWAY,
                            options={"require": ["exp", "iss", "aud"]})
    except jwt.PyJWKClientError as e:
        raise AccessTokenError(f"Could not read Access's keys: {e}") from None
    except jwt.InvalidTokenError as e:
        raise AccessTokenError(f"Access token refused: {e}") from None
    email = str(claims.get("email") or "").strip().lower()
    if "@" not in email:
        raise AccessTokenError("Access token names no email")
    claims["email"] = email
    return claims


def token_from(request) -> str:
    return request.headers.get(TOKEN_HEADER) or request.cookies.get(TOKEN_COOKIE) or ""
