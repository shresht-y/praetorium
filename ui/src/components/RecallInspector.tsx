// The recall inspector (Task 3f), on the search screen: a message in, and what the per-message recall hook would
// attach to it, from the engine's own `prae search --recall`, with how it decided. It shows the message's search words
// (chat words dropped), the vault's `[recall]` rule, each attached bullet with its words and strength against the
// rule, and the near misses: the candidates recall looked at and left out, each with the check that ruled it out and
// how close it came. Nothing here decides anything: the engine does, as it does for agents.
import { Check, FileText, MessageSquareText, X } from "lucide-react";
import type { ReactNode } from "react";
import type {
  RecallAnswer,
  RecallMiss,
  RecallRule,
  RecallVerdict,
  SearchResult,
} from "../api.ts";
import { foldersOf, titleOfPath } from "../notes/tree.ts";

/** The message box: plain words, as someone would type them to an agent. */
export function MessageBox({
  message,
  onChange,
  failed,
}: {
  message: string;
  onChange: (m: string) => void;
  failed: string | null;
}) {
  return (
    <div className="search-query">
      <div className="search-box recall-box">
        <MessageSquareText size={20} aria-hidden className="search-box-icon" />
        <textarea
          className="search-input recall-input"
          aria-label="Message to recall for"
          aria-invalid={failed !== null}
          placeholder="A message as someone would send it to an agent: recall attaches the bullets worth reading first"
          rows={2}
          spellCheck={false}
          value={message}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && message !== "") {
              event.preventDefault();
              onChange("");
            }
          }}
        />
        {message !== "" && (
          <button
            type="button"
            className="icon-button"
            aria-label="Clear the message"
            title="Clear the message"
            onClick={() => {
              onChange("");
            }}
          >
            <X size={18} aria-hidden />
          </button>
        )}
      </div>
      {failed !== null && (
        <div className="search-error" role="alert">
          <p className="search-error-message">{failed}</p>
        </div>
      )}
    </div>
  );
}

const fixed = (n: number, digits = 2): string => n.toFixed(digits);
/** Whether a value that failed its threshold would show as reaching it once rounded: then say "just under". */
const roundsUp = (n: number, threshold: number, digits: number): boolean =>
  Number(fixed(n, digits)) >= Number(fixed(threshold, digits));
const percent = (share: number): string =>
  `${String(Math.round(share * 100))}%`;

/** The rule in words: what a bullet needs to be attached. */
export function ruleSentence(rule: RecallRule): string {
  const skips =
    rule.skip_types.length === 0
      ? ""
      : ` Never from ${rule.skip_types.join(", ")} notes.`;
  return (
    `Up to ${String(rule.limit)} ${rule.limit === 1 ? "bullet" : "bullets"}, each holding at least ` +
    `${String(rule.min_words)} of these words with strength ${String(rule.min_strength)} or more; ` +
    `a runner-up also needs ${percent(rule.relative)} of the best one's score.${skips}`
  );
}

const VERDICT_LABELS: Record<RecallVerdict, string> = {
  paragraph: "A paragraph",
  few_words: "Too few words",
  weak: "Too weak",
  below_best: "Below the best",
  over_limit: "Over the limit",
  over_budget: "Over the budget",
};

/** Why a candidate was left out, in a sentence, with the numbers recall compared. */
export function verdictSentence(
  miss: RecallMiss,
  rule: RecallRule,
  best: number | null,
): string {
  const words = miss.words?.length ?? 0;
  switch (miss.verdict) {
    case "paragraph":
      return "Recall attaches only list items, and this is a paragraph.";
    case "few_words":
      return `Its text holds ${String(words)} of the message's words; ${String(rule.min_words)} needed.`;
    case "weak":
      return roundsUp(miss.strength ?? 0, rule.min_strength, 2)
        ? `Its words' strength is just under the ${String(rule.min_strength)} needed.`
        : `Its words' strength is ${fixed(miss.strength ?? 0)}, under the ${String(rule.min_strength)} needed.`;
    case "below_best":
      if (best === null)
        return `Its score is under ${percent(rule.relative)} of the best one's.`;
      return roundsUp(miss.score, rule.relative * best, 1)
        ? `Its score is just under ${percent(rule.relative)} of the best one's ${fixed(best, 1)} (${fixed(rule.relative * best, 1)}).`
        : `Its score ${fixed(miss.score, 1)} is under ${percent(rule.relative)} of the best one's ${fixed(best, 1)} (${fixed(rule.relative * best, 1)}).`;
    case "over_limit":
      return `Recall had already attached its ${String(rule.limit)}.`;
    case "over_budget":
      return "It passed every check, but the answer's token budget was already spent.";
  }
}

/** One check against the rule, passed or not: a tick or a cross, and words, never colour alone. */
function Test({ passed, children }: { passed: boolean; children: ReactNode }) {
  return (
    <li className="recall-check" data-passed={passed}>
      {passed ? <Check size={14} aria-hidden /> : <X size={14} aria-hidden />}
      <span className="visually-hidden">{passed ? "Passes: " : "Fails: "}</span>
      {children}
    </li>
  );
}

/** How a candidate's words, strength and score stand against the rule. Passed or not is the engine's decision
 * (`checks`), never worked out here from rounded numbers. */
