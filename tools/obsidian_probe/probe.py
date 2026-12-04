"""Record how Obsidian itself resolves links and rewrites them on a rename (audit 2a, M9), for the test expectations
in tests/fixtures/obsidian/. Standard library only.

    python tools/obsidian_probe/probe.py build <empty folder>
        Builds a throwaway vault there from tests/fixtures/obsidian/m9-cases.json, with a one-shot local plugin.
    Open that folder in Obsidian ("Open folder as vault"), then Settings > Community plugins: turn off Restricted
    mode for this vault, refresh the installed plugins and switch on `m9-probe`. It records every case, plays each
    rename scenario on an emptied vault, writes m9-result.json and shows "probe: done" (about 20 seconds).
    python tools/obsidian_probe/probe.py collect <that folder> [--version "1.15.1 ..."]
        Copies the answers to tests/fixtures/obsidian/m9-obsidian.json.

The plugin deletes the vault's files as it goes, so it refuses to run in a vault without the marker file it is
built with. Never point `build` at a real vault.
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "obsidian"
MARKER = ".m9-probe-vault"
PLUGIN = "m9-probe"

PROBE = r"""
async () => {
  if (!(await app.vault.adapter.exists("__MARKER__"))) return "not a probe vault: nothing done";
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const { cases: CASES, scenarios: SCENARIOS } = __INPUT__;
  const result = {
    userAgent: navigator.userAgent,
    config: Object.fromEntries(["newLinkFormat", "useMarkdownLinks", "alwaysUpdateLinks"]
      .map(k => [k, app.vault.getConfig(k)])),
    resolution: CASES.map(([t, s]) => [t, s, app.metadataCache.getFirstLinkpathDest(t, s)?.path ?? null]),
    scenarios: [],
  };
  app.vault.setConfig("alwaysUpdateLinks", true);
  const clear = async () => {
    for (const child of [...app.vault.getRoot().children]) await app.vault.delete(child, true);
    await sleep(500);
  };
  const ensureFolder = async path => {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (!app.vault.getAbstractFileByPath(p)) await app.vault.createFolder(p);
    }
  };
  for (const sc of SCENARIOS) {
    await clear();
    for (const [path, text] of Object.entries(sc.files)) {
      await ensureFolder(path);
      await app.vault.create(path, text);
    }
    await sleep(2000);
    const [from, to] = sc.rename;
    await ensureFolder(to);
    await app.fileManager.renameFile(app.vault.getAbstractFileByPath(from), to);
    await sleep(2000);
    const texts = {};
    for (const f of app.vault.getMarkdownFiles()) texts[f.path] = await app.vault.adapter.read(f.path);
    result.scenarios.push({ name: sc.name, rename: sc.rename,
      after: JSON.parse(JSON.stringify(app.metadataCache.resolvedLinks)), texts });
  }
  await clear();
  await app.vault.adapter.write("m9-result.json", JSON.stringify(result, null, 1));
  return "probe: done";
}
"""

MAIN = """const { Plugin, Notice } = require("obsidian");
module.exports = class extends Plugin {
  onload() {
    this.app.workspace.onLayoutReady(async () => {
      if (await this.app.vault.adapter.exists("m9-result.json")) { new Notice("m9-probe: already ran"); return; }
      try { new Notice("m9-probe: " + (await (__PROBE__)()), 10000); }
      catch (e) { console.error(e); new Notice("m9-probe failed: " + e, 10000); }
    });
  }
};
"""


def build(folder: Path) -> None:
    if folder.exists() and any(folder.iterdir()):
        sys.exit(f"{folder} isn't empty; give a new folder.")
    inputs = json.loads((FIXTURES / "m9-cases.json").read_text(encoding="utf-8"))
    for path in inputs["files"]:
        target = folder / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"\x89PNG\r\n\x1a\n" if path.endswith(".png") else f"# {target.stem}\n".encode())
    (folder / MARKER).write_text("A throwaway vault for tools/obsidian_probe; its plugin deletes files.\n")
    probe = PROBE.replace("__MARKER__", MARKER).replace("__INPUT__", json.dumps(inputs))
    plugin = folder / ".obsidian" / "plugins" / PLUGIN
    plugin.mkdir(parents=True)
    (plugin / "main.js").write_text(MAIN.replace("__PROBE__", probe.strip()), encoding="utf-8")
    manifest = {
        "id": PLUGIN,
        "name": PLUGIN,
        "version": "0.0.1",
        "minAppVersion": "1.0.0",
        "isDesktopOnly": True,
        "description": "Praetorium's M9 probe: a throwaway test plugin.",
        "author": "praetorium tests",
    }
    (plugin / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (folder / ".obsidian" / "community-plugins.json").write_text(json.dumps([PLUGIN]), encoding="utf-8")
    print(f"Built {folder}. Open it in Obsidian as a vault and switch on the {PLUGIN} plugin (see this file's header).")


def collect(folder: Path, version: str) -> None:
    result = json.loads((folder / "m9-result.json").read_text(encoding="utf-8"))
    answers = {
        "obsidian": version,
        "recorded": datetime.date.today().isoformat(),
        "config": result["config"],
        "resolution": result["resolution"],
        "scenarios": [{k: s[k] for k in ("name", "rename", "after", "texts")} for s in result["scenarios"]],
    }
    out = FIXTURES / "m9-obsidian.json"
    out.write_text(json.dumps(answers, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {out}")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="command", required=True)
    b = sub.add_parser("build")
    b.add_argument("folder", type=Path)
    c = sub.add_parser("collect")
    c.add_argument("folder", type=Path)
    c.add_argument("--version", default="unknown", help="Obsidian's version, from Settings > General")
    args = p.parse_args()
    build(args.folder) if args.command == "build" else collect(args.folder, args.version)


if __name__ == "__main__":
    main()
