// The search screen (Task 3f), as in the concept art: the query box with the engine's full grammar, filter menus
// that write grammar terms into the query, and the results as an agent gets them, each with why it matched, its score
// and its token cost, beside a preview of the picked one. It asks the engine's own `/search`, so the results and their
// order are `prae search`'s, and "What an agent would get" is the answer as the CLI prints it. The hub's searches run
// as `hub`: they aren't logged and skip nothing as already seen, so they show what a fresh agent session gets.
import {
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  FileText,
  Search,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
  api,
  isRecallAnswer,
  EngineError,
  queryErrorSpan,
  type RecallAnswer,
  type SearchAnswer,
  type SearchParams,
  type SearchResult,
  type SearchUnit,
  searchQuery,
  SignedOut,
} from "../api.ts";
import { useIsPhone } from "../hooks.ts";
import { useVaultListing } from "../notes/listing.ts";
import { useSettledChange } from "../notes/settled.ts";
import { foldersOf, notesOf, titleOfPath } from "../notes/tree.ts";
import {
  budgetOf,
  initialSearch,
  rememberSearch,
  type SearchSettings,
} from "../search/state.ts";
import {
  type FilterKey,
  filterValue,
  matchHeadline,
  matchSentence,
  reposOf,
  setFilter,
} from "../search/terms.ts";
import { candidateKey, MessageBox, RecallResults } from "./RecallInspector.tsx";
import { type Located, SearchPreview } from "./SearchPreview.tsx";

/** How long typing must pause before the search runs. */
export const SEARCH_DEBOUNCE_MS = 250;

type Outcome =
  | { state: "idle" }
  | { state: "loading"; shown: SearchAnswer | null } // the last answer stays up meanwhile, so the list doesn't flicker
  | { state: "ready"; answer: SearchAnswer }
  | {
      state: "failed";
      message: string;
      span: { position: number; length: number } | null;
      refused: boolean;
    };

