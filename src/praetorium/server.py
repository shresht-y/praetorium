"""`praetoriumd`: the engine, serving the HTTP JSON API in docs/http-api.md. Standard library only.

- **Threads.** Each listener accepts connections and hands them to one shared pool of worker threads, at most
  `MAX_CONNECTIONS` at a time; a connection beyond that gets `503` at once (`Refuser`). Each worker thread keeps
  its own `Api` (one index connection), reused across requests. Writes are serialized by the vault's OS write
  lock, as they are between processes, so threads need no lock of their own. Up to `LISTEN_BACKLOG` connections
  wait to be accepted while a listener falls behind (#51).
- **Identity.** Each request runs as the agent named by its `X-Praetorium-*` headers (`identity.acting_as`);
  without them it is a guest.
- **Access.** Every request needs `Authorization: Bearer <token>`, checked against the token file (`tokens.py`)
  before its body is read. The engine listens on loopback and Tailscale addresses only (`check_listen`).
- **The hub UI** (Task 3a). `/app/` serves the built UI from the package's `ui_dist` folder, without a token: it
  holds no data, and the page signs in before it reads anything. `/` redirects there; the API keeps its paths.
- **Browser sign-in** (Task 3a). `POST /session` trades the token for a cookie (sessions.py). The cookie opens GETs
  from the engine's own pages (an `Origin` must match the `Host`), never a write, a lease or `/mcp`.
- **Vault files** (Task 3b). `GET /files/<path>` serves an image from the vault (files.py), with the same credential
  as a read: never a file outside the vault, hidden, in a skipped folder or of another type, as written or as it
  resolves on disk.
- **Holding a worker.** A request's line and headers must arrive within `IDLE_TIMEOUT_S`, and its body within a
  deadline scaled to its size, however slowly the bytes trickle in (`_Deadline`); one tailnet address holds at
  most `MAX_PER_PEER` workers at once. So nobody can keep the pool busy without a token. A worker waiting for a
  kept-alive connection's next request gives up when the engine stops, so an open browser tab can't hold up a stop.
- **MCP.** `POST /mcp` is MCP's streamable HTTP transport over the same tools as `praetorium mcp` (mcp.py), with the
  same token, identity headers and limits; every answer is one JSON body (no event streams, no sessions).
- **Git sync.** With `--git-sync`, a `SyncLoop` thread (sync.py) commits, pushes and pulls the vault on timers, and
  makes a last commit and push when the engine stops. `GET /sync` reports it.
- **One engine per vault, and `praetoriumd stop`** (running.py): the engine holds an OS lock on the vault while it
  serves, and stops cleanly on a stop request, the only clean stop for an engine run by Task Scheduler.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import io
import ipaddress
import json
import os
import queue
import select
import selectors
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from socket import AF_INET, AF_INET6, MSG_PEEK, SHUT_WR, socket
from typing import Any, TypeVar
from urllib.parse import parse_qs, unquote, urlsplit

from praetorium import __version__, autostart, files, mcp
from praetorium.api import TIERS, Api
from praetorium.errors import LeaseHeld, LockTimeout, SharedName, UsageError, WaitCancelled, WriteRefused
from praetorium.history import History, kinds_of, now_iso, utc_time
from praetorium.identity import HUB, MAX_ID_LEN, acting_as, checked, make, observed
from praetorium.leases import DEFAULT_TTL_S, MAX_WAIT_S, cancellable, lease_ref
from praetorium.linkouts import check_links
from praetorium.logfile import RotatingLog
from praetorium.private import open_warning
from praetorium.query import QueryError
from praetorium.running import STOP_POLL_S, STOP_WAIT_S, Claim, describe, engine_info, request_stop, running
from praetorium.schema import schema_stamp
from praetorium.search import UNITS
from praetorium.sessions import SESSION_S, ForeignSessionsFile, SessionStore, cookie_name, sessions_path
from praetorium.stream import MAX_STREAMS, PAGE, Broadcaster, StreamsFull, Subscription
from praetorium.sync import COMMIT_EVERY_S, MAX_EVERY_S, MIN_EVERY_S, PULL_EVERY_S, Sync, SyncError, SyncLoop
from praetorium.tokens import TokenStore, default_path
from praetorium.vault import AmbiguousNote, split_ref
from praetorium.watcher import INTERVAL_S, Watcher

_T = TypeVar("_T")

DEFAULT_PORT = 7341
MAX_CONNECTIONS = 64  # worker threads, and so connections served at once; beyond it a connection gets 503
# Connections a listener's OS queue holds until it accepts them. A listener falls behind while its thread waits for
# the GIL behind busy workers or starts a pool thread; with socketserver's default of 5, Windows then refused a
# burst outright (#51). 128 is honoured as-is everywhere (Windows caps at 200, macOS at 128, Linux at somaxconn).
# Only connections not yet accepted wait here: every cap, deadline and token check applies once they are.
LISTEN_BACKLOG = 128
MAX_BODY = 1_000_000  # bytes in a request body
DRAIN_LIMIT = 8 * MAX_BODY  # a larger body is not read at all: the connection is closed on it
IDLE_TIMEOUT_S = 15.0  # a request's line and headers must have arrived this long after the worker began waiting
IDLE_POLL_S = 0.2  # how often a worker waiting for a kept-alive connection's next request checks for a stop
BODY_FLOOR_S = 10.0  # a body gets at least this long to arrive once its headers have
BODY_RATE = 16_384  # bytes a second: a larger body gets longer, at this rate
MAX_PER_PEER = 16  # connections served at once for one tailnet address; loopback shares the whole pool
UNAUTH_DRAIN = 65_536  # bytes of a body read out (and discarded) to answer 401; a larger one closes the connection
SIGNIN_MAX = 4096  # bytes in a sign-in body (`POST /session`), read before any credential is known
LINGER_S = 2.0  # a refused connection is kept open this long at most, to read out the client's request
MAX_LINGERING = 256  # refused connections kept open at once; beyond it they are closed straight after the 503
LATE_BIND_S = 2.0  # how often a listen address this machine doesn't have yet is tried again
HEARTBEAT_S = 10.0  # an idle event stream sends a comment this often, so proxies and clients keep it open
CREDENTIAL_CHECK_S = 1.0  # an event stream checks this often that its token or sign-in still holds
UI_DIST = Path(__file__).parent / "ui_dist"  # the built hub UI (ui/ builds it; committed, so installs need no Node)
MAX_FILE = 25_000_000  # bytes in a vault file /files serves: images, not archives
FILE_CHUNK = 65_536  # bytes sent at a time
# A vault file can't run anything, if opened on its own: an SVG's scripts would otherwise run in the hub's origin
FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
# Sent with every vault file and its 304 (docs/http-api.md, "Vault files"); the browser tests' fake engine sends the
# same, from ui/e2e/fixtures/csp.json, which tests/test_ui_fixtures.py keeps equal to this (audit 3b L6)
FILE_HEADERS = {
    "Cache-Control": "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": FILE_CSP,
}
UNSAFE_IN_NAME = frozenset("/\\:\x00")  # in a UI path segment: separators, a drive, NUL
UI_ASSETS = "assets"  # Vite's folder of content-hashed files: cached for good, and never answered with the page
# File types by extension, fixed here: `mimetypes` reads the Windows registry, which can map `.js` to text/plain
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
}
# The page may load only what the engine serves. Styles allow inline ones (the pane library sets them); scripts don't.
UI_CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
    "font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; "
    "frame-ancestors 'none'; form-action 'self'"
)
# Where the engine may listen: this machine, and the tailnet (Tailscale's CGNAT range and its IPv6 prefix).
ALLOWED_NETS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("fd7a:115c:a1e0::/48"),
)


class HttpError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status, self.code, self.extra = status, code, extra


def check_listen(host: str) -> str:
    """The address to bind for `host`, which must be a loopback or Tailscale address. Wildcards and LAN or
    public addresses are refused: the engine must never be reachable from outside this machine and the tailnet."""
    name = host.strip().strip("[]")
    if name.lower() == "localhost":
        return "127.0.0.1"
    try:
        addr = ipaddress.ip_address(name)
    except ValueError:
        raise UsageError(f"--listen takes an IP address or localhost, not '{host}'.") from None
    if addr.is_unspecified or not any(addr in net for net in ALLOWED_NETS):
        raise UsageError(
            f"Refusing to listen on {addr}: praetoriumd listens only on loopback (127.0.0.1, ::1) and Tailscale "
            "addresses (100.64.0.0/10, fd7a:115c:a1e0::/48). Find this machine's with `tailscale ip`."
        )
    return str(addr)


def _url(address: tuple[Any, ...]) -> str:
    host, port = str(address[0]), int(address[1])
    return f"http://[{host}]:{port}" if ":" in host else f"http://{host}:{port}"


def notice(line: str) -> None:
    """A line about the engine itself on standard error, even with --quiet (which turns off the request log)."""
    ts = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    print(f"{ts} praetoriumd: {line}", file=sys.stderr, flush=True)


def parse_listen(spec: str, port: int) -> tuple[str, int]:
    """`HOST`, `HOST:PORT` or `[V6]:PORT` -> (checked host, port)."""
    spec = spec.strip()
    if spec.startswith("["):
        host, _, rest = spec[1:].partition("]")
        rest = rest.removeprefix(":")
    elif spec.count(":") == 1:
        host, _, rest = spec.partition(":")
    else:  # an IPv4 address or localhost without a port, or a bare IPv6 address
        host, rest = spec, ""
    if rest:
        try:
            port = int(rest)
        except ValueError:
            raise UsageError(f"Bad port in --listen {spec}.") from None
    return check_listen(host), port


def origin_allowed(origin: str) -> bool:
    """Whether a browser page at `origin` may call /mcp: one served from this machine or a tailnet address. MCP
    requires the check against DNS rebinding, where a page on an attacker's name reaches a local server; so a page's
    host name is never trusted, only `localhost` and the addresses the engine may listen on."""
    parts = urlsplit(origin)
    name = parts.hostname
    if parts.scheme not in ("http", "https") or not name:
        return False  # `null` (a sandboxed page or a file) included
    if name == "localhost":
        return True
    try:
        addr = ipaddress.ip_address(name)
    except ValueError:
        return False
    return any(addr in net for net in ALLOWED_NETS)


def same_origin(origin: str, host: str) -> bool:
    """Whether a browser page at `origin` is the page the engine served at `host` (the request's `Host`): the check
    on everything the sign-in cookie opens. A host name is fine here, the hub's tailnet name included: a page on
    another name that resolves to the engine (DNS rebinding) gets no cookie from the browser, and signing in needs
    the token."""
    parts = urlsplit(origin)
    return parts.scheme in ("http", "https") and bool(host) and parts.netloc.lower() == host.strip().lower()


def _iso(when: datetime | None) -> str | None:
    return None if when is None else when.isoformat(timespec="seconds").replace("+00:00", "Z")


# --- error mapping ---------------------------------------------------------------------------------------------
def error_for(exc: BaseException) -> HttpError:
    """The HTTP error for an exception from an operation (docs/http-api.md, "Errors")."""
    if isinstance(exc, HttpError):
        return exc
    if isinstance(exc, LeaseHeld):
        status, code = (504, "timeout") if exc.waited > 0 else (423, "lease_held")
        return HttpError(status, code, str(exc), holders=exc.holders, queued=exc.queued, waited=round(exc.waited, 1))
    if isinstance(exc, LockTimeout):
        return HttpError(503, "busy", str(exc))
    if isinstance(exc, WaitCancelled):
        return HttpError(503, "cancelled", str(exc))
    if isinstance(exc, SharedName):  # Task 2g: the notes with the name and the links it would affect
        return HttpError(409, "refused", str(exc), **exc.to_json())
    if isinstance(exc, WriteRefused):
        return HttpError(409, "refused", str(exc))
    if isinstance(exc, AmbiguousNote):
        return HttpError(400, "ambiguous", str(exc), candidates=exc.candidates)
    if isinstance(exc, LookupError):
        return HttpError(404, "not_found", str(exc.args[0]) if exc.args else "Not found.")
    if isinstance(exc, QueryError) and exc.position is not None:  # where a query box underlines it (Task 3f)
        return HttpError(400, "usage", str(exc), position=exc.position, length=exc.length)
    if isinstance(exc, (UsageError, ValueError)):
        return HttpError(400, "usage", str(exc))
    if isinstance(exc, sqlite3.OperationalError):
        return HttpError(503, "busy", f"The vault's database is busy ({exc}). Try again shortly.")
    return HttpError(500, "internal", "The engine hit an unexpected error; its log has the details.")


# --- request parameters ----------------------------------------------------------------------------------------
@dataclass
class Request:
    method: str
    parts: list[str]  # decoded path segments
    query: dict[str, str]
    body: dict[str, Any]

    def q(self, name: str, default: str | None = None) -> str | None:
        return self.query.get(name, default)

    def flag(self, name: str) -> bool:
        raw = self.query.get(name)
        if raw is None:
            return False
        if raw.lower() in ("", "1", "true", "yes"):
            return True
        if raw.lower() in ("0", "false", "no"):
            return False
        raise UsageError(f"'{name}' is a flag: 1 or 0.")

    def num(self, name: str, default: float, lo: float, hi: float, *, src: str = "query") -> float:
        raw = self.body.get(name) if src == "body" else self.query.get(name)
        if raw is None or raw == "":
            return default
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise UsageError(f"'{name}' must be a number.") from None
        if not lo <= value <= hi:
            raise UsageError(f"'{name}' must be between {lo:g} and {hi:g}.")
        return value

    def int(self, name: str, default: int, lo: int, hi: int) -> int:
        value = self.num(name, default, lo, hi)
        if value != int(value):
            raise UsageError(f"'{name}' must be a whole number.")
        return int(value)

    def text(self, name: str, *, required: bool = True) -> str | None:
        value = self.body.get(name)
        if value is None:
            if required:
                raise UsageError(f"The body needs '{name}'.")
            return None
        if not isinstance(value, str):
            raise UsageError(f"'{name}' must be a string.")
        return value

    def switch(self, name: str) -> bool:
        """A true/false field of the body; missing or null is false."""
        value = self.body.get(name)
        if value is None:
            return False
        if not isinstance(value, bool):
            raise UsageError(f"'{name}' must be true or false.")
        return value

    def wait(self, src: str = "query") -> float:
        return self.num("wait", 0.0, 0.0, MAX_WAIT_S, src=src)

    def note(self) -> str:
        """The note a `/notes/{note}…` or `/versions/{note}…` request addresses: `path=` wins over the segment."""
        ref = self.query.get("path") or (self.parts[1] if len(self.parts) > 1 else "")
        if not ref:
            raise UsageError("Name the note: /notes/{id} or ?path=Folder/Note.md.")
        return ref


def _props(value: Any, name: str = "props") -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(
        v is None or isinstance(v, str) or (isinstance(v, list) and all(isinstance(x, str) for x in v))
        for v in value.values()
    ):
        raise UsageError(f"'{name}' must be an object of strings, string lists or null.")
    return value


# --- routes ----------------------------------------------------------------------------------------------------
def r_search(api: Api, r: Request) -> dict:
    unit = r.q("unit", "bullet") or "bullet"
    if unit not in UNITS:
        raise UsageError(f"unit must be one of {', '.join(UNITS)}.")
    budget = r.q("budget")
    return api.search(
        r.q("q") or "",
        unit=unit,
        limit=r.int("limit", 0, *mcp.BOUNDS["search"]["limit"]) if r.q("limit") else None,
        budget=int(r.num("budget", 0, *mcp.BOUNDS["search"]["budget"])) if budget else None,
        include_all=r.flag("all"),
        recall=r.flag("recall"),
        explain=r.flag("why"),
        printed=r.flag("printed"),
    )


def r_note(api: Api, r: Request) -> dict:
    ref = r.note()
    tier = r.q("tier")
    if tier is not None and tier not in TIERS:
        raise UsageError(f"tier must be one of {', '.join(TIERS)}.")
    if block := r.q("block"):
        ref = f"{ref}#^{block.lstrip('^')}"
    elif section := r.q("section"):
        ref = f"{ref}#{section}"
    return api.read(ref, tier=tier, wait=r.wait(), render=r.flag("render"))


def r_neighbors(api: Api, r: Request) -> dict:
    return api.neighbors(
        r.note(),
        hops=r.int("hops", 1, *mcp.BOUNDS["neighbors"]["hops"]),
        inbound=r.flag("in"),
        outbound=r.flag("out"),
        limit=r.int("limit", 50, *mcp.BOUNDS["neighbors"]["limit"]),
    )


def r_backlinks(api: Api, r: Request) -> dict:
    return api.backlinks(r.note(), unlinked=r.flag("unlinked"))


def r_graph(api: Api, r: Request) -> dict:
    return api.graph(local=r.q("local") or None, hops=r.int("hops", 1, *mcp.BOUNDS["neighbors"]["hops"]))


def r_agents(api: Api, r: Request) -> dict:
    return api.agents()


def r_versions(api: Api, r: Request) -> dict:
    if len(r.parts) == 3:
        return api.version_text(r.note(), r.parts[2])
    return api.versions(r.note(), limit=r.int("limit", 20, *mcp.BOUNDS["versions"]["limit"]))


def r_events(api: Api, r: Request) -> dict:
    return api.events(
        agent=r.q("agent"),
        note=r.q("note"),
        kind=r.q("kind"),
        since=r.q("since"),
        until=r.q("until"),
        before=None if r.q("before") is None else r.int("before", 0, *mcp.BOUNDS["events"]["before"]),
        limit=r.int("limit", 50, *mcp.BOUNDS["events"]["limit"]),
    )


def r_leases(api: Api, r: Request) -> dict:
    return api.leases(r.q("note"))


def r_append(api: Api, r: Request) -> dict:
    return api.append(
        r.text("note") or "",
        r.text("section") or "",
        r.text("text") or "",
        if_match=r.text("if_match", required=False),
        wait=r.wait("body"),
    )


def r_supersede(api: Api, r: Request) -> dict:
    if r.body.get("block") is not None:
        raise UsageError("supersede by 'block' is not supported yet; give 'match', text from the one bullet.")
    return api.supersede(
        r.text("note") or "",
        r.text("match") or "",
        r.text("text") or "",
        if_match=r.text("if_match", required=False),
        wait=r.wait("body"),
    )


def r_set_props(api: Api, r: Request) -> dict:
    props = _props(r.body.get("props"))
    if not props:
        raise UsageError("The body needs 'props': the keys to set (null removes one).")
    return api.set_props(r.text("note") or "", props, if_match=r.text("if_match", required=False), wait=r.wait("body"))


def r_replace_section(api: Api, r: Request) -> dict:
    note, section = r.text("note") or "", r.text("section") or ""
    if_match = r.text("if_match", required=False)
    if not if_match:
        raise UsageError("replace-section needs 'if_match': the section_hash from your last read of the section.")
    return api.write_section(
        f"{note}#{section}", r.text("body") or "", if_match=if_match, lease=r.text("lease", required=False)
    )


def _create(api: Api, r: Request, draft: bool) -> dict:
    props = {k: v for k, v in _props(r.body.get("props")).items() if v is not None}
    return api.create(
        r.text("type") or "",
        r.text("title") or "",
        props=props,
        body=r.text("body", required=False),
        folder=r.text("folder", required=False),
        draft=draft,
        shared_name=r.switch("shared_name"),
    )


def r_create(api: Api, r: Request) -> dict:
    return _create(api, r, draft=False)


def r_draft(api: Api, r: Request) -> dict:
    return _create(api, r, draft=True)


def r_rename(api: Api, r: Request) -> dict:
    return api.rename(
        r.text("note") or "", r.text("path") or "", wait=r.wait("body"), shared_name=r.switch("shared_name")
    )


def r_lease(api: Api, r: Request) -> dict:
    ref = r.text("note") or ""
    if block := r.text("block", required=False):
        ref = f"{ref}#^{block.lstrip('^')}"
    elif section := r.text("section", required=False):
        ref = f"{ref}#{section}"
    return api.lease(ref, ttl=r.num("ttl", DEFAULT_TTL_S, 0, 1e9, src="body"), wait=r.wait("body"))


def r_renew(api: Api, r: Request) -> dict:
    return api.renew(r.parts[1], ttl=r.num("ttl", DEFAULT_TTL_S, 0, 1e9, src="body"))


def r_release(api: Api, r: Request) -> dict:
    return api.release(r.parts[1])


Route = Callable[[Api, Request], dict]
# (method, path pattern, handler, status on success). `*` matches one segment.
ROUTES: list[tuple[str, tuple[str, ...], Route, int]] = [
    ("GET", ("search",), r_search, 200),
    ("GET", ("notes",), r_note, 200),
    ("GET", ("notes", "*"), r_note, 200),
    ("GET", ("notes", "*", "neighbors"), r_neighbors, 200),
    ("GET", ("notes", "*", "backlinks"), r_backlinks, 200),
    ("GET", ("graph",), r_graph, 200),
    ("GET", ("agents",), r_agents, 200),
    ("GET", ("versions", "*"), r_versions, 200),
    ("GET", ("versions", "*", "*"), r_versions, 200),
    ("GET", ("events",), r_events, 200),
    ("GET", ("leases",), r_leases, 200),
    ("POST", ("ops", "append"), r_append, 200),
    ("POST", ("ops", "supersede"), r_supersede, 200),
    ("POST", ("ops", "set-props"), r_set_props, 200),
    ("POST", ("ops", "replace-section"), r_replace_section, 200),
    ("POST", ("ops", "create"), r_create, 201),
    ("POST", ("ops", "draft"), r_draft, 201),
    ("POST", ("ops", "rename"), r_rename, 200),
    ("POST", ("leases",), r_lease, 201),
    ("POST", ("leases", "*", "renew"), r_renew, 200),
    ("DELETE", ("leases", "*"), r_release, 200),
]


def match(method: str, parts: list[str]) -> tuple[Route, int]:
    shape_found = False
    for m, pattern, handler, status in ROUTES:
        if len(pattern) == len(parts) and all(p in ("*", s) for p, s in zip(pattern, parts, strict=True)):
            if m == method:
                return handler, status
            shape_found = True
    if shape_found:
        raise HttpError(405, "method_not_allowed", f"{method} isn't allowed on /{'/'.join(parts)}.")
    raise HttpError(404, "not_found", f"No such endpoint: /{'/'.join(parts)}. See docs/http-api.md.")


# --- the engine ------------------------------------------------------------------------------------------------
class Engine:
    """What every listener shares: the vault, the tokens, the worker pool and its connection slots."""

    def __init__(
        self,
        vault: Path,
        tokens: TokenStore,
        *,
        max_connections: int = MAX_CONNECTIONS,
        max_streams: int = MAX_STREAMS,
        max_per_peer: int = MAX_PER_PEER,
        watch_interval: float = INTERVAL_S,
        quiet: bool = False,
        git_sync: bool = False,
        pull_every: float = PULL_EVERY_S,
        commit_every: float = COMMIT_EVERY_S,
        ui_dir: Path = UI_DIST,
        links: list[dict[str, str]] | None = None,
    ):
        self.vault = vault
        self.links = list(links or [])  # link-out URL templates for the hub, checked (linkouts.py)
        self.ui_dir = ui_dir
        self.tokens = tokens
        self.sessions = SessionStore(sessions_path(tokens.path), tokens)  # browser sign-ins, next to the tokens
        self.quiet = quiet
        # checked first, before anything is opened: asked to sync a repository unfit for it, the engine refuses
        # to start (SyncError)
        self.sync = (
            SyncLoop(vault, pull_every=pull_every, commit_every=commit_every, log=self.log) if git_sync else None
        )
        self.stopping = threading.Event()  # ends event streams and cancels waits
        self.events = Broadcaster(vault, max_streams=max_streams)
        self.watcher = Watcher(vault, interval=watch_interval, log=self.log)
        self.slots = threading.BoundedSemaphore(max_connections)
        self.max_per_peer = max_per_peer
        self._peers: dict[str, int] = {}  # tailnet address -> connections it holds now
        self._peers_lock = threading.Lock()
        self.pool = ThreadPoolExecutor(max_workers=max_connections, thread_name_prefix="praetoriumd")
        self.refuser = Refuser(log=self.log)
        self._local = threading.local()
        self._apis: list[Api] = []
        self._apis_lock = threading.Lock()
        self.mcp = mcp.Server(self.api, log=self.log)  # /mcp: tool calls run on the worker thread's Api
        self.started = now_iso()
        # the daemon's listen addresses, for GET /health; set by Daemon
        self.addresses: Callable[[], dict[str, list[str]]] = lambda: {"listening": [], "waiting": []}

    def health(self) -> dict[str, Any]:
        """`GET /health`: the engine itself, for a client or a person checking it came up."""
        return {
            "version": __version__,
            "vault": self.vault.resolve().name,
            "pid": os.getpid(),
            "started": self.started,
            **self.addresses(),
            "git_sync": self.sync is not None,
            "links": self.links,
        }

    def api(self) -> Api:
        """This worker thread's `Api`, opened on its first request and kept for the next, until the vault's schema
        file changes: then it is opened again, so the engine enforces the schema a direct-mode command would."""
        api: Api | None = getattr(self._local, "api", None)
        stamp = schema_stamp(self.vault)
        if api is not None and self._local.stamp != stamp:
            with self._apis_lock:
                self._apis.remove(api)
            api.close()
            api = None
        if api is None:
            api = Api(self.vault)
            self._local.api, self._local.stamp = api, stamp
            with self._apis_lock:
                self._apis.append(api)
        return api

    def take_peer(self, host: str) -> bool:
        """Count a connection from `host` against its cap: False, and nothing counted, if it is at the cap."""
        if not peer_capped(host):
            return True
        with self._peers_lock:
            if self._peers.get(host, 0) >= self.max_per_peer:
                return False
            self._peers[host] = self._peers.get(host, 0) + 1
            return True

    def drop_peer(self, host: str) -> None:
        if not peer_capped(host):
            return
        with self._peers_lock:
            left = self._peers.get(host, 0) - 1
            if left > 0:
                self._peers[host] = left
            else:
                self._peers.pop(host, None)

    def sync_status(self) -> dict:
        return self.sync.status() if self.sync is not None else {"enabled": False}

    def close(self) -> None:
        self.stopping.set()  # waits are cancelled and event streams end, so the workers finish soon
        self.watcher.stop()
        self.events.stop()
        self.pool.shutdown(wait=True, cancel_futures=True)  # every request already taken is answered first
        if self.sync is not None:
            self.sync.stop()  # a last commit and push, holding every write an agent was told succeeded (audit 2e M3)
        self.refuser.stop()
        with self._apis_lock:
            for api in self._apis:
                api.close()
            self._apis.clear()

    def log(self, line: str) -> None:
        if not self.quiet:
            ts = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
            print(f"{ts} {line}", file=sys.stderr, flush=True)


class _Deadline(io.RawIOBase):
    """The reading end of a connection, with a deadline. Each read waits only for the time left until `until`, so a
    client trickling a byte at a time can't keep a request open past it (a socket timeout alone applies per read,
    and every byte restarts it).

    While `idle` (no byte of the next request yet: a kept-alive connection between requests), the wait also ends
    once `stopping` is set, as if the client had closed. A browser polls more often than the idle timeout, so its
    worker would otherwise hold up the engine's stop for as long as the page stays open."""

    def __init__(self, sock: socket, timeout: float, stopping: threading.Event | None = None):
        self.sock, self.timeout = sock, timeout  # `timeout`: the socket's own, put back after each read (for writes)
        self.until = time.monotonic() + timeout
        self.stopping = stopping
        self.idle = False

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        left = self.until - time.monotonic()
        if left <= 0:
            raise TimeoutError("the request took too long to arrive")
        try:
            while self.idle and self.stopping is not None:
                if self.stopping.is_set():
                    return 0  # read as the client closing: the worker finishes
                left = self.until - time.monotonic()
                if left <= 0:
                    raise TimeoutError("the request took too long to arrive")
                self.sock.settimeout(min(left, IDLE_POLL_S))
                try:
                    got = self.sock.recv_into(buffer)
                except TimeoutError:
                    continue
                self.idle = False  # the request has begun: it is read to the end and answered, stopping or not
                return got
            self.sock.settimeout(left)
            return self.sock.recv_into(buffer)
        finally:
            with suppress(OSError):
                self.sock.settimeout(self.timeout)


