// Events in words (Task 3g): what the activity log, the agents screen and the palette call each event. A `title`
// ("Read granted"), and a `sentence` for the detail panel ("Iris resumed after 9 seconds."). The words come from the
// event's kind and detail (docs/events.md), so a wait says whether it queued, is still waiting or got in. Every kind
// in docs/events.md has its words here: a test reads the kinds table and fails on one without them. Plain functions,
// no React.
import type { VaultEvent } from "./event.ts";

export interface Wording {
  title: string;
  sentence: string;
}

/** Each kind's name in a filter menu or a legend: what an event of that kind is, whatever its detail. */
export const KIND_NAMES: Readonly<Record<string, string>> = {
  search: "Search",
  read: "Read",
  append: "Bullet added",
  supersede: "Bullet superseded",
  refused: "Write refused",
  neighbors: "Neighbors listed",
  backlinks: "Backlinks listed",
  lease: "Edit lock acquired",
  wait: "Wait",
  release: "Edit lock released",
  expire: "Edit lock expired",
  "set-props": "Properties set",
  create: "Note created",
  draft: "Draft created",
  write: "Revision saved",
  rename: "Note renamed",
  migration: "Note migrated",
  external_change: "Changed outside",
  conflict: "Sync conflict",
  sync: "Git sync",
};

