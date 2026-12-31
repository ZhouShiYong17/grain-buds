"""Passkey sign-in: nothing but a verified authenticator response opens the API."""
from __future__ import annotations

import hashlib
import json
import secrets
import struct

import cbor2
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url as b64

ORIGIN = "http://grainbuds.localhost:8765"
SETUP = {"X-FM-Setup": "from-launcher"}
OPEN = {"/api/health", "/api/session", "/api/auth/login/options", "/api/auth/login/verify",
        "/api/auth/register/options", "/api/auth/register/verify"}


class Authenticator:
    """Minimal software authenticator (ES256, no attestation)."""

    def __init__(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.id = secrets.token_bytes(16)
        self.count = 0

    def _auth_data(self, flags: int) -> bytes:
        self.count += 1
        return hashlib.sha256(b"grainbuds.localhost").digest() + bytes([flags]) + struct.pack(">I", self.count)

    def _client_data(self, kind, options, origin) -> bytes:
        return json.dumps({"type": kind, "challenge": options["challenge"], "origin": origin}).encode()

    def _wrap(self, response) -> dict:
        return {"id": b64(self.id), "rawId": b64(self.id), "type": "public-key",
                "response": {k: b64(v) for k, v in response.items()}}

    def create(self, options, origin=ORIGIN, flags=0x45):
        n = self.key.public_key().public_numbers()
        cose = cbor2.dumps({1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")})
        data = self._auth_data(flags) + bytes(16) + struct.pack(">H", len(self.id)) + self.id + cose
        return self._wrap({"clientDataJSON": self._client_data("webauthn.create", options, origin),
                           "attestationObject": cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": data})})

    def get(self, options, origin=ORIGIN, flags=0x05):
        client, data = self._client_data("webauthn.get", options, origin), self._auth_data(flags)
        sig = self.key.sign(data + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return self._wrap({"clientDataJSON": client, "authenticatorData": data, "signature": sig})


def ceremony(client, kind, respond, headers=None, **kw):
    o = client.post(f"/api/auth/{kind}/options", headers=headers)
    assert o.status_code == 200, o.text
    body = {"challenge_id": o.json()["challenge_id"], "credential": respond(o.json()["options"], **kw)}
    return client.post(f"/api/auth/{kind}/verify", json=body, headers=headers), body


@pytest.fixture
def client(env, monkeypatch):
    from app.main import create_app, lock_state
    monkeypatch.setenv("FM_SETUP_KEY", SETUP["X-FM-Setup"])
    from app.security import passkeys
    passkeys.end_sessions()
    lock_state.lock_now()
    with TestClient(create_app(), base_url=ORIGIN) as c:
        yield c
    passkeys.end_sessions()


@pytest.fixture
def registered(client):
    a = Authenticator()
    r, _ = ceremony(client, "register", a.create, headers=SETUP)
    assert r.status_code == 200, r.text
    return a, {"X-FM-Token": r.json()["token"]}


def test_every_data_route_needs_a_session(client):
    assert "token" not in client.get("/api/session").json()
    checked = 0
    for path, ops in client.app.openapi()["paths"].items():
        if path in OPEN or not path.startswith("/api/"):
            continue
        url = path.replace("{", "").replace("}", "")
        for method in ops:
            for headers in ({}, {"X-FM-Token": "guess"}):
                assert client.request(method.upper(), url, headers=headers).status_code in (
                    (403,) if path == "/api/system/shutdown" else (401,)), (method, path)
            checked += 1
    assert checked > 100


def test_register_then_sign_in(client, registered):
    a, first = registered
    assert client.get("/api/accounts", headers=first).status_code == 200
    r, body = ceremony(client, "login", a.get)
    assert r.status_code == 200, r.text
    assert client.get("/api/accounts", headers={"X-FM-Token": r.json()["token"]}).status_code == 200
    # A captured response cannot be replayed.
    assert client.post("/api/auth/login/verify", json=body).status_code == 400
    assert client.get("/api/session").json() == {"authenticated": False, "passkey_registered": True, "version": "1.0.0"}


def test_bad_responses_are_rejected(client, registered):
    a, _ = registered
    forged = Authenticator()
    forged.id = a.id
    for respond, kw in ((forged.get, {}), (Authenticator().get, {}), (a.get, {"flags": 0x01}),  # 0x01: user not verified
                        (a.get, {"origin": "http://grainbuds.localhost:9999"}), (a.get, {"origin": "http://localhost:8765"}), (a.get, {"origin": "https://evil.example"})):
        assert ceremony(client, "login", respond, **kw)[0].status_code == 400
    # The Host header must not decide which origin is trusted.
    assert ceremony(client, "login", a.get, headers={"Host": "grainbuds.localhost:9999"},
                    origin="http://grainbuds.localhost:9999")[0].status_code == 400
    assert client.post("/api/auth/login/verify", json={"credential": {}}).status_code == 400
    # Pages of other local web apps are cross-origin.
    assert client.post("/api/auth/login/options", headers={"Origin": "http://localhost:3000"}).status_code == 403


def test_second_passkey_needs_a_session(client, registered):
    _, auth = registered
    assert client.post("/api/auth/register/options").status_code == 403
    second = Authenticator()
    assert ceremony(client, "register", second.create, headers=auth)[0].status_code == 200
    keys = client.get("/api/auth/passkeys", headers=auth).json()
    assert len(keys) == 2 and "public_key" not in keys[0]
    assert client.delete(f"/api/auth/passkeys/{b64(second.id)}", headers=auth).status_code == 200
    assert ceremony(client, "login", second.get)[0].status_code == 400
    assert client.delete(f"/api/auth/passkeys/{keys[0]['id']}", headers=auth).status_code == 400  # the last one stays


def test_setup_race_only_one_first_passkey(client):
    one, two = Authenticator(), Authenticator()
    options = [client.post("/api/auth/register/options", headers=SETUP).json() for _ in range(2)]
    codes = [client.post("/api/auth/register/verify", headers=SETUP, json={"challenge_id": o["challenge_id"],
                                                            "credential": a.create(o["options"])}).status_code
             for a, o in zip((one, two), options)]
    assert codes == [200, 403]


def test_lock_and_inactivity_end_the_session(client, registered, monkeypatch):
    from app.security import passkeys
    a, auth = registered
    client.post("/api/lock", headers=auth)
    assert client.get("/api/accounts", headers=auth).status_code == 401
    auth = {"X-FM-Token": ceremony(client, "login", a.get)[0].json()["token"]}
    real, offset = passkeys.time.monotonic, [0]

    class Clock:
        time = staticmethod(passkeys.time.time)
        monotonic = staticmethod(lambda: real() + offset[0])
    monkeypatch.setattr(passkeys, "time", Clock)
    offset[0] = 14 * 60
    assert client.get("/api/accounts", headers=auth).status_code == 200  # polling alone does not extend it
    offset[0] = 16 * 60
    assert client.get("/api/accounts", headers=auth).status_code == 401


def test_app_password_still_applies_after_passkey(client, registered):
    a, auth = registered
    client.post("/api/lock/configure", headers=auth, json={"enabled": True, "password": "hunter22"})
    client.post("/api/lock", headers=auth)
    auth = {"X-FM-Token": ceremony(client, "login", a.get)[0].json()["token"]}
    assert client.get("/api/accounts", headers=auth).status_code == 423
    assert client.post("/api/auth/register/options", headers=auth).status_code == 423
    assert client.post("/api/unlock", json={"password": "hunter22"}).status_code == 401  # no passkey session
    assert client.post("/api/unlock", json={"password": "hunter22"}, headers=auth).status_code == 200
    assert client.get("/api/accounts", headers=auth).status_code == 200


def test_launcher_key_only_allows_a_snapshot(client, registered, monkeypatch):
    monkeypatch.setenv("FM_SHUTDOWN_KEY", "k")
    key = {"X-FM-Shutdown": "k"}
    assert client.post("/api/backups", headers=key, json={}).status_code == 200
    assert client.post("/api/backups", headers={"X-FM-Shutdown": "x"}, json={}).status_code == 401
    assert client.get("/api/backups", headers=key).status_code == 401
    assert client.get("/api/accounts", headers=key).status_code == 401


def test_first_passkey_needs_the_launcher_key(client, monkeypatch):
    for headers in ({}, {"X-FM-Setup": "guess"}):
        assert client.post("/api/auth/register/options", headers=headers).status_code == 403
        assert client.post("/api/auth/register/verify", headers=headers, json={}).status_code == 403
    monkeypatch.delenv("FM_SETUP_KEY")
    assert client.post("/api/auth/register/options", headers={"X-FM-Setup": ""}).status_code == 403


def test_sensitive_actions_need_a_recent_check(client, registered, monkeypatch):
    from app.security import passkeys
    a, auth = registered
    key = client.get("/api/auth/passkeys", headers=auth).json()[0]["id"]
    sensitive = [("POST", "/api/data/export"), ("POST", "/api/data/wipe"), ("POST", "/api/backups/portable"),
                 ("POST", "/api/backups/restore"), ("GET", "/api/backups/download/x"), ("DELETE", "/api/backups/x"),
                 ("POST", "/api/reports/export"), ("GET", "/api/transactions/export.csv"),
                 ("GET", "/api/statements/1/original"), ("POST", "/api/lock/configure"),
                 ("POST", "/api/auth/register/options"), ("DELETE", f"/api/auth/passkeys/{key}")]
    paths = client.app.openapi()["paths"]
    monkeypatch.setattr(passkeys, "FRESH_SECONDS", -1)
    for method, path in sensitive:
        r = client.request(method, path, headers=auth)
        assert r.status_code == 403 and r.json()["reauth_required"], (method, path)
    # Any new route that sends a file out must be added to SENSITIVE or listed here on purpose.
    exports = {p for p in paths if any(w in p for w in ("export", "download", "original", "wipe"))}
    from app.main import SENSITIVE
    assert all(any(SENSITIVE.fullmatch(f"{m.upper()} {p}") for m in paths[p]) for p in exports)
    assert client.get("/api/accounts", headers=auth).status_code == 200
    monkeypatch.setattr(passkeys, "FRESH_SECONDS", 300)
    passkeys._sessions[passkeys._digest(auth["X-FM-Token"])]["verified"] -= 301
    assert client.post("/api/data/export", headers=auth).status_code == 403
    r, _ = ceremony(client, "login", a.get, headers=auth)
    assert r.json()["token"] == auth["X-FM-Token"]  # same session, so requests in flight keep working
    assert client.post("/api/data/export", headers=auth).status_code == 200


def test_names(client, registered):
    _, auth = registered
    key = client.get("/api/auth/passkeys", headers=auth).json()[0]
    assert key["name"] == "Passkey"
    assert client.patch(f"/api/auth/passkeys/{key['id']}", headers=auth, json={"name": "  Work   laptop "}).status_code == 200
    assert client.get("/api/auth/passkeys", headers=auth).json()[0]["name"] == "Work laptop"
    assert client.patch(f"/api/auth/passkeys/{key['id']}", json={"name": "x"}).status_code == 401
    assert client.patch("/api/auth/passkeys/nope", headers=auth, json={"name": "x"}).status_code == 400


def test_unreadable_store_does_not_reopen_setup(client, registered):
    from app.paths import keys_dir
    (keys_dir() / "passkeys.bin").write_bytes(b"PLAIN:broken")
    assert client.post("/api/auth/register/options").status_code == 400
    assert client.get("/api/session").status_code == 400


def test_both_loopback_addresses_are_held():
    from app.server import reserve_listeners
    first = reserve_listeners(None)
    second = reserve_listeners(None)
    try:
        ports = [{x.getsockname()[1] for x in group} for group in (first, second)]
        assert all(len(p) == 1 for p in ports) and ports[0] != ports[1]
        assert {x.getsockname()[0] for x in first} <= {"127.0.0.1", "::1"}
    finally:
        for x in first + second:
            x.close()
