// One of the engine's answers about a note (its leases, its summary, its text), asked again whenever `version`
// changes: the graph's side panel (Task 3c) and the reading view (Task 3e) pass the seq of the newest event that
// matters there. What was shown stays until the new answer comes, so nothing flickers; null while the first answer
// for this note is on its way.
import { useEffect, useState } from "react";
import { EngineError, SignedOut } from "./api.ts";

export type Answer<T> = { path: string } & (
  | { state: "ready"; value: T }
  | { state: "failed"; message: string; status: number | null }
);

/** The last answer for each note, and the version it answered: a reader that is drawn again (an embed after its host
 * changed) shows it at once instead of nothing, and asks again only for a newer version (audit M3). */
export type AnswerCache<T> = Map<string, { version: number; answer: Answer<T> }>;
const CACHE_MAX = 200; // notes; the oldest goes first

function remember<T>(cache: AnswerCache<T>, path: string, version: number, answer: Answer<T>): void {
  const held = cache.get(path);
  if (held !== undefined && held.version > version) return; // a slower, older answer: the newer one stays
  cache.delete(path);
  cache.set(path, { version, answer });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value ?? "");
}

export function useNoteAnswer<T>(
  path: string | null,
  version: number,
  ask: (path: string) => Promise<T>,
  cache: AnswerCache<T> | null = null,
): Answer<T> | null {
  const [answer, setAnswer] = useState<Answer<T> | null>(null);
  useEffect(() => {
    if (path === null) return;
    if (cache !== null && cache.get(path)?.version === version) return; // answered for this version already
    let live = true;
    ask(path).then(
      (value) => {
        const got: Answer<T> = { path, state: "ready", value };
        if (cache !== null) remember(cache, path, version, got);
        if (live) setAnswer(got);
      },
      (error: unknown) => {
        if (error instanceof SignedOut) return;
        const message = error instanceof Error ? error.message : String(error);
        const got: Answer<T> = { path, state: "failed", message, status: error instanceof EngineError ? error.status : null };
        if (cache !== null) remember(cache, path, version, got);
        if (live) setAnswer(got);
      },
    );
    return () => {
      live = false;
    };
  }, [path, version, ask, cache]);
  if (path === null) return null;
  const held = cache?.get(path);
  if (held !== undefined) return held.answer; // the newest answer any reader of this cache got
  return answer?.path === path ? answer : null;
}
