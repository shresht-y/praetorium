"""The CLI's client mode: the same operations as `api.Api`, sent to the engine over HTTP (docs/http-api.md).

`Client` has `Api`'s methods and returns the engine's payloads, which are exactly what `Api` returns, so the CLI
renders them the same way in both modes. The engine's errors come back as the exceptions `Api` raises (a refused
write as `WriteRefused`, a held lease as `LeaseHeld`, …), so they map to the same exit codes.

When the engine can't be reached, `Client` raises `EngineDown`. The CLI then reads the vault directly, read-only,
and refuses writes rather than going around the engine (PLAN.md, "When the engine is down").
"""

from __future__ import annotations

import http.client
import json
import socket
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

from praetorium.errors import LeaseHeld, LockTimeout, SharedName, UsageError, WriteRefused
from praetorium.frontmatter import Value
from praetorium.identity import identity
from praetorium.leases import DEFAULT_TTL_S
from praetorium.vault import split_ref

TIMEOUT_S = 30.0  # how long a request may take beyond the `wait` it asks for


class EngineDown(Exception):
    """The engine didn't answer. `sent` says whether the request may have reached it (a write may have landed);
    `unresolved`, that its host name didn't resolve, which in an agent's sandbox usually means no network at all;
    `read`, that a read failed (it had no vault to fall back to), so the hint is about reading."""

    def __init__(self, message: str, *, sent: bool, unresolved: bool = False, read: bool = False):
        super().__init__(message)
        self.sent = sent
        self.unresolved = unresolved
        self.read = read


class EngineError(Exception):
    """The engine failed in a way no operation raises: a bug (500), or an answer that isn't the API's."""


def _seg(text: str) -> str:
    return quote(text, safe="")


