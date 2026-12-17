"""Link-out URL templates (Task 3g): where the hub's activity log links an event out to, such as legion's run record
for its session or a Grafana dashboard around its time. Given to the engine as `serve --link NAME=TEMPLATE`, checked
here at start, and served to the hub in `GET /health` as `links`; the hub fills the placeholders in for each event.

A template is an http or https URL with placeholders in braces, `{{` and `}}` for literal braces (as Python's
`str.format` writes them). The placeholders name an event's fields; the hub URL-encodes each value it puts in:
- `{agent}`, `{role}`, `{session}`, `{note}` (the vault path, or empty), `{seq}` and `{ts}` (its ISO time);
- `{from}` and `{to}`: Unix milliseconds five minutes before and after the event, for a dashboard's time range.

Placeholders may sit anywhere after the host, never in the scheme or host: an event's fields can't change which
site a link goes to.
"""

from __future__ import annotations

import re
import string
from urllib.parse import urlsplit

from praetorium.errors import UsageError

PLACEHOLDERS = ("agent", "role", "session", "note", "seq", "ts", "from", "to")
MAX_LINKS = 8
MAX_LENGTH = 2000  # characters in one template
NAME = re.compile(r"[a-z][a-z0-9-]{0,31}")
SCHEMES = ("http", "https")


def _filled(template: str, value: str) -> str:
    return template.format(**dict.fromkeys(PLACEHOLDERS, value))


def check_template(name: str, template: str) -> str:
    """The template, if it is one the hub may use; else a usage error saying what is wrong with it."""
    where = f"--link {name}"
    if len(template) > MAX_LENGTH:
        raise UsageError(f"{where}: a template is at most {MAX_LENGTH} characters.")
    if any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in template):
        raise UsageError(f"{where}: a template can't hold spaces or control characters; encode them (%20).")
    try:
        fields = [(field, spec, conversion) for _, field, spec, conversion in string.Formatter().parse(template)]
    except ValueError:
        raise UsageError(f"{where}: a lone brace; write {{{{ or }}}} for a literal one.") from None
    for field, spec, conversion in fields:
        if field is None:
            continue
        if field not in PLACEHOLDERS:
            known = ", ".join("{" + p + "}" for p in PLACEHOLDERS)
            raise UsageError(f"{where}: no placeholder {{{field}}}; the placeholders are {known}.")
        if spec or conversion:
            raise UsageError(f"{where}: {{{field}}} takes no format or conversion; write it bare.")
    try:
        first, second = urlsplit(_filled(template, "a")), urlsplit(_filled(template, "b"))
    except ValueError as exc:  # such as an IPv6 host without its closing bracket (audit L2)
        raise UsageError(f"{where}: not a URL ({exc}).") from None
    if first.scheme.lower() not in SCHEMES or not first.netloc:
        raise UsageError(f"{where}: a template must be an http:// or https:// URL with a host.")
    if (first.scheme, first.netloc) != (second.scheme, second.netloc):
        raise UsageError(f"{where}: placeholders can't be in the scheme or host, only after it.")
    return template


def check_links(specs: list[str] | None) -> list[dict[str, str]]:
    """`NAME=TEMPLATE` options, checked, in the order given: `[{name, template}]`. A name is lower-case letters,
    digits and hyphens (starting with a letter, at most 32) and may be given once."""
    links: list[dict[str, str]] = []
    for spec in specs or []:
        name, sep, template = spec.partition("=")
        name = name.strip()
        if not sep or not template:
            raise UsageError(f"--link {spec}: give NAME=TEMPLATE, e.g. run=https://hub:8080/runs/{{session}}.")
        if not NAME.fullmatch(name):
            raise UsageError(
                f"--link {name}: a name is lower-case letters, digits and hyphens, starting with a letter (at most 32)."
            )
        if any(link["name"] == name for link in links):
            raise UsageError(f"--link {name}: given twice.")
        links.append({"name": name, "template": check_template(name, template)})
    if len(links) > MAX_LINKS:
        raise UsageError(f"--link: at most {MAX_LINKS} links.")
    return links
