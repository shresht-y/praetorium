// The recall inspector (Task 3f, increment 5): a message in; what recall attaches, and the near misses, each weighed
// against the vault's rule as the engine weighed it.
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test } from "vitest";
import type { RecallAnswer, RecallMiss, RecallRule } from "../api.ts";
import { resetSearch } from "../search/state.ts";
import { fakeEngine, renderedNote, searchResult } from "../test/fakeEngine.ts";
import { show } from "../test/stream.tsx";
import { ruleSentence, verdictSentence } from "./RecallInspector.tsx";
import { SearchScreen } from "./SearchScreen.tsx";

const RULE: RecallRule = {
  limit: 2,
  min_words: 2,
  min_strength: 1.6,
  relative: 0.75,
  skip_types: ["moc"],
};
const SQLITE = "Knowledge/SQLite.md";

const miss = (
  line: number,
  verdict: RecallMiss["verdict"],
  fields: Partial<RecallMiss>,
): RecallMiss => {
  return {
    ...searchResult(SQLITE, `- bullet on line ${String(line)}`, {
      section: "Gotchas",
      line,
    }),
    verdict,
    ...fields,
  };
};

const ANSWER: RecallAnswer = {
  results: [
    {
      ...searchResult(
        SQLITE,
        "- on Windows a database file stays locked after the script ends.",
        {
          section: "Gotchas",
          line: 16,
          score: 8.34,
          tokens: 49,
          match: [{ field: "body", words: ["database", "locked", "scripts"] }],
        },
      ),
      strength: 1.78,
      words: ["database", "locked", "scripts"],
    },
  ],
  tokens: 49,
  printed:
    "1. Knowledge/SQLite › Gotchas  (score 8.3, ~49 tok, line 16)\n   - …\n-- 1 results, ~49 tokens",
  words: ["sqlite", "say", "database", "locked", "scripts"],
  rule: RULE,
  near_misses: [
    miss(13, "below_best", {
      score: 6.02,
      strength: 1.59,
      words: ["sqlite", "database", "locked"],
    }),
    miss(22, "few_words", { score: 4.57, strength: 0.51, words: ["sqlite"] }),
  ],
};

beforeEach(() => {
  history.replaceState(null, "", "/app/search");
  resetSearch();
});

describe("the recall inspector's sentences", () => {
  test("the rule says what a bullet needs", () => {
    expect(ruleSentence(RULE)).toBe(
      "Up to 2 bullets, each holding at least 2 of these words with strength 1.6 or more; a runner-up also needs 75% of the best one's score. Never from moc notes.",
    );
    expect(ruleSentence({ ...RULE, limit: 1, skip_types: [] })).toMatch(
      /^Up to 1 bullet, .*score\.$/,
    );
  });

  test("each verdict says why, with the numbers recall compared", () => {
    const at = (
      verdict: RecallMiss["verdict"],
      fields: Partial<RecallMiss> = {},
    ) => verdictSentence(miss(1, verdict, fields), RULE, 8.34);
    expect(at("paragraph")).toBe(
      "Recall attaches only list items, and this is a paragraph.",
    );
    expect(at("few_words", { words: ["sqlite"] })).toBe(
      "Its text holds 1 of the message's words; 2 needed.",
    );
    expect(at("weak", { strength: 1.234 })).toBe(
      "Its words' strength is 1.23, under the 1.6 needed.",
    );
    expect(at("below_best", { score: 6.02 })).toBe(
      "Its score 6.0 is under 75% of the best one's 8.3 (6.3).",
    );
    expect(at("over_limit")).toBe("Recall had already attached its 2.");
    expect(verdictSentence(miss(1, "below_best", {}), RULE, null)).toBe(
      "Its score is under 75% of the best one's.",
    );
    expect(at("over_budget")).toBe(
      "It passed every check, but the answer's token budget was already spent.",
    ); // L7
  });

  test("audit 3f L1: a value just under its threshold never reads as reaching it", () => {
    // the engine compared 1.596 and 6.252 (under 6.255) unrounded; at two and one places they would read 1.60 and 6.3
    expect(
      verdictSentence(miss(1, "weak", { strength: 1.596 }), RULE, 8.34),
    ).toBe("Its words' strength is just under the 1.6 needed.");
    expect(
      verdictSentence(miss(1, "below_best", { score: 6.252 }), RULE, 8.34),
    ).toBe("Its score is just under 75% of the best one's 8.3 (6.3).");
  });
});