function text(detail: Record<string, unknown>, key: string): string | null {
  const value = detail[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function count(detail: Record<string, unknown>, key: string): number | null {
  const value = detail[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function list(detail: Record<string, unknown>, key: string): unknown[] | null {
  const value = detail[key];
  return Array.isArray(value) ? value : null;
}

const plural = (n: number, one: string, many: string = `${one}s`) =>
  `${String(n)} ${n === 1 ? one : many}`;

/** 9 → "9 seconds", 1 → "1 second", 0.4 → "under a second", 125 → "2 min 5 s". */
export function duration(seconds: number): string {
  if (seconds < 1) return "under a second";
  const whole = Math.round(seconds);
  if (whole < 60) return plural(whole, "second");
  const min = Math.floor(whole / 60);
  const s = whole % 60;
  return s === 0 ? `${String(min)} min` : `${String(min)} min ${String(s)} s`;
}

/** "SQLite.md › Gotchas" from a vault path and a section: where the event happened, in a sentence. */
function place(event: VaultEvent): string {
  const name =
    event.note === null
      ? "the vault"
      : (event.note.split("/").at(-1) ?? event.note).replace(/\.md$/u, "");
  return event.section === null ? name : `${name} › ${event.section}`;
}

function quoted(
  value: string | null,
  limit = 80,
  missing = "a bullet",
): string {
  if (value === null) return missing;
  const short = value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
  return `“${short}”`;
}

const TIERS: Readonly<Record<string, string>> = {
  summary: "the summary of",
  section: "a section of",
  full: "all of",
};

function waitWords(event: VaultEvent): Wording {
  const d = event.detail;
  const who = event.agent;
  const reading = d.read === true;
  const waited = count(d, "waited");
  const outcome = text(d, "outcome");
  const what = reading ? "Read" : "Edit";
  const where = place(event);
  if (outcome === "in") {
    return {
      title: `${what} granted`,
      sentence:
        waited === null
          ? `${who} went ahead on ${where} without waiting.`
          : `${who} resumed after ${duration(waited)}.`,
    };
  }
  if (outcome === "timeout") {
    return {
      title: `${what} wait timed out`,
      sentence: `${who} gave up on ${where} after ${duration(waited ?? 0)}: the lock was still held.`,
    };
  }
  if (outcome === "left") {
    return {
      title: `${what} wait abandoned`,
      sentence: `${who} stopped waiting for ${where} after ${duration(waited ?? 0)}.`,
    };
  }
  const position = count(d, "queue_position");
  const queue =
    position === null
      ? ""
      : position === 1
        ? ", next in line"
        : `, number ${String(position)} in line`;
  // a heartbeat comes every 10 s; under a second is the first event, which the engine may log with `waited: 0.0`
  if (waited !== null && waited >= 1) {
    return {
      title: `Still waiting to ${reading ? "read" : "edit"}`,
      sentence: `${who} has waited ${duration(waited)} for ${where}${queue}.`,
    };
  }
  return {
    title: `${what} queued`,
    sentence: `${who} is waiting for ${where}${reading ? " while someone edits it" : queue}.`,
  };
}

function syncWords(event: VaultEvent): Wording {
  const d = event.detail;
  const action = text(d, "action") ?? "sync";
  const outcome = text(d, "outcome");
  const remote = text(d, "remote");
  const commit = text(d, "commit");
  if (outcome === "rejected") {
    return {
      title: "Push rejected",
      sentence: `The remote${remote === null ? "" : ` ${remote}`} refused the push.`,
    };
  }
  if (outcome === "error") {
    const error = text(d, "error");
    return {
      title: `Git ${action} failed`,
      sentence:
        error === null
          ? `The ${action} failed.`
          : `The ${action} failed: ${error}`,
    };
  }
  switch (action) {
    case "commit": {
      const files = count(d, "files");
      return {
        title: "Changes committed",
        sentence: `Committed ${files === null ? "the vault's changes" : plural(files, "file")}${commit === null ? "" : ` as ${commit}`}.`,
      };
    }
    case "push":
      return {
        title: "Changes pushed",
        sentence: `Pushed to ${remote ?? "the remote"}${text(d, "branch") === null ? "" : ` (${text(d, "branch") ?? ""})`}.`,
      };
    case "pull": {
      const notes = count(d, "notes");
      return {
        title: "Changes pulled",
        sentence: `Pulled ${notes === null ? "changes" : plural(notes, "changed note")} from ${remote ?? "the remote"}.`,
      };
    }
    case "resume":
      return {
        title: "Sync resumed",
        sentence: `Git sync resumed (${text(d, "how") ?? "by hand"}).`,
      };
    default:
      return { title: "Git sync", sentence: `Git sync: ${action}.` };
  }
}

/** A sentence ends with a full stop, unless it ends in a quote, a bracket or its own stop already. */
function finish(sentence: string): string {
  return /[.!?”)]$/u.test(sentence) ? sentence : `${sentence}.`;
}

/** The event in words. A kind this UI doesn't know yet (from a newer engine) is shown by its name. */
export function wording(event: VaultEvent): Wording {
  const words = raw(event);
  return { title: words.title, sentence: finish(words.sentence) };
}

function raw(event: VaultEvent): Wording {
  const d = event.detail;
  const who = event.agent;
  const where = place(event);
  switch (event.kind) {
    case "search": {
      const results = list(d, "results")?.length ?? 0;
      const recall = d.recall === true;
      return {
        title: recall ? "Recall searched" : "Searched",
        sentence: recall
          ? `Recall attached ${plural(results, "bullet")} to ${who}'s message.`
          : `${who} searched${text(d, "query") === null ? "" : ` for ${quoted(text(d, "query"))}`}: ${plural(results, "result")}.`,
      };
    }
    case "read": {
      const tier = TIERS[text(d, "tier") ?? ""] ?? "";
      return {
        title: "Read",
        sentence: `${who} read ${tier === "" ? "" : `${tier} `}${where}.`,
      };
    }
    case "append":
      return {
        title: "Bullet added",
        sentence: `${who} added ${quoted(text(d, "text"))} to ${where}.`,
      };
    case "supersede":
      return {
        title: "Bullet superseded",
        sentence: `${who} marked ${quoted(text(d, "match"), 40)} out of date in ${where}${text(d, "text") === null ? "" : `: now ${quoted(text(d, "text"))}`}`,
      };
    case "refused": {
      const op = text(d, "op") ?? "write";
      const reason = text(d, "reason");
      const lease = text(d, "cause") === "lease";
      return {
        title: lease ? "Write blocked" : "Write refused",
        sentence: `${who}'s ${op} on ${where} was ${lease ? "blocked by someone else's edit lock" : "refused"}${reason === null ? "." : `: ${reason}`}`,
      };
    }
    case "neighbors":
    case "backlinks": {
      const results = list(d, "results")?.length ?? 0;
      const what =
        event.kind === "neighbors" ? "linked notes" : "notes linking here";
      return {
        title: Object.hasOwn(KIND_NAMES, event.kind)
          ? (KIND_NAMES[event.kind] ?? event.kind)
          : event.kind,
        sentence: `${who} listed the ${what} of ${where}: ${String(results)}.`,
      };
    }
    case "lease": {
      const renewed = d.renewed === true;
      const capped = d.limit === true ? ", capped by the 30-minute limit" : "";
      return {
        title: renewed ? "Edit lock renewed" : "Edit lock acquired",
        sentence: `${who} ${renewed ? "renewed the" : "took the"} edit lock on ${text(d, "scope") ?? where}${capped}.`,
      };
    }
    case "wait":
      return waitWords(event);
    case "release":
      return {
        title: "Edit lock released",
        sentence: `${who} let go of the edit lock on ${text(d, "scope") ?? where}.`,
      };
    case "expire":
      return {
        title:
          d.limit === true ? "Edit lock hit its limit" : "Edit lock expired",
        sentence:
          d.limit === true
            ? `${who}'s edit lock on ${text(d, "scope") ?? where} ended at the 30-minute limit.`
            : `${who}'s edit lock on ${text(d, "scope") ?? where} ran out without a renewal.`,
      };
    case "set-props": {
      const props =
        d.props !== null && typeof d.props === "object"
          ? Object.keys(d.props)
          : [];
      return {
        title: "Properties set",
        sentence: `${who} set ${props.length === 0 ? "the properties" : props.join(", ")} of ${where}.`,
      };
    }
    case "create":
    case "draft":
      return {
        title: event.kind === "draft" ? "Draft created" : "Note created",
        sentence: `${who} created ${where}${text(d, "type") === null ? "" : ` (${text(d, "type") ?? ""})`}.`,
      };
    case "write":
      return { title: "Revision saved", sentence: `${who} rewrote ${where}.` };
    case "rename": {
      const from = text(d, "renamed_from");
      const links = count(d, "links");
      const stopped = d.stopped_partway === true;
      return {
        title: stopped ? "Rename stopped partway" : "Note renamed",
        sentence:
          `${who} moved ${from ?? "a note"} to ${event.note ?? "a new path"}` +
          (links === null || links === 0
            ? ""
            : `, changing ${plural(links, "link")}`) +
          (stopped ? "; some links weren't rewritten." : "."),
      };
    }
    case "migration":
      return {
        title: "Note migrated",
        sentence: `${where} was migrated (${text(d, "migration") ?? "migration"}): ${plural(count(d, "changes") ?? 0, "change")}.`,
      };
    case "external_change": {
      const source = text(d, "source");
      if (d.deleted === true)
        return {
          title: "Deleted outside",
          sentence: `${where} was deleted or moved outside Praetorium.`,
        };
      if (source === "git")
        return {
          title: "Changed by git",
          sentence: `A git pull changed ${where}.`,
        };
      return {
        title: "Changed outside",
        sentence: `${where} was changed outside Praetorium (Obsidian, an editor, a script).`,
      };
    }
    case "conflict": {
      const files = list(d, "files")?.length ?? 0;
      return {
        title: "Sync conflict",
        sentence: `A pull conflicted in ${plural(files, "file")}; git sync is halted until it is merged by hand.`,
      };
    }
    case "sync":
      return syncWords(event);
    default:
      return {
        title: event.kind,
        sentence: `${who}: ${event.kind} on ${where}.`,
      };
  }
}