def peer_capped(host: str) -> bool:
    """Whether `MAX_PER_PEER` applies to a client address: to all but loopback, where a local fleet shares one
    address (and a local process could stop the engine anyway)."""
    try:
        return not ipaddress.ip_address(host).is_loopback
    except ValueError:
        return True


def _busy_response() -> bytes:
    body = json.dumps({"error": "busy", "message": "The engine is serving its maximum of connections. Retry shortly."})
    head = (
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nRetry-After: 1\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    )
    return (head + body).encode()


class Refuser:
    """Answers connections over the cap with `503 busy`, then keeps each one open until the client closes it.

    The 503 goes out as soon as the connection is accepted, usually before the request arrives. Closing the socket
    then would make the OS answer the late request with a reset, and on Windows a reset destroys the 503 the client
    already holds (WinError 10053) instead of letting it read it. So the engine half-closes (the client sees the
    end of the answer) and reads and discards what arrives until the client closes, at most `LINGER_S`. One thread
    watches every such socket, so a silent client delays no other refusal. It outlives any error: on one it closes
    what it holds (those clients may see a reset) and carries on.
    """

    def __init__(
        self, *, linger: float = LINGER_S, limit: int = MAX_LINGERING, log: Callable[[str], None] | None = None
    ):
        self.linger, self.limit = linger, limit
        self.log = log or (lambda line: None)
        self._new: queue.SimpleQueue[socket] = queue.SimpleQueue()
        self._open: dict[socket, float] = {}  # socket -> when to give up on it; the refuser thread's own
        self._count = 0  # sockets handed over and not yet closed
        self._lock = threading.Lock()
        self._stopping = threading.Event()
        self._thread: threading.Thread | None = None

    def refuse(self, sock: socket) -> None:
        """On a listener thread: answer now, and hand the socket to the refuser thread to close."""
        try:
            sock.sendall(_busy_response())
            sock.shutdown(SHUT_WR)
        except OSError:
            sock.close()
            return
        with self._lock:
            if self._stopping.is_set() or self._count >= self.limit:
                sock.close()  # overwhelmed or stopping: the client may see a reset instead of the 503
                return
            self._count += 1
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="praetoriumd-refuser", daemon=True)
                self._thread.start()
        self._new.put(sock)

    def stop(self) -> None:
        with self._lock:
            self._stopping.set()
            thread = self._thread
        if thread is not None:
            thread.join()

    def _run(self) -> None:
        with selectors.DefaultSelector() as watch:  # not select.select: no FD_SETSIZE limit on POSIX (audit L8)
            while not self._stopping.is_set():
                try:
                    self._take(watch, wait=not self._open)
                    if self._open:
                        self._serve(watch)
                except Exception as exc:  # the refuser must outlive any one failure (audit M2)
                    self.log(f"refuser: {exc!r}; closing the refused connections it held")
                    for sock in list(self._open):
                        self._close(watch, sock)
            self._take(watch, wait=False)
            for sock in list(self._open):
                self._close(watch, sock)

    def _serve(self, watch: selectors.BaseSelector) -> None:
        """Read out what the refused clients sent, and close those that have closed or overstayed."""
        timeout = min(0.1, max(0.0, min(self._open.values()) - time.monotonic()))
        for key, _ in watch.select(timeout):
            if not self._read(key.fileobj):  # type: ignore[arg-type]  # only sockets are registered
                self._close(watch, key.fileobj)  # type: ignore[arg-type]
        now = time.monotonic()
        for sock in [s for s, give_up in self._open.items() if give_up <= now]:
            self._close(watch, sock)

    def _take(self, watch: selectors.BaseSelector, *, wait: bool) -> None:
        """Start watching the sockets handed over since the last look (waiting a moment for one when idle)."""
        try:
            sock = self._new.get(timeout=0.2) if wait else self._new.get_nowait()
            while True:
                self._open[sock] = time.monotonic() + self.linger
                sock.setblocking(False)
                watch.register(sock, selectors.EVENT_READ)
                sock = self._new.get_nowait()
        except queue.Empty:
            pass

    @staticmethod
    def _read(sock: socket) -> bool:
        """Read and discard what is waiting (1 MB at most per look); False once the client has closed or failed."""
        try:
            return all(sock.recv(65536) for _ in range(16))
        except BlockingIOError:
            return True
        except OSError:
            return False

    def _close(self, watch: selectors.BaseSelector, sock: socket) -> None:
        if self._open.pop(sock, None) is None:
            return
        with suppress(KeyError, ValueError, OSError):
            watch.unregister(sock)
        self._read(sock)  # whatever arrived since the last look, so closing doesn't reset the connection
        sock.close()
        with self._lock:
            self._count -= 1


