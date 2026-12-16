# Security

## Reporting a vulnerability
Please don't open a public issue. Report it privately with **Report a vulnerability** on this repository's Security
tab. Praetorium is pre-release and has no supported versions yet: fixes land on `develop` and reach `main` with the
next release.

## Security review rules

Praetorium runs on its owner's machines and is reached over a private network (a tailnet). The threat that matters
most is **not** an outside attacker: it is a coding agent that has been misled (by a web page, an issue, a note or a
repo it works on) and now tries to exceed what it was given. Review every change as if one of the agents were
hostile, and as if any note in the vault were written by one.

### Severity
- **P0:** an agent or any token holder can escape a boundary below, read or write what it shouldn't, or leak a
  secret.
- **P1:** a boundary holds only by luck or by a prompt, or a hardening below is weakened.
- Name the boundary broken, the exact input or request that breaks it, and the test that would prove the fix.

### Who is trusted
The bearer token is the trust boundary. The identity headers (`X-Praetorium-Agent`, `-Role`, `-Session`) are
**self-asserted**: any token holder can name any agent. Tokens bound to agents are planned (issue #7). Don't report
the self-asserted headers as new, but do report code that *trusts* them for access.

### Check
- **Auth:** every HTTP route and `/mcp` checks the token before reading a request body. Only the UI's own files and
  the sign-in route (`/session`) answer without it. The browser cookie (named per port) is good for reads and the
  event stream only, and a cookie request whose `Sec-Fetch-Site` isn't `same-origin` or `none` is refused.
- **Where it listens:** only this machine and the tailnet's address ranges (`ALLOWED_NETS` in `server.py`).
- **Tokens:** never logged, never put in events (events carry a 12-character digest), never in URLs. Token, log and
  state folders are owner-only (Windows ACLs, POSIX modes) and created atomically.
- **Paths:** nothing escapes the vault: `..` and `.` segments (including `%2e` forms), absolute paths, drive letters,
  UNC paths, symlinks and junctions, letter case on Windows. `/files` serves only allow-listed types and re-checks the
  resolved path inside the vault.
- **SQL:** only fixed table and column names in SQL text; every value is a parameter.
- **Denial of service:** request bodies are capped (1 MB, `413`); each request has a read deadline (no slowloris);
  workers are limited per peer; `wait`, leases (3 per agent and session, 30 minutes each) and event streams are
  capped. A new unbounded loop, queue, read or wait is P1.
- **Vault content is untrusted input.** Agents write the markdown the UI renders: every path from note text to HTML
  is sanitised. The Content Security Policy stays strict: scripts and connections from `'self'` only, no remote
  origins, `frame-ancestors 'none'`; vault files get `default-src 'none'` and `sandbox`. Mermaid stays locked down
  in `ui/src/notes/diagram.ts` (no HTML labels, no theme CSS or fonts from diagram directives, ELK aliased out, no
  inline handlers). Link-outs built from event values must not change path.
- **Git sync:** subprocesses get argument lists, never a shell string. Nothing from a note's name or content reaches
  a git option. A stop never leaves `.git/index.lock` or a half-done merge without halting sync.

### Don't report
- The self-asserted identity headers (above).
- The engine serving plain HTTP on the tailnet, so its cookie can't be `Secure` (a known gap).
- Theoretical issues with no path from an agent, a token holder or vault content to the code in question.