class Client:
    def __init__(self, url: str, token: str, *, timeout: float = TIMEOUT_S):
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise UsageError(f"PRAETORIUM_URL must look like http://127.0.0.1:7341, not '{url}'.")
        self.url = url.rstrip("/")
        self.scheme, self.host, self.port = parts.scheme, parts.hostname, parts.port
        self.base = parts.path.rstrip("/")
        self.token = token
        self.timeout = timeout

    def close(self) -> None:
        pass  # one connection per request: nothing held between calls

    # --- transport ---------------------------------------------------------------------------------------------
    def _call(
        self, method: str, path: str, query: dict[str, Any] | None = None, body: dict | None = None, wait: float = 0.0
    ) -> dict:
        q = {k: v for k, v in (query or {}).items() if v is not None and v is not False}
        q = {k: (1 if v is True else v) for k, v in q.items()}
        target = self.base + path + ("?" + urlencode(q) if q else "")
        who = identity()
        headers: dict[str, str | bytes] = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            # as UTF-8 bytes: http.client would send a str as Latin-1, and fail on any other name
            "X-Praetorium-Agent": who["agent"].encode("utf-8"),
            "X-Praetorium-Role": who["role"].encode("utf-8"),
            "X-Praetorium-Session": who["session"].encode("utf-8"),
        }
        data = None
        if body is not None:
            data = json.dumps({k: v for k, v in body.items() if v is not None}).encode("utf-8")
            headers["Content-Type"] = "application/json"
        kind = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        conn = kind(self.host, self.port, timeout=self.timeout + wait)
        sent = False
        try:
            try:
                conn.connect()
            except socket.gaierror as exc:
                message = f"the engine's host name {self.host!r} (from {self.url}) doesn't resolve ({exc})"
                raise EngineDown(message, sent=False, unresolved=True) from None
            except OSError as exc:
                raise EngineDown(f"the engine at {self.url} is not answering ({exc})", sent=False) from None
            try:
                sent = True
                conn.request(method, target, body=data, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
            except (OSError, http.client.HTTPException) as exc:
                raise EngineDown(f"the engine at {self.url} stopped answering ({exc})", sent=sent) from None
        finally:
            conn.close()
        try:
            payload = json.loads(raw or b"{}")
        except ValueError:
            raise EngineError(f"{self.url} answered {resp.status} with something that isn't JSON.") from None
        if resp.status >= 400:
            raise _error(resp.status, payload)
        result: dict = payload
        return result

    def _get(self, path: str, **query: Any) -> dict:
        return self._call("GET", path, query, wait=float(query.get("wait") or 0))

    def _post(self, path: str, body: dict) -> dict:
        return self._call("POST", path, None, body, wait=float(body.get("wait") or 0))

    # --- reading -----------------------------------------------------------------------------------------------
    def search(
        self,
        query: str,
        *,
        unit: str = "bullet",
        limit: int | None = None,
        budget: int | None = None,
        include_all: bool = False,
        recall: bool = False,
    ) -> dict:
        return self._get("/search", q=query, unit=unit, limit=limit, budget=budget, all=include_all, recall=recall)

    def read(self, ref: str, *, tier: str | None = None, wait: float = 0.0) -> dict:
        name, heading, block = split_ref(ref)
        return self._get(f"/notes/{_seg(name)}", tier=tier, section=heading, block=block, wait=wait or None)

    def neighbors(
        self, ref: str, *, hops: int = 1, inbound: bool = False, outbound: bool = False, limit: int = 50
    ) -> dict:
        name = split_ref(ref)[0]
        return self._get(f"/notes/{_seg(name)}/neighbors", hops=hops, limit=limit, **{"in": inbound, "out": outbound})

    def backlinks(self, ref: str, *, unlinked: bool = False) -> dict:
        return self._get(f"/notes/{_seg(split_ref(ref)[0])}/backlinks", unlinked=unlinked)

    def graph(self, *, local: str | None = None, hops: int = 1) -> dict:
        return self._get("/graph", local=local, hops=hops)

    def agents(self) -> dict:
        return self._get("/agents")

    # --- writing -----------------------------------------------------------------------------------------------
    def append(self, ref: str, section: str, text: str, *, if_match: str | None = None, wait: float = 0.0) -> dict:
        body = {"note": ref, "section": section, "text": text, "if_match": if_match, "wait": wait or None}
        return self._post("/ops/append", body)

    def supersede(self, ref: str, match: str, text: str, *, if_match: str | None = None, wait: float = 0.0) -> dict:
        body = {"note": ref, "match": match, "text": text, "if_match": if_match, "wait": wait or None}
        return self._post("/ops/supersede", body)

    def set_props(
        self, ref: str, props: dict[str, Value | None], *, if_match: str | None = None, wait: float = 0.0
    ) -> dict:
        body = {"note": ref, "props": props, "if_match": if_match, "wait": wait or None}
        return self._post("/ops/set-props", body)

    def create(
        self,
        note_type: str,
        title: str,
        *,
        props: dict[str, Value] | None = None,
        body: str | None = None,
        folder: str | None = None,
        draft: bool = False,
        shared_name: bool = False,
    ) -> dict:
        payload: dict[str, Any] = {"type": note_type, "title": title, "props": props or None, "body": body}
        payload["folder"] = folder
        if shared_name:
            payload["shared_name"] = True
        return self._post("/ops/draft" if draft else "/ops/create", payload)

    def write_section(self, ref: str, body: str, *, if_match: str, lease: str | None = None) -> dict:
        name, heading, _ = split_ref(ref)
        if not heading:
            raise UsageError("write needs a section: 'Note#Heading'.")
        payload = {"note": name, "section": heading, "body": body, "if_match": if_match, "lease": lease}
        return self._post("/ops/replace-section", payload)

    def rename(self, ref: str, new_path: str, *, wait: float = 0.0, shared_name: bool = False) -> dict:
        body: dict[str, Any] = {"note": ref, "path": new_path, "wait": wait or None}
        if shared_name:
            body["shared_name"] = True
        return self._post("/ops/rename", body)

    # --- leases ------------------------------------------------------------------------------------------------
    def lease(self, ref: str, *, ttl: float = DEFAULT_TTL_S, wait: float = 0.0) -> dict:
        name, heading, block = split_ref(ref)
        body = {"note": name, "section": heading, "block": block, "ttl": ttl, "wait": wait or None}
        return self._post("/leases", body)

    def renew(self, token: str, *, ttl: float = DEFAULT_TTL_S) -> dict:
        return self._post(f"/leases/{_seg(token)}/renew", {"ttl": ttl})

    def release(self, token: str) -> dict:
        return self._call("DELETE", f"/leases/{_seg(token)}")

    def leases(self, ref: str | None = None) -> dict:
        return self._get("/leases", note=ref)

    # --- history -----------------------------------------------------------------------------------------------
    def versions(self, ref: str, *, limit: int = 20) -> dict:
        return self._get(f"/versions/{_seg(split_ref(ref)[0])}", limit=limit)

    def version_text(self, ref: str, digest: str) -> dict:
        return self._get(f"/versions/{_seg(split_ref(ref)[0])}/{_seg(digest)}")

    def events(
        self,
        *,
        agent: str | None = None,
        note: str | None = None,
        kind: str | None = None,
        since: str | None = None,
        limit: int = 50,
        until: str | None = None,
        before: int | None = None,
    ) -> dict:
        return self._get(
            "/events", agent=agent, note=note, kind=kind, since=since, until=until, before=before, limit=limit
        )


def _error(status: int, payload: dict) -> Exception:
    """The exception `Api` would have raised for this error response."""
    code, message = payload.get("error", ""), payload.get("message") or f"the engine answered {status}"
    if status in (423, 504):
        return LeaseHeld(message, payload.get("holders", []), int(payload.get("queued", 0)), payload.get("waited", 0))
    if status == 503:
        return LockTimeout(message)
    if status == 409 and "shared_with" in payload:
        try:
            return SharedName.from_json(payload)
        except (KeyError, TypeError, ValueError):
            return WriteRefused(message)
    if status == 409:
        return WriteRefused(message)
    if status == 404:
        return LookupError(message)
    if status == 401:
        return UsageError(f"The engine refused the token: check PRAETORIUM_TOKEN. ({message})")
    if 400 <= status < 500:
        return UsageError(message)
    return EngineError(f"The engine failed ({status} {code}): {message}")