class Listener(HTTPServer):
    """One listening socket. Connections go to the engine's shared worker pool, not a thread each."""

    allow_reuse_address = sys.platform != "win32"  # on Windows it would let a second engine bind the same port
    request_queue_size = LISTEN_BACKLOG  # on every listen address, late-bound ones included

    def __init__(self, address: tuple[str, int], engine: Engine):
        self.address_family = AF_INET6 if ":" in address[0] else AF_INET
        self.engine = engine
        super().__init__(address, Handler)

    def process_request(self, request: Any, client_address: Any) -> None:
        engine, host = self.engine, str(client_address[0])
        if not engine.take_peer(host):
            engine.refuser.refuse(request)
            return
        if not engine.slots.acquire(blocking=False):
            engine.drop_peer(host)
            engine.refuser.refuse(request)
            return
        try:
            engine.pool.submit(self._work, request, client_address)
        except RuntimeError:  # the pool is shutting down
            engine.slots.release()
            engine.drop_peer(host)
            self.shutdown_request(request)

    def _work(self, request: socket, client_address: Any) -> None:
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)
            self.engine.slots.release()
            self.engine.drop_peer(str(client_address[0]))

    def handle_error(self, request: Any, client_address: Any) -> None:
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            # the client went away mid-request (a killed agent, a closed keep-alive connection): one line, not a
            # traceback for every one of them (Task 2h live check, F1)
            self.engine.log(f"connection from {client_address} closed by the client ({type(error).__name__})")
            return
        self.engine.log(f"connection error from {client_address}: {traceback.format_exc(limit=3)}")