/** The answer to `params` (null: nothing to search), asked once typing pauses and again after the vault changes. */
function useSearch(params: SearchParams | null): Outcome {
  const changed = useSettledChange(); // results follow the agents' writes
  // the request an answer is for: the search, and the vault as of the latest change
  const asked =
    params === null ? null : `${searchQuery(params)}#${String(changed)}`;
  const [settled, setSettled] = useState<{
    asked: string;
    outcome: Outcome;
  } | null>(null);
  useEffect(() => {
    if (params === null || asked === null) return;
    let live = true;
    const timer = window.setTimeout(() => {
      api.search(params).then(
        (answer) => {
          if (live) setSettled({ asked, outcome: { state: "ready", answer } });
        },
        (error: unknown) => {
          if (!live || error instanceof SignedOut) return;
          const message =
            error instanceof Error ? error.message : String(error);
          // refused: the engine called the query wrong (400); a network failure or a 500 isn't the query's fault
          const refused = error instanceof EngineError && error.status === 400;
          setSettled({
            asked,
            outcome: {
              state: "failed",
              message,
              span: queryErrorSpan(error),
              refused,
            },
          });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [params, asked]);
  if (params === null) return { state: "idle" };
  if (settled?.asked === asked) return settled.outcome;
  return {
    state: "loading",
    shown: settled?.outcome.state === "ready" ? settled.outcome.answer : null,
  };
}

type View = "results" | "agent";

export function SearchScreen() {
  const phone = useIsPhone();
  const [search, setSearch] = useState<SearchSettings>(initialSearch);
  const [moreShown, setMoreShown] = useState(() =>
    (["type", "tag", "path"] as const).some(
      (k) => filterValue(search.q, k) !== null,
    ),
  );
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState<View>("results");
  const recall = search.mode === "recall";
  const params = useMemo<SearchParams | null>(() => {
    if (search.mode === "recall")
      return search.message.trim() === ""
        ? null
        : { q: search.message, unit: "bullet", recall: true };
    if (search.q.trim() === "") return null;
    return {
      q: search.q,
      unit: search.unit,
      ...(search.budget === null ? {} : { budget: search.budget }),
      all: search.all,
    };
  }, [search]);
  const outcome = useSearch(params);

  useEffect(() => {
    rememberSearch(search);
  }, [search]);

  const setQuery = (q: string) => {
    setSearch((was) => ({ ...was, q }));
  };
  const setMessage = (message: string) => {
    setSearch((was) => ({ ...was, message }));
  };
  const got =
    outcome.state === "ready"
      ? outcome.answer
      : outcome.state === "loading"
        ? outcome.shown
        : null;
  // the answer shown is this mode's: the other mode's last one, still up while this one comes, isn't
  const answer = got !== null && isRecallAnswer(got) === recall ? got : null;
  const recalled = answer !== null && isRecallAnswer(answer) ? answer : null;
  const results = answer?.results ?? [];
  // what can be picked: the results, and the recall inspector's near misses
  const pickable: Located[] =
    recalled === null ? results : [...results, ...recalled.near_misses];
  // on a desktop the first result is shown until another is picked; on a phone the preview opens when one is picked
  const chosen = pickable.find((r) => resultKey(r) === picked) ?? null;
  const selected = chosen ?? (phone ? null : (pickable[0] ?? null));
  const previewOnly = phone && selected !== null && view === "results";

  return (
    <section
      className="screen search-screen"
      aria-labelledby="screen-search"
      data-phone={phone || undefined}
    >
      <h1 id="screen-search" className="visually-hidden">
        Search
      </h1>
      <div
        className="mode-switch search-mode"
        role="group"
        aria-label="Search or inspect recall"
      >
        <button
          type="button"
          className="mode-option"
          aria-pressed={!recall}
          onClick={() => {
            setSearch((was) => ({ ...was, mode: "search" }));
          }}
        >
          Search
        </button>
        <button
          type="button"
          className="mode-option"
          aria-pressed={recall}
          title="What the per-message recall hook would attach to a message, and why"
          onClick={() => {
            setSearch((was) => ({ ...was, mode: "recall" }));
          }}
        >
          Recall inspector
        </button>
      </div>
      {recall ? (
        <MessageBox
          message={search.message}
          onChange={setMessage}
          failed={outcome.state === "failed" ? outcome.message : null}
        />
      ) : (
        <>
          <QueryBox query={search.q} onChange={setQuery} outcome={outcome} />
          <Filters
            query={search.q}
            onChange={setQuery}
            moreShown={moreShown}
            onMore={setMoreShown}
          />
        </>
      )}
      <div className="search-columns">
        {!previewOnly && (
          <section
            className="search-results"
            aria-label="Results"
            aria-busy={outcome.state === "loading"}
          >
            <div className="search-results-header">
              <p className="search-count" role="status">
                {recall
                  ? recallLine(outcome, recalled)
                  : countLine(outcome, answer)}
              </p>
              {!recall && <Options search={search} onChange={setSearch} />}
            </div>
            <div
              className="mode-switch search-view"
              role="group"
              aria-label="Show"
            >
              <button
                type="button"
                className="mode-option"
                aria-pressed={view === "results"}
                onClick={() => {
                  setView("results");
                }}
              >
                Results
              </button>
              <button
                type="button"
                className="mode-option"
                aria-pressed={view === "agent"}
                onClick={() => {
                  setView("agent");
                }}
              >
                What an agent would get
              </button>
            </div>
            {view === "agent" && answer !== null && (
              <AgentView answer={answer} />
            )}
            {view === "results" && recalled !== null && (
              <RecallResults
                answer={recalled}
                picked={selected === null ? null : resultKey(selected)}
                onPick={setPicked}
              />
            )}
            {view === "results" && !recall && results.length > 0 && (
              <ol className="search-list">
                {results.map((result, i) => (
                  <li key={resultKey(result)}>
                    <ResultRow
                      result={result}
                      rank={i + 1}
                      selected={result === selected}
                      onPick={() => {
                        setPicked(resultKey(result));
                      }}
                    />
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
        {(!phone || previewOnly) && (
          <aside className="search-preview" aria-label="Preview">
            {selected === null ? (
              <p className="screen-note">Pick a result to see it here.</p>
            ) : (
              <SearchPreview
                key={resultKey(selected)}
                result={selected}
                onBack={
                  phone
                    ? () => {
                        setPicked(null);
                      }
                    : null
                }
              />
            )}
          </aside>
        )}
      </div>
    </section>
  );
}

const resultKey = candidateKey;

function recallLine(outcome: Outcome, answer: RecallAnswer | null): string {
  if (outcome.state === "idle")
    return "Type a message to see what recall would attach to it, and why.";
  if (outcome.state === "failed") return "Recall couldn't run on this message.";
  if (answer === null) return "Recalling…";
  const n = answer.results.length;
  if (n === 0) return "Attaches nothing.";
  return `Attaches ${String(n)} ${n === 1 ? "bullet" : "bullets"} · ~${String(answer.tokens ?? 0)} tokens`;
}

function countLine(outcome: Outcome, answer: SearchAnswer | null): string {
  if (outcome.state === "idle")
    return "Search the vault as an agent does: words rank, filters narrow.";
  if (outcome.state === "failed") return "No results: the query needs fixing.";
  if (answer === null) return "Searching…";
  const n = answer.results.length;
  if (n === 0) return "No results.";
  return `${String(n)} ${n === 1 ? "result" : "results"} · ~${String(answer.tokens ?? 0)} tokens`;
}

// --- the unit, the budget and superseded text ------------------------------------------------------------------
const UNIT_LABELS: Record<SearchUnit, string> = {
  bullet: "Bullets",
  section: "Sections",
  note: "Notes",
};

/** What a result is, how many tokens the answer may take, and whether superseded text counts: `--unit`, `--budget`
 * and `--all`, which aren't grammar. */
function Options({
  search,
  onChange,
}: {
  search: SearchSettings;
  onChange: (update: (was: SearchSettings) => SearchSettings) => void;
}) {
  const [typed, setTyped] = useState(
    search.budget === null ? "" : String(search.budget),
  );
  return (
    <div className="search-options" role="group" aria-label="Answer">
      <label className="filter-menu">
        <span className="filter-menu-label">Unit</span>
        <select
          className="filter-menu-select"
          value={search.unit}
          onChange={(event) => {
            const unit = event.target.value as SearchUnit;
            onChange((was) => ({ ...was, unit }));
          }}
        >
          {(Object.keys(UNIT_LABELS) as SearchUnit[]).map((unit) => (
            <option key={unit} value={unit}>
              {UNIT_LABELS[unit]}
            </option>
          ))}
        </select>
        <ChevronDown size={16} aria-hidden className="filter-menu-chevron" />
      </label>
      <label
        className="filter-menu search-budget"
        title="Stop adding results once their tokens would pass this; the first is always given"
      >
        <span className="filter-menu-label">Budget</span>
        <input
          className="search-budget-input"
          type="text"
          inputMode="numeric"
          placeholder="none"
          aria-invalid={typed.trim() !== "" && budgetOf(typed) === null}
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            // a budget that isn't a number is no budget, as an empty field is: the answer never keeps one not shown
            const budget = budgetOf(event.target.value);
            onChange((was) => ({ ...was, budget }));
          }}
        />
        <span className="filter-menu-label search-budget-unit">tokens</span>
      </label>
      <label
        className="search-all"
        title="Inactive notes and superseded bullets too (--all)"
      >
        <input
          type="checkbox"
          checked={search.all}
          onChange={(event) => {
            const all = event.target.checked;
            onChange((was) => ({ ...was, all }));
          }}
        />
        Superseded too
      </label>
    </div>
  );
}

// --- what an agent would get -----------------------------------------------------------------------------------
/** The answer as `prae search` prints it: the text an agent reads, byte for byte. */
function AgentView({ answer }: { answer: SearchAnswer }) {
  const [copied, setCopied] = useState<boolean | null>(null); // null: not tried yet
  return (
    <div className="agent-view">
      <span className="visually-hidden" role="status">
        {copied === true
          ? "Copied the answer."
          : copied === false
            ? "Couldn't copy: the browser refused."
            : ""}
      </span>
      <div className="agent-view-header">
        <p className="agent-view-note">
          As <code>prae search</code> prints it, and an agent reads it.
        </p>
        <button
          type="button"
          className="icon-button"
          aria-label={copied === true ? "Copied" : "Copy the answer"}
          title={copied === true ? "Copied" : "Copy the answer"}
          onClick={() => {
            navigator.clipboard.writeText(answer.printed).then(
              () => {
                setCopied(true);
              },
              () => {
                setCopied(false);
              },
            );
          }}
        >
          {copied === true ? (
            <Check size={18} aria-hidden />
          ) : (
            <Copy size={18} aria-hidden />
          )}
        </button>
      </div>
      <pre
        className="agent-view-text"
        tabIndex={0}
        aria-label="What an agent would get"
      >
        {answer.printed}
      </pre>
    </div>
  );
}

// --- the query box ----------------------------------------------------------------------------------------------
function QueryBox({
  query,
  onChange,
  outcome,
}: {
  query: string;
  onChange: (q: string) => void;
  outcome: Outcome;
}) {
  const ids = useId();
  const [helpShown, setHelpShown] = useState(false);
  const failed = outcome.state === "failed" ? outcome : null;
  return (
    <div className="search-query">
      <div
        className="search-box"
        data-invalid={failed?.span ? true : undefined}
      >
        <Search size={20} aria-hidden className="search-box-icon" />
        <input
          className="search-input"
          type="text"
          role="searchbox"
          aria-label="Search the vault"
          aria-invalid={failed?.refused === true}
          aria-describedby={failed === null ? undefined : `${ids}-error`}
          placeholder='Words, "phrases", repo:name, status:active, /regex/ …'
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query !== "") {
              event.preventDefault();
              onChange("");
            }
          }}
        />
        {query !== "" && (
          <button
            type="button"
            className="icon-button"
            aria-label="Clear the search"
            title="Clear the search"
            onClick={() => {
              onChange("");
            }}
          >
            <X size={18} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label="Search syntax"
          title="Search syntax"
          aria-expanded={helpShown}
          aria-controls={`${ids}-help`}
          onClick={() => {
            setHelpShown((was) => !was);
          }}
        >
          <CircleHelp size={18} aria-hidden />
        </button>
      </div>
      {failed !== null && (
        <div className="search-error" id={`${ids}-error`} role="alert">
          <p className="search-error-message">{failed.message}</p>
          {failed.span !== null && (
            <ErrorSpan query={query} span={failed.span} />
          )}
        </div>
      )}
      {helpShown && <SearchHelp id={`${ids}-help`} />}
    </div>
  );
}

/** The query with the part the engine named marked (an empty part, at the end, marks a space). The engine counts
 * characters as Python does, in code points, so an emoji is one (audit 3f L4): never JavaScript's UTF-16 units. */
export function ErrorSpan({
  query,
  span,
}: {
  query: string;
  span: { position: number; length: number };
}) {
  const chars = Array.from(query);
  const start = Math.min(Math.max(span.position - 1, 0), chars.length);
  const end = Math.min(start + Math.max(span.length, 0), chars.length);
  const bad = chars.slice(start, end).join("");
  return (
    <p className="search-error-query" aria-hidden="true">
      {chars.slice(0, start).join("")}
      <mark className="search-error-mark">{bad === "" ? " " : bad}</mark>
      {chars.slice(end).join("")}
    </p>
  );
}

const SYNTAX: readonly [string, string][] = [
  [
    "word other",
    "words rank: a result needs at least one, and more and rarer words score higher",
  ],
  ['"exact phrase"', "the words together, in order"],
  ["(word other)", "words in parentheses must all match"],
  ["a b OR c d", "either side; every word of the chosen side must match"],
  ["-word", "leaves out anything: a word, a phrase, a filter, a group"],
  [
    "/regex/",
    "the result's text (Python syntax, case-sensitive; (?i) ignores case)",
  ],
  ["repo:name", "Projects/name, anything under it, or a repo property"],
  [
    "status:superseded",
    "notes with that status (without one, only active notes)",
  ],
  [
    "type: tag: path: file:",
    "the note's type, a tag (tag:area matches area/storage), its path, its file name",
  ],
  ["[property:value] [property]", "a property's value, or that it is set"],
  ["agent:name", "notes that agent read or wrote in the last 30 days"],
  [
    "line:(…) block:(…) section:(…)",
    "one line, block or section of the result holds the inner query",
  ],
];

function SearchHelp({ id }: { id: string }) {
  return (
    <div className="search-help" id={id}>
      <p className="search-help-lead">
        The engine's grammar, as agents use it (Obsidian's, plus fleet filters):
      </p>
      <dl className="search-help-list">
        {SYNTAX.map(([syntax, meaning]) => (
          <div key={syntax} className="search-help-row">
            <dt>
              <code>{syntax}</code>
            </dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// --- the filter menus -------------------------------------------------------------------------------------------
interface FilterOptions {
  repo: string[];
  status: string[];
  type: string[];
  tag: string[];
  path: string[];
}

function useFilterOptions(): FilterOptions {
  const listing = useVaultListing();
  return useMemo(() => {
    if (listing.state !== "ready")
      return { repo: [], status: [], type: [], tag: [], path: [] };
    const notes = notesOf(listing.graph);
    const distinct = (values: (string | null)[]) =>
      [
        ...new Set(values.filter((v): v is string => v !== null && v !== "")),
      ].sort((a, b) => a.localeCompare(b));
    return {
      repo: reposOf(notes.map((n) => n.path)),
      status: distinct(notes.map((n) => n.status)),
      type: distinct(notes.map((n) => n.type)),
      tag: distinct(notes.flatMap((n) => n.tags)),
      path: distinct(notes.flatMap((n) => foldersOf(n.path))),
    };
  }, [listing]);
}

function Filters({
  query,
  onChange,
  moreShown,
  onMore,
}: {
  query: string;
  onChange: (q: string) => void;
  moreShown: boolean;
  onMore: (shown: boolean) => void;
}) {
  const options = useFilterOptions();
  const menu = (key: FilterKey, label: string, any: string) => (
    <FilterMenu
      label={label}
      any={any}
      value={filterValue(query, key)}
      options={options[key]}
      onPick={(value) => {
        onChange(setFilter(query, key, value));
      }}
    />
  );
  return (
    <div className="search-filters" role="group" aria-label="Filters">
      {menu("repo", "Repo", "Any")}
      {menu("status", "Status", "Active")}
      <button
        type="button"
        className="search-more"
        aria-expanded={moreShown}
        onClick={() => {
          onMore(!moreShown);
        }}
      >
        More filters <ChevronDown size={16} aria-hidden />
      </button>
      {moreShown && (
        <>
          {menu("type", "Type", "Any")}
          {menu("tag", "Tag", "Any")}
          {menu("path", "Folder", "Any")}
        </>
      )}
    </div>
  );
}

/** A menu that sets one filter term in the query: its value is the term's, and "any" removes the term. */
function FilterMenu({
  label,
  any,
  value,
  options,
  onPick,
}: {
  label: string;
  any: string;
  value: string | null;
  options: string[];
  onPick: (value: string | null) => void;
}) {
  const shown =
    value === null || options.includes(value) ? options : [...options, value]; // a value typed by hand
  return (
    <label className="filter-menu">
      <span className="filter-menu-label">{label}</span>
      <select
        className="filter-menu-select"
        value={value ?? ""}
        onChange={(event) => {
          onPick(event.target.value === "" ? null : event.target.value);
        }}
      >
        <option value="">{any}</option>
        {shown.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <ChevronDown size={16} aria-hidden className="filter-menu-chevron" />
    </label>
  );
}

// --- a result ---------------------------------------------------------------------------------------------------
function ResultRow({
  result,
  rank,
  selected,
  onPick,
}: {
  result: SearchResult;
  rank: number;
  selected: boolean;
  onPick: () => void;
}) {
  const headline = matchHeadline(result.match);
  const folders = foldersOf(result.note);
  return (
    <button
      type="button"
      className="search-result"
      aria-pressed={selected}
      onClick={onPick}
    >
      <FileText size={20} aria-hidden className="search-result-icon" />
      <span className="search-result-title">
        <span className="visually-hidden">{`${String(rank)}. `}</span>
        {titleOfPath(result.note)}
        {result.section !== "" && (
          <span className="search-result-section"> › {result.section}</span>
        )}
      </span>
      {headline !== null && (
        <span className="search-result-why" title={matchSentence(result.match)}>
          <span className="visually-hidden">{`${matchSentence(result.match)}. `}</span>
          <span aria-hidden="true">
            {headline.label}
            {headline.words.map((word) => (
              <code key={word} className="search-result-word">
                {word}
              </code>
            ))}
            {headline.more > 0 && (
              <span className="search-result-more">+{headline.more}</span>
            )}
          </span>
        </span>
      )}
      {result.text !== "" && (
        <span className="search-result-text">{result.text}</span>
      )}
      <span className="search-result-meta">
        {folders.length > 0 && (
          <span className="search-result-path">
            {folders.at(-1)?.split("/").join(" / ")}
          </span>
        )}
        {result.score !== 0 && <span>score {result.score.toFixed(1)}</span>}
        <span>~{result.tokens} tokens</span>
        <span>line {result.line}</span>
      </span>
    </button>
  );
}