describe("the recall inspector on the search screen", () => {
  function engine(answer: RecallAnswer = ANSWER) {
    const fake = fakeEngine(true);
    fake.notes[SQLITE] = renderedNote(
      SQLITE,
      "# SQLite\n\n## Gotchas\n- a bullet\n",
    );
    const asked: URLSearchParams[] = [];
    fake.search = (params) => {
      asked.push(params);
      if (params.get("recall") !== "1") {
        return { status: 200, body: { results: [], printed: "No results." } };
      }
      return { status: 200, body: answer };
    };
    return asked;
  }

  test("a message in: recall's answer, with what it attached and what it left out, weighed against the rule", async () => {
    const asked = engine();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(
      screen.getByRole("searchbox", { name: "Search the vault" }),
      "lock",
    );
    await user.click(screen.getByRole("button", { name: "Recall inspector" }));
    expect(screen.queryByRole("searchbox")).toBeNull(); // the message box instead, and no filters
    expect(screen.queryByRole("combobox", { name: "Repo" })).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(
      /Type a message to see what recall would attach/,
    );

    await user.type(
      screen.getByRole("textbox", { name: "Message to recall for" }),
      "why does sqlite say database is locked",
    );
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(
        "Attaches 1 bullet · ~49 tokens",
      );
    });
    const last = asked.at(-1);
    expect([
      last?.get("q"),
      last?.get("recall"),
      last?.get("why"),
      last?.get("printed"),
    ]).toEqual(["why does sqlite say database is locked", "1", "1", "1"]);
    expect(location.search).toBe(
      "?recall=1&q=why+does+sqlite+say+database+is+locked",
    );

    const results = screen.getByRole("region", { name: "Results" });
    expect(results.textContent).toContain(
      "Search wordssqlitesaydatabaselockedscripts",
    );
    expect(results.textContent).toContain(
      "Up to 2 bullets, each holding at least 2 of these words",
    );

    const attached = within(
      screen.getByRole("region", { name: /Attached/ }),
    ).getAllByRole("button");
    expect(attached).toHaveLength(1);
    expect(attached[0]?.textContent).toContain("Passes: 3 words (2 needed)");
    expect(attached[0]?.textContent).toContain(
      "Passes: strength 1.78 (1.6 needed)",
    );
    expect(attached[0]?.getAttribute("aria-pressed")).toBe("true"); // the first is previewed

    const misses = within(
      screen.getByRole("region", { name: /Near misses/ }),
    ).getAllByRole("button");
    expect(
      misses.map((m) => m.querySelector(".recall-verdict")?.textContent),
    ).toEqual([
      "Below the best. Its score 6.0 is under 75% of the best one's 8.3 (6.3).",
      "Too few words. Its text holds 1 of the message's words; 2 needed.",
    ]);
    // every check, passed or not, not only the one that decided
    expect(misses[0]?.textContent).toContain("Passes: 3 words (2 needed)");
    expect(misses[0]?.textContent).toContain(
      "Fails: strength 1.59 (1.6 needed)",
    );
    expect(misses[0]?.textContent).toContain("Fails: score 6.0 (6.3 needed)");
    expect(misses[1]?.textContent).toContain("Fails: 1 word (2 needed)");

    // a near miss previews like a result
    await user.click(misses[1] as HTMLElement);
    const preview = screen.getByRole("complementary", { name: "Preview" });
    expect(
      await within(preview).findByText(/This bullet · line 22/),
    ).toBeDefined();

    // what an agent would get: the hook's text
    await user.click(
      screen.getByRole("button", { name: "What an agent would get" }),
    );
    expect(
      screen.getByLabelText("What an agent would get", { selector: "pre" })
        .textContent,
    ).toBe(ANSWER.printed);

    // back to the search: its query is still there
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(
      screen.getByRole<HTMLInputElement>("searchbox", {
        name: "Search the vault",
      }).value,
    ).toBe("lock");
    expect(location.search).toBe("?q=lock");
  });

  test("audit 3f L1: the ticks are the engine's checks, not a comparison of rounded numbers", async () => {
    const close: RecallAnswer = {
      ...ANSWER,
      near_misses: [
        miss(13, "weak", {
          score: 7.9,
          strength: 1.6, // 1.596 as the engine sends it, rounded: compared here, it would pass
          words: ["sqlite", "database", "locked"],
          checks: { words: true, strength: false, score: true },
        }),
      ],
    };
    engine(close);
    history.replaceState(
      null,
      "",
      "/app/search?recall=1&q=why+does+sqlite+say+database+is+locked",
    );
    resetSearch();
    show(<SearchScreen />);
    const region = await screen.findByRole("region", { name: /Near misses/ });
    const [candidate] = within(region).getAllByRole("button");
    expect(candidate?.querySelector(".recall-verdict")?.textContent).toBe(
      "Too weak. Its words' strength is just under the 1.6 needed.",
    );
    expect(candidate?.textContent).toContain(
      "Fails: strength just under 1.60 (1.6 needed)",
    ); // never "Passes" under "Too weak"
    expect(candidate?.textContent).toContain("Passes: score 7.9 (6.3 needed)");
  });

  test("a link to the inspector opens it with its message; nothing attached says so", async () => {
    const nothing: RecallAnswer = {
      ...ANSWER,
      results: [],
      words: [],
      near_misses: [],
      printed: "No results.",
    };
    delete nothing.tokens; // as the engine answers no results
    engine(nothing);
    history.replaceState(
      null,
      "",
      "/app/search?recall=1&q=thanks%2C+that+works+now",
    );
    resetSearch();
    show(<SearchScreen />);
    const message = screen.getByRole("textbox", {
      name: "Message to recall for",
    });
    expect((message as HTMLTextAreaElement).value).toBe(
      "thanks, that works now",
    );
    expect(await screen.findByText("Attaches nothing.")).toBeDefined();
    expect(
      screen.getByText("none: every word in it is a chat word"),
    ).toBeDefined();
    expect(
      screen.getByText("Nothing: an agent gets no recall for this message."),
    ).toBeDefined();
    expect(screen.getByText("Recall looked at nothing else.")).toBeDefined();
    expect(
      screen.getByRole("complementary", { name: "Preview" }).textContent,
    ).toBe("Pick a result to see it here.");

    await userEvent.setup().type(message, "{Escape}");
    expect((message as HTMLTextAreaElement).value).toBe("");
    expect(location.search).toBe("?recall=1"); // still the inspector after a reload
  });
});