def _log_path(path: str, parts: list[str]) -> str:
    """The request path as the log shows it: a lease token in it becomes its digest (`lease_ref`), as in events and
    listings, so the log never holds a token that could renew or release someone's lease (audit 2d L6)."""
    if len(parts) >= 2 and parts[0] == "leases":
        return "/" + "/".join(["leases", lease_ref(parts[1]), *parts[2:]])
    return path


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"praetoriumd/{__version__}"
    timeout = IDLE_TIMEOUT_S
    server: Listener
    _observer = False  # this request is the hub watching through its browser sign-in (_authorize)

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_HEAD(self) -> None:
        """The UI's files answer HEAD as GET, without the body; elsewhere HEAD isn't a method of any path (`405`)."""
        self._dispatch("HEAD")

    def _no_such_method(self) -> None:
        """PUT, PATCH, OPTIONS and the rest: no path takes them. `405`, not http.server's `501` (audit L5)."""
        self._skip_body(UNAUTH_DRAIN)
        self._send(405, {"error": "method_not_allowed", "message": f"{self.command} isn't a method the engine takes."})
        path = urlsplit(self.path).path
        parts = [unquote(s) for s in path.strip("/").split("/") if s]
        self.server.engine.log(f"{self.command} {_log_path(path, parts)} 405 -")

    do_PUT = do_PATCH = do_OPTIONS = do_TRACE = do_CONNECT = _no_such_method

    def log_message(self, format: str, *args: Any) -> None:
        pass  # requests are logged by _dispatch, without query strings or headers

    def setup(self) -> None:
        super().setup()
        self.rfile.close()  # the plain reader `setup` made; reads go through the deadline instead
        self._reader = _Deadline(self.connection, self.timeout, self.server.engine.stopping)
        self.rfile = io.BufferedReader(self._reader)

    def handle_one_request(self) -> None:
        self._reader.until = time.monotonic() + self.timeout  # for the request line and headers, idle time included
        self._reader.idle = True  # until the request's first byte: a stopping engine ends the wait
        super().handle_one_request()  # a deadline passed while reading them closes the connection

    def _length(self) -> int | None:
        """The body's declared size: 0 without one, None if it can't be known (chunked, or a bad Content-Length)."""
        if self.headers.get("Transfer-Encoding"):
            return None
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        return size if size >= 0 else None

    def _skip_body(self, limit: int) -> None:
        """Read out and discard the body, so the client receives the error answer rather than a reset while it is
        still sending. A body over `limit` (or of unknown size) isn't read at all: the connection is closed."""
        size = self._length()
        if size == 0:
            return
        self.close_connection = True
        if size is None or size > limit:
            return
        self._reader.until = time.monotonic() + max(BODY_FLOOR_S, size / BODY_RATE)
        left = size
        with suppress(OSError):  # a timeout included: the connection is closed either way
            while left > 0 and (chunk := self.rfile.read(min(65536, left))):
                left -= len(chunk)

    def _raw_body(self) -> bytes:
        """The request body, read within its deadline. Chunked, oversized, short or late bodies are HTTP errors."""
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            raise HttpError(411, "length_required", "Send the body with a Content-Length, not chunked.")
        size = self._length()
        if size is None:
            self.close_connection = True
            raise HttpError(400, "usage", "Bad Content-Length.")
        if not size:
            return b""
        if size > MAX_BODY:
            self._skip_body(DRAIN_LIMIT)
            raise HttpError(413, "too_large", f"The body is over {MAX_BODY} bytes.")
        self._reader.until = time.monotonic() + max(BODY_FLOOR_S, size / BODY_RATE)
        try:
            raw = self.rfile.read(size)
        except TimeoutError:
            self.close_connection = True
            raise HttpError(408, "request_timeout", "The request body took too long to arrive.") from None
        if len(raw) < size:
            self.close_connection = True
            raise HttpError(400, "usage", "The body ended before its Content-Length.")
        return raw

    def _body(self) -> dict[str, Any]:
        raw = self._raw_body()
        if not raw.strip():
            return {}
        try:
            body = json.loads(raw)
        except (ValueError, RecursionError):  # not UTF-8, not JSON, or nested too deep to parse
            raise HttpError(400, "usage", "The body must be JSON.") from None
        if not isinstance(body, dict):
            raise HttpError(400, "usage", "The body must be a JSON object.")
        return body

    def _identity(self) -> dict[str, str]:
        """Who the request runs as: what its `X-Praetorium-*` headers say, or, under the browser sign-in, the hub,
        whatever they say. The sign-in's reads aren't logged, so it mustn't let an agent read as itself unseen
        (audit 3c L1)."""
        if self._observer:
            return make(HUB)
        values = {}
        for key in ("agent", "role", "session"):
            value = self.headers.get(f"X-Praetorium-{key.capitalize()}", "")
            with suppress(UnicodeError):  # sent as UTF-8 (the CLI does; so does curl), read as Latin-1 by http.server
                value = value.encode("latin-1").decode("utf-8")
            if len(value) > MAX_ID_LEN or not value.isprintable():
                raise HttpError(
                    400, "usage", f"X-Praetorium-{key.capitalize()} must be printable, at most {MAX_ID_LEN} characters."
                )
            values[key] = value
        return checked(make(values["agent"], values["role"], values["session"]))

    @property
    def _cookie_name(self) -> str:
        """This engine's sign-in cookie: named for the port the request came in on (every listener shares it)."""
        return cookie_name(self.server.server_address[1])

    def _cookie(self) -> str:
        """The sign-in cookie's secret, or "" without one. Split by hand rather than with `http.cookies`, which stops
        at the first pair it can't parse: on `localhost` the browser also sends other local servers' cookies, and
        one odd value from them mustn't hide ours."""
        mine = self._cookie_name
        for pair in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = pair.strip().partition("=")
            if name == mine and value:
                return value.strip()
        return ""

    def _check_origin(self) -> None:
        """Refuse a browser page on another origin (`Origin` that isn't this request's `Host`). Without an `Origin`
        (a same-origin GET, or a client that isn't a browser) there is nothing to check."""
        if (origin := self.headers.get("Origin")) is not None and not same_origin(origin, self.headers.get("Host", "")):
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(403, "forbidden", "The engine answers its own pages only (Origin isn't this host).")

    def _check_fetch_site(self) -> None:
        """Refuse a cookie request a browser says another site or port made (`Sec-Fetch-Site`). Browsers send no
        `Origin` on a GET from an `<img>` or `<script>`, but they do send this header, to trustworthy origins
        (HTTPS and loopback). Without it there is nothing to check (audit M1)."""
        site = self.headers.get("Sec-Fetch-Site")
        if site is not None and site not in ("same-origin", "none"):
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(403, "forbidden", f"The engine answers its own pages only (Sec-Fetch-Site: {site}).")

    def _authorize(self, method: str, parts: list[str]) -> Callable[[], bool]:
        """Check the request's credential before its body is read. Returns a check that the credential still holds,
        which a long event stream asks once a second (a revoked token or an ended session ends it).

        The bearer token opens everything. Without an `Authorization` header, the sign-in cookie opens GETs (reads,
        the event stream, `/health`, `/sync`) from the engine's own pages, never a write, a lease or `/mcp`."""
        engine = self.server.engine
        self._observer = False  # set below for the browser sign-in: its reads aren't logged (identity.observed)
        header = self.headers.get("Authorization")
        if header is not None:
            scheme, _, token = header.partition(" ")
            token = token.strip()
            if scheme.lower() == "bearer" and engine.tokens.check(token) is not None:
                return lambda: engine.tokens.check(token) is not None
        elif (secret := self._cookie()) and engine.sessions.check(secret) is not None:
            reading = method == "GET" or (method == "HEAD" and parts[:1] == ["files"])
            if reading and parts != ["mcp"]:
                self._check_origin()
                self._check_fetch_site()
                self._observer = True
                return lambda: engine.sessions.check(secret) is not None
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(
                401,
                "unauthorized",
                "The browser sign-in is good for reads and the event stream only: writes, leases and /mcp need "
                "Authorization: Bearer <token>.",
            )
        self._skip_body(UNAUTH_DRAIN)
        raise HttpError(401, "unauthorized", "Send Authorization: Bearer <token> (PRAETORIUM_TOKEN).")

    def _ui(self, method: str, parts: list[str]) -> int:
        """Serve the hub UI: `/` and `/app` redirect to `/app/`; `/app/<path>` is the file at that path in `ui_dir`,
        else the page (`index.html`), whose router shows the screen the path names. A missing file under `assets/`
        is a 404, never the page: a browser would otherwise run HTML as a script. Returns the status."""
        if method not in ("GET", "HEAD"):
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(405, "method_not_allowed", f"{method} isn't allowed on the UI's paths; it takes GET.")
        if parts in ([], ["app"]) and not self.path.startswith("/app/"):
            self.send_response(302)
            self.send_header("Location", "/app/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return 302
        root = self.server.engine.ui_dir.resolve()
        rest = parts[1:]
        # each segment as one plain name: `..`, a separator smuggled in encoded, a drive or a hidden file is refused
        plain = all(p not in (".", "..") and not p.startswith(".") and not set(p) & UNSAFE_IN_NAME for p in rest)
        if not plain:
            raise HttpError(404, "not_found", "No such file in the UI.")
        path = root.joinpath(*rest).resolve() if rest else root / "index.html"
        if not (path.is_relative_to(root) and path.is_file()):
            if rest and rest[0] == UI_ASSETS:
                raise HttpError(404, "not_found", "No such file in the UI.")
            path = root / "index.html"  # a screen's path: the page routes it
            if not path.is_file():
                raise HttpError(404, "not_found", f"The UI isn't built: no index.html in {root}.")
        try:
            data = path.read_bytes()
        except OSError:
            raise HttpError(404, "not_found", "No such file in the UI.") from None
        cached = rest[:1] == [UI_ASSETS] and path.parent != root  # content-hashed: the name changes with the file
        is_page = path.suffix == ".html"
        try:
            self.send_response(200)
            self.send_header("Content-Type", CONTENT_TYPES.get(path.suffix.lower(), "application/octet-stream"))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=31536000, immutable" if cached else "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            if is_page:
                self.send_header("Content-Security-Policy", UI_CSP)
                self.send_header("X-Frame-Options", "DENY")
            self.end_headers()
            if method == "GET":
                self.wfile.write(data)
        except OSError:
            self.close_connection = True  # the client went away
        return 200

    def _file(self, method: str, rest: list[str]) -> int:
        """`/files/<vault path>`: an image in the vault (files.py), for avatars and images in notes. The path must be
        servable as written and as it resolves on disk (a link, a junction or a short name can't lead out of the vault
        or into a hidden or skipped folder); anything else is `404`, whatever the reason, so nothing is learnt about
        files that aren't served. `ETag` lets a browser revalidate; SVG can't run scripts (`FILE_CSP`). Returns the
        status."""
        if method not in ("GET", "HEAD"):
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(405, "method_not_allowed", f"{method} isn't allowed on /files; it takes GET.")
        engine = self.server.engine
        skip = engine.api().index.schema.skip_dirs
        missing = HttpError(404, "not_found", "No such image in the vault (/files serves images only).")
        rel = "/".join(rest)
        if not rest or not files.servable(rel, skip):
            raise missing
        root = engine.vault.resolve()
        try:
            path = root.joinpath(*rest).resolve()
            real = path.relative_to(root).as_posix()
        except (OSError, ValueError):  # outside the vault, or a link loop
            raise missing from None
        if not files.servable(real, skip) or not path.is_file():
            raise missing
        with ExitStack() as stack:
            try:
                f = stack.enter_context(open(path, "rb"))
            except OSError:
                raise missing from None
            st = os.fstat(f.fileno())  # the file that was opened: what is sent is what this describes
            if st.st_size > MAX_FILE:
                raise HttpError(413, "too_large", f"That file is over {MAX_FILE // 1_000_000} MB: /files serves images")
            etag = f'"{files.version(st)}"'
            fresh = etag in [t.strip() for t in (self.headers.get("If-None-Match") or "").split(",")]
            try:
                self.send_response(304 if fresh else 200)
                if not fresh:
                    self.send_header("Content-Type", files.content_type(real))
                    self.send_header("Content-Length", str(st.st_size))
                self.send_header("ETag", etag)
                for name, value in FILE_HEADERS.items():
                    self.send_header(name, value)
                self.end_headers()
                if method == "GET" and not fresh:
                    left = st.st_size
                    while left and (chunk := f.read(min(FILE_CHUNK, left))):
                        self.wfile.write(chunk)
                        left -= len(chunk)
                    if left:  # the file shrank mid-answer: the client can't trust this connection's framing
                        self.close_connection = True
            except OSError:
                self.close_connection = True  # the client went away
        return 304 if fresh else 200

    def _sessions_do(self, change: Callable[[], _T]) -> _T:
        """Change the sessions file; a file there that isn't one is the owner's to move, and the answer says so."""
        try:
            return change()
        except ForeignSessionsFile as exc:
            self.server.engine.log(f"browser sign-in refused: {exc}")
            raise HttpError(500, "internal", str(exc)) from None

    def _session(self, method: str) -> tuple[int, dict, dict[str, str]]:
        """`/session`: sign a browser in (POST, with the token), say whether it is (GET), or sign it out (DELETE).
        Returns the status, the payload and the headers to add (`Set-Cookie`)."""
        engine = self.server.engine
        if method not in ("GET", "POST", "DELETE"):
            raise HttpError(405, "method_not_allowed", f"{method} isn't allowed on /session.")
        if method == "GET":
            session = engine.sessions.check(self._cookie())
            expires = None if session is None else datetime.fromtimestamp(session.expires, UTC)
            return 200, {"signed_in": session is not None, "expires": _iso(expires)}, {}
        self._check_origin()  # before the body: a page elsewhere can neither sign in nor sign out here
        if method == "DELETE":
            self._skip_body(UNAUTH_DRAIN)
            if secret := self._cookie():
                self._sessions_do(lambda: engine.sessions.end(secret))
            cleared = f"{self._cookie_name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"
            return 200, {"signed_in": False, "expires": None}, {"Set-Cookie": cleared}
        size = self._length()
        if size is None:  # a chunked body, say (audit L6)
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(400, "usage", "Send the sign-in with a Content-Length: a JSON object holding `token`.")
        if size > SIGNIN_MAX:
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(
                413, "too_large", f"A sign-in body is at most {SIGNIN_MAX} bytes: a JSON object holding `token`."
            )
        token = self._body().get("token")
        entry = engine.tokens.check(token) if isinstance(token, str) else None
        if entry is None:
            raise HttpError(401, "unauthorized", "That isn't a valid token. Send the token as `token` in a JSON body.")
        secret, session = self._sessions_do(lambda: engine.sessions.start(entry))
        cookie = f"{self._cookie_name}={secret}; Path=/; Max-Age={SESSION_S}; HttpOnly; SameSite=Strict"
        expires = datetime.fromtimestamp(session.expires, UTC)
        return 201, {"signed_in": True, "expires": _iso(expires)}, {"Set-Cookie": cookie}

    def _dispatch(self, method: str) -> None:
        engine = self.server.engine
        url = urlsplit(self.path)
        parts = [unquote(s) for s in url.path.strip("/").split("/") if s]
        shown = _log_path(url.path, parts)
        who = {"agent": "-"}
        status = 500
        tagged = False
        try:
            if not parts or parts[0] == "app":  # the hub UI: static files, served before any credential
                status = self._ui(method, parts)
                engine.log(f"{method} {shown} {status} -")
                return
            if parts == ["session"]:  # signing in is how a browser gets a credential: it can't need one
                status, payload, extra = self._session(method)
                self._send(status, payload, extra)
                engine.log(f"{method} {shown} {status} -")
                return
            # before the body: without a credential nothing is parsed, and little is read (audit 2d L1)
            allowed = self._authorize(method, parts)
            if parts == ["mcp"]:
                status, who, detail = self._mcp(method)
                engine.log(f"{method} {shown} {status} {who['agent']}{detail}")
                return
            if parts[0] == "files":  # a vault image (Task 3b): bytes, not JSON
                status = self._file(method, parts[1:])
                engine.log(f"{method} {shown} {status} -")
                return
            body = self._body() if method in ("POST", "DELETE") else {}
            who = self._identity()
            if parts in (["sync"], ["health"]):  # the engine's own state, not an operation on the vault
                if method != "GET":
                    raise HttpError(405, "method_not_allowed", f"{method} isn't allowed on /{parts[0]}.")
                status, payload = 200, engine.sync_status() if parts == ["sync"] else engine.health()
                self._send(status, payload)
                engine.log(f"{method} {shown} {status} {who['agent']}")
                return
            handler, status = match(method, parts)
            tagged = handler is r_graph  # the live graph asks again after every write: let it revalidate
            query = {k: v[-1] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
            request = Request(method, parts, query, body)
            if handler is r_events and "text/event-stream" in (self.headers.get("Accept") or ""):
                with acting_as(who):
                    sent = self._stream(request, allowed)
                engine.log(f"{method} {shown} 200 {who['agent']} (stream, {sent} events)")
                return
            with acting_as(who), observed(self._observer), cancellable(self._client_gone):
                payload = handler(engine.api(), request)
        except Exception as exc:  # every failure becomes a JSON error with its status
            err = error_for(exc)
            if err.status == 500:
                engine.log(f"error in {method} {shown}: {traceback.format_exc()}")
            status, payload = err.status, {"error": err.code, "message": str(err), **err.extra}
            tagged = False
        status = self._send(status, payload, etag=tagged)
        engine.log(f"{method} {shown} {status} {who['agent']}")

    def _mcp(self, method: str) -> tuple[int, dict[str, str], str]:
        """Serve one MCP message (docs/mcp.md): its answer as JSON, or 202 for a notification. Returns the status,
        who sent it and what to add to the log line (the method and tool, never their arguments)."""
        if method != "POST":
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(405, "method_not_allowed", "/mcp takes POST: this server keeps no sessions or streams.")
        if (origin := self.headers.get("Origin")) is not None and not origin_allowed(origin):
            self._skip_body(UNAUTH_DRAIN)
            raise HttpError(403, "forbidden", "/mcp answers pages on this machine or the tailnet only (Origin).")
        raw = self._raw_body()
        who = self._identity()
        message: Any = None
        reply: dict | None
        try:
            message = json.loads(raw)
        except (ValueError, RecursionError):  # not UTF-8, not JSON, or nested too deep to parse
            modern, reply = False, mcp.error(None, mcp.PARSE_ERROR, "Not valid JSON.")
        else:
            modern, reply = mcp.http_checks(message, self.headers.get)
            if reply is None:
                with acting_as(who), cancellable(self._client_gone):
                    reply = self.server.engine.mcp.handle(message)
        detail = f" ({described})" if (described := mcp.describe(message)) else ""
        if reply is None:
            self._send_empty(202)
            return 202, who, detail
        status = mcp.http_status(reply, modern)
        self._send(status, reply)
        return status, who, detail

    def _send_empty(self, status: int) -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()
        except OSError:
            self.close_connection = True

    def _send(self, status: int, payload: dict, headers: dict[str, str] | None = None, *, etag: bool = False) -> int:
        """Send a JSON answer; returns the status sent. With `etag`, a 200 carries an `ETag` (a hash of the body),
        and a request whose `If-None-Match` names it gets `304` with no body: the client keeps what it has. Still
        `no-store`: the browser keeps nothing on disk, the client revalidates by itself (docs/http-api.md)."""
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        tag = None
        if etag and status == 200:
            tag = '"' + hashlib.sha256(data).hexdigest()[:32] + '"'
            if tag in [t.strip() for t in (self.headers.get("If-None-Match") or "").split(",")]:
                status, data = 304, b""
        try:
            self.send_response(status)
            if status != 304:
                self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if tag is not None:
                self.send_header("ETag", tag)
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            if status == 503:
                self.send_header("Retry-After", "1")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":  # an answer to HEAD has the headers only
                self.wfile.write(data)
        except OSError:
            self.close_connection = True  # the client went away; nothing more to tell it
        return status

    def _client_gone(self) -> bool:
        """Whether the client has closed its connection (or the engine is stopping): a wait checks this each poll."""
        if self.server.engine.stopping.is_set():
            return True
        try:
            if sys.platform != "win32":  # POSIX: select() fails for descriptors past FD_SETSIZE (1024)
                watch = select.poll()
                watch.register(self.connection, select.POLLIN)
                readable = bool(watch.poll(0))
            else:  # Windows: no poll(), and select() takes any socket up to its 512 at once
                readable = bool(select.select([self.connection], [], [], 0)[0])
            return readable and self.connection.recv(1, MSG_PEEK) == b""
        except (OSError, ValueError):
            return True

    # --- the event stream ------------------------------------------------------------------------------------
    def _stream(self, r: Request, allowed: Callable[[], bool]) -> int:
        """Serve `GET /events` as server-sent events until the client leaves or the engine stops. Returns how many
        events were sent. With `Last-Event-ID` (or `since`), stored events are replayed first, then live ones,
        with no gap and no repeat: the subscription marks where the replay must stop."""
        engine = self.server.engine
        resume = self.headers.get("Last-Event-ID") or r.q("last_id")
        try:
            after = int(resume) if resume else None
        except ValueError:
            raise UsageError("Last-Event-ID must be an event id (a whole number).") from None
        agent, kinds = r.q("agent"), kinds_of(r.q("kind"))
        for name in ("until", "before"):
            if r.q(name) is not None:
                raise UsageError(f"'{name}' is for the listing; a stream goes on from now, Last-Event-ID or since.")
        # checked before the response starts: once the 200 is sent, an error can only end the stream (audit M1)
        since = utc_time(s, "since") if (s := r.q("since")) else None
        note = engine.api().index.resolve(split_ref(n)[0]) if (n := r.q("note")) else None
        try:
            sub = engine.events.subscribe(agent, note, kinds)
        except StreamsFull as exc:
            raise HttpError(503, "busy", str(exc)) from None
        sent = 0
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self._emit(b"retry: 2000\n\n")
            if after is not None or since:
                sent, cursor = self._replay(sub, None if after is not None else since, after or 0)
            else:  # a fresh stream starts now, however far the broadcaster has got
                with History(engine.vault) as history:
                    cursor = history.last_seq()
            sent += self._live(sub, cursor, allowed)
        except OSError:
            pass  # the client went away
        finally:
            engine.events.unsubscribe(sub)
        return sent

    def _replay(self, sub: Subscription, since: str | None, cursor: int) -> tuple[int, int]:
        """Send stored events after `cursor` up to where the subscription took over. Returns how many were sent and
        the last seq the client now has."""
        sent = 0
        with History(self.server.engine.vault) as history:
            while True:
                page = history.events(sub.agent, sub.note, sub.kinds, since, after=cursor, limit=PAGE)
                page = [e for e in page if e["seq"] <= sub.start]  # later ones come through the subscription
                for event in page:
                    self._event(event)
                sent += len(page)
                if page:
                    cursor = page[-1]["seq"]
                if len(page) < PAGE:
                    return sent, cursor

    def _live(self, sub: Subscription, cursor: int, allowed: Callable[[], bool]) -> int:
        """Send queued events after `cursor` (the broadcaster may be behind the database: anything the client already
        has, from the replay or from before it connected, is skipped). The stream ends within about a second of its
        credential going (a revoked token, a signed-out or expired session)."""
        engine, sent, beat, checked = self.server.engine, 0, time.monotonic(), time.monotonic()
        while not (sub.overflowed or sub.closed or engine.stopping.is_set()):
            if time.monotonic() - checked >= CREDENTIAL_CHECK_S:
                if not allowed():
                    break
                checked = time.monotonic()
            try:
                event = sub.events.get(timeout=1.0)
            except queue.Empty:
                if self._client_gone():
                    break
                if time.monotonic() - beat >= HEARTBEAT_S:
                    self._emit(b": keep-alive\n\n")
                    beat = time.monotonic()
                continue
            if event["seq"] <= cursor:
                continue
            self._event(event)
            sent += 1
            beat = time.monotonic()
        return sent

    def _event(self, event: dict) -> None:
        data = json.dumps(event, ensure_ascii=False)
        self._emit(f"id: {event['seq']}\ndata: {data}\n\n".encode())

    def _emit(self, data: bytes) -> None:
        self.wfile.write(data)
        self.wfile.flush()


class Daemon:
    """The engine and its listeners; `start()` serves in background threads, `stop()` shuts everything down.

    A listen address this machine doesn't have yet (the tailnet's, before Tailscale is up) doesn't stop the engine:
    it serves the others, and a background thread tries that one again every `LATE_BIND_S` until it binds (Task 2h).
    Any other bind error (the port taken, say) fails at start, as before."""

    def __init__(self, vault: Path, tokens: TokenStore, listen: list[tuple[str, int]], **engine_options: Any):
        self.claim = Claim(vault)  # one engine per vault: refused here, before anything is opened
        try:
            self.engine = Engine(vault, tokens, **engine_options)
            self.listeners: list[Listener] = []
            self.waiting: list[tuple[str, int]] = []  # addresses not on this machine yet
            try:
                for addr in listen:
                    if (listener := self._bind(addr)) is None:
                        self.waiting.append(addr)
                    else:
                        self.listeners.append(listener)
            except BaseException:
                for listener in self.listeners:  # the sockets already bound
                    listener.server_close()
                self.engine.close()
                raise
        except BaseException:
            self.claim.release()
            raise
        self.engine.addresses = self.addresses
        self._threads: list[threading.Thread] = []
        self._lock = threading.Lock()  # listeners and waiting: the late binder changes them while requests read them
        self._stopping = threading.Event()
        self._binder: threading.Thread | None = None

    def _bind(self, addr: tuple[str, int]) -> Listener | None:
        """A listener on `addr`, or None if this machine has no such address yet."""
        try:
            return Listener(addr, self.engine)
        except OSError as exc:
            if exc.errno == errno.EADDRNOTAVAIL:
                return None
            raise

    @property
    def urls(self) -> list[str]:
        with self._lock:
            return [_url(listener.server_address) for listener in self.listeners]

    def addresses(self) -> dict[str, list[str]]:
        """`listening` and `waiting` URLs, for `GET /health`."""
        with self._lock:
            return {
                "listening": [_url(listener.server_address) for listener in self.listeners],
                "waiting": [_url(addr) for addr in self.waiting],
            }

    def start(self) -> None:
        self.engine.events.start()
        self.engine.watcher.start()
        if self.engine.sync is not None:
            self.engine.sync.start()
        for listener in self.listeners:
            self._serve(listener)
        self._announce()
        if self.waiting:
            self._binder = threading.Thread(target=self._bind_late, name="praetoriumd-bind", daemon=True)
            self._binder.start()

    def _serve(self, listener: Listener) -> None:
        t = threading.Thread(target=listener.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        t.start()
        self._threads.append(t)

    def _bind_late(self) -> None:
        """Try each waiting address again every `LATE_BIND_S` until it binds or the engine stops. An error other
        than a missing address (the port taken meanwhile, say) is said once and tried again too."""
        said: dict[tuple[str, int], str] = {}
        while self.waiting and not self._stopping.wait(LATE_BIND_S):
            for addr in list(self.waiting):
                try:
                    listener = self._bind(addr)
                except OSError as exc:
                    if said.get(addr) != str(exc):
                        said[addr] = str(exc)
                        notice(f"can't listen on {_url(addr)} yet: {exc}; trying again every {LATE_BIND_S:g} s")
                    continue
                if listener is None:
                    continue
                with self._lock:
                    if self._stopping.is_set():  # stop() began meanwhile: it won't see this listener
                        listener.server_close()
                        return
                    self.listeners.append(listener)
                    self.waiting.remove(addr)
                    self._serve(listener)
                notice(f"now listening on {_url(listener.server_address)}")
                self._announce()

    def _announce(self) -> None:
        """Update engine.json. It only names the engine in messages, so a write that fails (a backup tool holding
        the file, a full disk) is said and the engine carries on: never fatal at start, and never the end of the
        late binder (audit 2h L4)."""
        try:
            self.claim.announce(self.urls, git_sync=self.engine.sync is not None, started=self.engine.started)
        except (OSError, WriteRefused) as exc:
            notice(f"can't update {self.claim.state / 'engine.json'}: {exc}; carrying on without it")

    def stop_request(self) -> dict[str, Any] | None:
        """A pending `praetoriumd stop` request (running.py), or None."""
        return self.claim.stop_request()

    def stop(self) -> None:
        try:
            with self._lock:
                self._stopping.set()  # the late binder adds no listener from now on
            if self._binder is not None:
                self._binder.join()
            for listener in self.listeners:
                listener.shutdown()
                listener.server_close()
            for t in self._threads:
                t.join()
            self.engine.close()
        finally:
            self.claim.release()  # last: a waiting `praetoriumd stop` returns once everything is closed

    def __enter__(self) -> Daemon:
        self.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.stop()


# --- the praetoriumd command -----------------------------------------------------------------------------------
# Ctrl+C, a service manager's stop (SIGTERM), and Ctrl+Break on Windows: each stops the engine cleanly (audit 2d M5)
STOP_SIGNALS = [getattr(signal, name) for name in ("SIGINT", "SIGTERM", "SIGBREAK") if hasattr(signal, name)]


def _serve_checks(args: argparse.Namespace) -> tuple[Path, TokenStore, list[tuple[str, int]]]:
    """What `serve` checks before it opens anything (and `autostart install` before it registers a task)."""
    raw = args.vault or os.environ.get("PRAETORIUM_VAULT")
    if not raw:
        raise UsageError("No vault given. Set PRAETORIUM_VAULT or pass --vault PATH.")
    vault = Path(raw).expanduser()
    if not vault.is_dir():
        raise UsageError(f"Vault folder not found: {vault}")
    tokens = TokenStore(args.token_file)
    if not tokens.entries():
        raise UsageError(f"No tokens in {args.token_file}. Make one first: praetoriumd token new --label NAME")
    _check_log_file(vault, getattr(args, "log_file", None))
    for folder, what in (
        (tokens.path.parent, "whoever can write the token file can add a token of their own"),
        (vault / ".praetorium", "whoever can write it can stop the engine and read its history"),
    ):
        if folder.is_dir() and (warning := open_warning(folder, what)):  # audit 2h M1, L5
            notice(warning)
    listen = [parse_listen(spec, args.port) for spec in (args.listen or ["127.0.0.1"])]
    check_links(args.link)
    for name in ("pull_every", "commit_every"):
        if not MIN_EVERY_S <= getattr(args, name) <= MAX_EVERY_S:
            flag = "--" + name.replace("_", "-")
            raise UsageError(f"{flag} takes {MIN_EVERY_S:g} to {MAX_EVERY_S:g} seconds.")
    return vault, tokens, listen


def _check_log_file(vault: Path, log_file: Path | None) -> None:
    """Refuse a `--log-file` in the vault outside `.praetorium/`: git sync would commit and push it with every batch
    (audit 2h L6)."""
    if log_file is None:
        return
    log, state = log_file.expanduser().resolve(), (vault / ".praetorium").resolve()
    if log.is_relative_to(vault.resolve()) and not log.is_relative_to(state):
        raise UsageError(
            f"--log-file {log_file} is inside the vault, where git sync would commit and push it. Put it outside "
            f"the vault (the default is {autostart.default_log()}) or under {state}."
        )


def _serve(args: argparse.Namespace) -> int:
    vault, tokens, listen = _serve_checks(args)
    try:
        daemon = Daemon(
            vault,
            tokens,
            listen,
            quiet=args.quiet,
            git_sync=args.git_sync,
            pull_every=args.pull_every,
            commit_every=args.commit_every,
            links=check_links(args.link),
        )
    except SyncError as exc:
        raise UsageError(f"--git-sync: {exc}") from None
    stop = threading.Event()
    previous = {sig: signal.signal(sig, lambda signum, frame: stop.set()) for sig in STOP_SIGNALS}
    try:
        daemon.start()
        on = ", ".join(daemon.urls) or "no address yet"
        print(f"praetoriumd {__version__}: serving {vault} on {on}", file=sys.stderr, flush=True)
        for url in daemon.addresses()["waiting"]:
            print(
                f"praetoriumd: waiting for {url}: this machine doesn't have that address yet (is Tailscale up?); "
                f"trying again every {LATE_BIND_S:g} s",
                file=sys.stderr,
                flush=True,
            )
        if daemon.engine.sync is not None:
            for line in sync_start_lines(daemon.engine.sync, args.pull_every, args.commit_every):
                print(line, file=sys.stderr, flush=True)
        while not stop.wait(STOP_POLL_S):  # timed: a wait without a timeout ignores Ctrl+C on Windows
            if (request := daemon.stop_request()) is not None:  # `praetoriumd stop` (running.py)
                who = f" by {request['user']}" if request.get("user") else ""
                print(f"praetoriumd: stop requested{who}", file=sys.stderr, flush=True)
                break
        print("praetoriumd: stopping", file=sys.stderr, flush=True)
    finally:
        daemon.stop()  # waits are answered 503 cancelled, streams end, connections close
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    return 0


def _token(args: argparse.Namespace) -> int:
    store = TokenStore(args.token_file)
    if args.action == "new":
        token, entry = store.new(args.label or "")
        print(token)
        print(
            f"Stored token {entry.id} in {store.path}. It is shown only now: give it to clients as PRAETORIUM_TOKEN.",
            file=sys.stderr,
        )
        warning = open_warning(store.path.parent, "whoever can write the token file can add a token of their own")
        if warning:  # a folder that existed before, or one another account was given (audit 2h M1)
            print(warning, file=sys.stderr)
    elif args.action == "list":
        entries = store.entries()
        for e in entries:
            print(f"{e.id}  {e.created}  {e.label}")
        if not entries:
            print(f"No tokens in {store.path}.", file=sys.stderr)
    else:
        if not args.which:
            raise UsageError("Name the token to revoke: its id (from `praetoriumd token list`) or its label.")
        gone = store.revoke(args.which)
        if not gone:
            raise UsageError(f"No token with id or label '{args.which}'.")
        print("Revoked " + ", ".join(e.id for e in gone) + ". The engine stops accepting it at once.")
    return 0


def _stop(args: argparse.Namespace) -> int:
    raw = args.vault or os.environ.get("PRAETORIUM_VAULT")
    if not raw:
        raise UsageError("No vault given. Set PRAETORIUM_VAULT or pass --vault PATH.")
    vault = Path(raw).expanduser()
    if not vault.is_dir():
        raise UsageError(f"Vault folder not found: {vault}")
    if args.wait < 0:
        raise UsageError("--wait takes a number of seconds, 0 or more.")
    outcome, info = request_stop(vault, args.wait)
    if outcome == "none":
        print(f"No engine is serving {vault}.")
        return 0
    if outcome == "running" and args.wait == 0:  # asked not to wait: the request is the result (audit 2h L8)
        print(f"Asked the engine{describe(info)} to stop. It stops once its last commit and push are done.")
        return 0
    if outcome == "running":
        raise UsageError(
            f"The engine{describe(info)} is still running {args.wait:g} s after the stop request. It may still be "
            "making git sync's last commit and push; it stops by itself once that is done. See its log."
        )
    print(f"Stopped the engine{describe(info)}.")
    if info and info.get("git_sync"):
        state = Sync(vault).state()
        print(
            f"git sync: last commit {str(state.get('last_commit') or '-')[:12]}, "
            f"last push {str(state.get('last_push') or '-')[:12]}"
        )
    return 0


def _autostart(args: argparse.Namespace) -> int:
    autostart.windows_only()
    name = args.name
    if args.action == "remove":
        if autostart.remove(name):
            print(f"Removed the task {name}. An engine it started keeps running: stop it with `praetoriumd stop`.")
        else:
            print(f"No task named {name}.")
        return 0
    if args.action == "status":
        task = autostart.registered(name)
        if task is None:
            print(f"No task named {name}.")
            return 0
        state = "enabled" if task["enabled"] else "disabled"
        print(f"task {name}: {state}, runs as {autostart.account_name(task['user'])} ({task['logon']})")
        print(f"triggers: {', '.join(task['triggers'])}; watchdog every {task['watchdog'] or '-'}")
        print(f"runs: {task['command']} {task['arguments']}")
        vault = autostart.vault_of(task["arguments"])
        if vault is not None:
            serving = running(vault)
            info = engine_info(vault) if serving else None
            print(f"engine: serving {vault}{describe(info)}" if serving else f"engine: not running for {vault}")
        return 0
    vault, _, _ = _serve_checks(args)
    if not 1 <= args.watchdog <= 60:
        raise UsageError("--watchdog takes 1 to 60 minutes.")
    if args.git_sync:
        try:
            Sync(vault).check(repair=False)
        except SyncError as exc:
            raise UsageError(f"--git-sync: {exc}") from None
    log = (args.log_file or autostart.default_log()).expanduser()
    arguments = autostart.serve_arguments(
        args.token_file,
        vault,
        args.listen or [],
        args.port,
        log,
        quiet=args.quiet,
        git_sync=args.git_sync,
        pull_every=args.pull_every,
        commit_every=args.commit_every,
        links=args.link or [],
    )
    user = args.user or autostart.default_user()
    xml = autostart.task_xml(
        sys.executable, arguments, vault.resolve(), user, logon=args.logon, watchdog_minutes=args.watchdog, name=name
    )
    print(f"Task {name}: {sys.executable} {subprocess.list2cmdline(arguments)}")
    if autostart.cached_python(sys.executable):  # audit 2h L8
        print(
            f"warning: {sys.executable} is in uv's cache, which `uv cache clean` deletes; the task would then fail "
            "at every start. Install Praetorium with `uv tool install` and run autostart from there."
        )
    if args.logon == "password":
        print(f"schtasks asks for {user}'s Windows password next. Task Scheduler stores it; Praetorium never sees it.")
    autostart.install(xml, user, logon=args.logon, name=name)
    when = "at boot" if args.logon == "password" else f"when {user} signs in"
    print(f"Registered the task {name}: it starts the engine {when}, and again within {args.watchdog} min if it stops.")
    if not args.no_start:
        if autostart.start(name):
            print("Started it now.")
        else:
            print(f"Couldn't start it now; the watchdog will, within {args.watchdog} min.")
    print(f"Log: {log}. Stop the engine cleanly with `praetoriumd stop --vault {vault}`; to keep it stopped, ")
    print(f"disable the task first: schtasks /Change /TN {name} /DISABLE")
    if _elevated():  # an ordinary prompt can't change a task registered from an elevated one (seen on a hub)
        print("Change or remove the task from an elevated prompt, as this one is.")
    return 0


def _elevated() -> bool:
    """Whether this process runs elevated (Windows: an administrator's full token)."""
    import ctypes

    windll = getattr(ctypes, "windll", None)
    return bool(windll and windll.shell32.IsUserAnAdmin())


def sync_start_lines(loop: SyncLoop, pull_every: float, commit_every: float) -> list[str]:
    """What `serve --git-sync` says at start: the target and timers, and a warning for a Git older than 2.38
    (Task 2f gate, G1)."""
    t = loop.target
    lines = [
        f"praetoriumd: git sync with {t.remote} {t.merge}: pull every {pull_every:g} s, "
        f"commit every {commit_every:g} s",
        f"praetoriumd: git line endings: {loop.sync.line_endings()}",
    ]
    if warning := loop.sync.old_git():
        lines.append(f"praetoriumd: warning: {warning}")
    return lines


def _sync(args: argparse.Namespace) -> int:
    raw = args.vault or os.environ.get("PRAETORIUM_VAULT")
    if not raw:
        raise UsageError("No vault given. Set PRAETORIUM_VAULT or pass --vault PATH.")
    sync = Sync(Path(raw).expanduser())
    if args.action == "resume":
        if sync.resume():
            print("Sync resumed: a running engine tries again at its next pull (and halts again if still conflicting).")
        else:
            print("Sync isn't halted.")
        return 0
    try:
        t = sync.check(repair=False)  # a status changes nothing
        print(f"repository: branch {t.branch}, upstream {t.remote} {t.merge}")
        print(f"line endings: {sync.line_endings()}")
        if warning := sync.old_git():  # also here: an engine run as a service has no one reading its start lines
            print(f"warning: {warning}")
        if not sync.state_excluded:
            print("note: .praetorium/ isn't excluded yet; the engine adds it to .git/info/exclude when sync starts")
    except SyncError as exc:
        print(f"repository: not fit for sync: {exc}")
    state = sync.state()
    halt = sync.halted()
    if halt:
        print(
            f"halted since {halt.get('since')}: conflict in {', '.join(halt.get('files', []))}; merge the remote "
            f"commit {str(halt.get('remote'))[:12]} by hand (docs/sync.md, Conflicts), or `praetoriumd sync resume`"
        )
    else:
        print("not halted")
    print(
        f"last commit {str(state.get('last_commit') or '-')[:12]}, last push {str(state.get('last_push') or '-')[:12]}"
    )
    return 0


def _serve_options(p: argparse.ArgumentParser) -> None:
    """`serve`'s options, which `autostart install` takes too and passes on."""
    p.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    p.add_argument(
        "--listen",
        action="append",
        metavar="HOST[:PORT]",
        help="loopback or Tailscale address (repeatable; default 127.0.0.1)",
    )
    p.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"port for --listen addresses without one (default {DEFAULT_PORT})",
    )
    p.add_argument("--quiet", action="store_true", help="don't log requests")
    p.add_argument(
        "--log-file",
        type=Path,
        metavar="PATH",
        help="write the log (standard error) to PATH, rotated at 10 MB to PATH.1",
    )
    p.add_argument("--git-sync", action="store_true", help="commit, push and pull the vault's git repository")
    p.add_argument(
        "--pull-every", type=float, default=PULL_EVERY_S, metavar="SECONDS", help="with --git-sync (default 60)"
    )
    p.add_argument(
        "--commit-every", type=float, default=COMMIT_EVERY_S, metavar="SECONDS", help="with --git-sync (default 300)"
    )
    p.add_argument(
        "--link",
        action="append",
        metavar="NAME=TEMPLATE",
        help="a link-out URL template for the hub's activity log, e.g. run=https://hub:8080/runs/{session} "
        "(repeatable; see docs/http-api.md)",
    )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="praetoriumd", description="Praetorium's engine: the vault's HTTP API.")
    p.add_argument("--version", action="version", version=f"praetoriumd {__version__}")
    p.add_argument(
        "--token-file",
        type=Path,
        default=None,
        help="the token file (default: $PRAETORIUM_TOKEN_FILE or the user's config folder)",
    )
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("serve", help="serve a vault")
    _serve_options(s)
    s.set_defaults(func=_serve)
    a = sub.add_parser("autostart", help="Windows: run the engine at boot with Task Scheduler")
    a.add_argument("action", choices=("install", "remove", "status"))
    a.add_argument("--name", default=autostart.TASK_NAME, help=f"the task's name (default {autostart.TASK_NAME})")
    a.add_argument("--user", help="for install: the account to run as (default: you)")
    a.add_argument(
        "--logon",
        choices=tuple(autostart.LOGONS),
        default="password",
        help="for install: password (at boot, signed in or not; the default) or interactive (while signed in)",
    )
    a.add_argument(
        "--watchdog",
        type=int,
        default=autostart.WATCHDOG_MIN,
        metavar="MINUTES",
        help=f"for install: start a stopped engine again this often (default {autostart.WATCHDOG_MIN})",
    )
    a.add_argument("--no-start", action="store_true", help="for install: don't start it now")
    _serve_options(a)
    a.set_defaults(func=_autostart)
    q = sub.add_parser("stop", help="stop the engine serving a vault, cleanly, and wait for it")
    q.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    q.add_argument(
        "--wait",
        type=float,
        default=STOP_WAIT_S,
        metavar="SECONDS",
        help=f"how long to wait for it to stop (default {STOP_WAIT_S:g}; 0: ask, and don't wait)",
    )
    q.set_defaults(func=_stop)
    y = sub.add_parser("sync", help="git sync's state, or lift its halt after a conflict")
    y.add_argument("action", choices=("status", "resume"))
    y.add_argument("--vault", help="vault folder (default: $PRAETORIUM_VAULT)")
    y.set_defaults(func=_sync)
    t = sub.add_parser("token", help="manage access tokens")
    t.add_argument("action", choices=("new", "list", "revoke"))
    t.add_argument("which", nargs="?", help="for revoke: the token's id or label")
    t.add_argument("--label", help="for new: who or what the token is for")
    t.set_defaults(func=_token)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    args.token_file = args.token_file or default_path()
    # serve --log-file: everything serve says goes to the file, errors too
    if args.command == "serve" and args.log_file is not None:
        try:
            vault = args.vault or os.environ.get("PRAETORIUM_VAULT")
            if vault:  # before the log is opened, so a refused one isn't made first
                _check_log_file(Path(vault).expanduser(), args.log_file)
            log = RotatingLog(args.log_file.expanduser())
        except UsageError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        except OSError as exc:
            print(f"error: can't write the log file {args.log_file}: {exc}", file=sys.stderr)
            return 1
        saved, sys.stderr = sys.stderr, log
        try:
            return _run(args)
        except BaseException:  # a crash: its traceback belongs in the log too, since nobody reads the console
            traceback.print_exc(file=log)
            raise
        finally:
            sys.stderr = saved
            log.close()
    return _run(args)


def _run(args: argparse.Namespace) -> int:
    try:
        code: int = args.func(args)
        return code
    except UsageError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":  # `python -m praetorium.server`: how `autostart` runs the engine
    sys.exit(main())