function Checks({
  item,
  rule,
  best,
}: {
  item: Omit<SearchResult, "match">;
  rule: RecallRule;
  best: number | null;
}) {
  if (item.words === undefined || item.words === null) return null; // a paragraph: never weighed
  const strength = item.strength ?? 0;
  const scale = Math.max(rule.min_strength * 2, strength); // the threshold mark sits halfway, or less
  const checks = item.checks ?? {
    words: item.words.length >= rule.min_words,
    strength: strength >= rule.min_strength,
    score: best === null ? null : item.score >= rule.relative * best,
  };
  const shown = (
    n: number,
    threshold: number,
    passed: boolean | null,
    digits: number,
  ): string =>
    passed === false && roundsUp(n, threshold, digits)
      ? `just under ${fixed(threshold, digits)}`
      : fixed(n, digits);
  return (
    <ul className="recall-checks">
      <Test passed={checks.words === true}>
        <span>
          {item.words.length} {item.words.length === 1 ? "word" : "words"} (
          {rule.min_words} needed)
        </span>
        {item.words.map((word) => (
          <code key={word} className="search-result-word">
            {word}
          </code>
        ))}
      </Test>
      <Test passed={checks.strength === true}>
        <span className="recall-strength" aria-hidden="true">
          <span
            className="recall-strength-bar"
            style={{ width: `${String((strength / scale) * 100)}%` }}
          />
          <span
            className="recall-strength-mark"
            style={{ left: `${String((rule.min_strength / scale) * 100)}%` }}
          />
        </span>
        <span>
          strength {shown(strength, rule.min_strength, checks.strength, 2)} (
          {rule.min_strength} needed)
        </span>
      </Test>
      {best !== null && checks.score !== null && (
        <Test passed={checks.score}>
          <span>
            score {shown(item.score, rule.relative * best, checks.score, 1)} (
            {fixed(rule.relative * best, 1)} needed)
          </span>
        </Test>
      )}
    </ul>
  );
}

function Candidate({
  item,
  rule,
  best,
  verdict,
  selected,
  onPick,
}: {
  item: Omit<SearchResult, "match">;
  rule: RecallRule;
  best: number | null;
  verdict: string | null;
  selected: boolean;
  onPick: () => void;
}) {
  const folders = foldersOf(item.note);
  return (
    <button
      type="button"
      className="search-result recall-candidate"
      aria-pressed={selected}
      onClick={onPick}
    >
      <FileText size={20} aria-hidden className="search-result-icon" />
      <span className="search-result-title">
        {titleOfPath(item.note)}
        {item.section !== "" && (
          <span className="search-result-section"> › {item.section}</span>
        )}
      </span>
      {verdict !== null && <span className="recall-verdict">{verdict}</span>}
      {item.text !== "" && (
        <span className="search-result-text">{item.text}</span>
      )}
      <Checks item={item} rule={rule} best={best} />
      <span className="search-result-meta">
        {folders.length > 0 && (
          <span className="search-result-path">
            {folders.at(-1)?.split("/").join(" / ")}
          </span>
        )}
        <span>~{item.tokens} tokens</span>
        <span>line {item.line}</span>
      </span>
    </button>
  );
}

/** A result's or a candidate's key: its unit, its note and its line. */
export const candidateKey = (r: {
  unit: string;
  note: string;
  line: number;
}): string => `${r.unit}:${r.note}:${String(r.line)}`;

/** What recall would attach to the message, and what it looked at and left out. */
export function RecallResults({
  answer,
  picked,
  onPick,
}: {
  answer: RecallAnswer;
  picked: string | null;
  onPick: (key: string) => void;
}) {
  const { rule, results, near_misses: misses } = answer;
  const best = results[0]?.score ?? null; // runners-up are measured against the first one attached
  return (
    <div className="recall-results">
      <div className="recall-words">
        <span className="recall-label">Search words</span>
        {answer.words.length === 0 ? (
          <span className="side-empty">
            none: every word in it is a chat word
          </span>
        ) : (
          answer.words.map((word) => (
            <code key={word} className="search-result-word">
              {word}
            </code>
          ))
        )}
      </div>
      <p className="recall-rule">
        <span className="recall-label">The vault&apos;s rule</span>{" "}
        {ruleSentence(rule)}
      </p>
      <section aria-labelledby="recall-attached">
        <h2 id="recall-attached" className="side-title">
          Attached <span className="side-count">{results.length}</span>
        </h2>
        {results.length === 0 ? (
          <p className="side-empty">
            Nothing: an agent gets no recall for this message.
          </p>
        ) : (
          <ol className="search-list">
            {results.map((result) => (
              <li key={candidateKey(result)}>
                <Candidate
                  item={result}
                  rule={rule}
                  best={result === results[0] ? null : best}
                  verdict={null}
                  selected={picked === candidateKey(result)}
                  onPick={() => {
                    onPick(candidateKey(result));
                  }}
                />
              </li>
            ))}
          </ol>
        )}
      </section>
      <section aria-labelledby="recall-misses">
        <h2 id="recall-misses" className="side-title">
          Near misses <span className="side-count">{misses.length}</span>
        </h2>
        {misses.length === 0 ? (
          <p className="side-empty">Recall looked at nothing else.</p>
        ) : (
          <ol className="search-list">
            {misses.map((miss) => (
              <li key={candidateKey(miss)}>
                <Candidate
                  item={miss}
                  rule={rule}
                  best={results.length === 0 ? null : best}
                  verdict={`${VERDICT_LABELS[miss.verdict]}. ${verdictSentence(miss, rule, best)}`}
                  selected={picked === candidateKey(miss)}
                  onPick={() => {
                    onPick(candidateKey(miss));
                  }}
                />
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
