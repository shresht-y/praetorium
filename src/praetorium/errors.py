"""Errors every write path raises; the CLI maps them to exit codes (docs/cli.md)."""


class WriteRefused(Exception):
    """The write would break the schema, the note changed since the caller read it, or the request is invalid."""


class LockTimeout(Exception):
    """A lock stayed held past the caller's timeout."""
