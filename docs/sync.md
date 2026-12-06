# Git sync

The engine is the only thing that commits and pushes the vault (PLAN.md, "Writes"). Agents never run git on it:
a push by each agent would go around the locks, presence and schema checks and turn every concurrent edit into a
merge conflict. Implemented in slice 2e (`src/praetorium/sync.py`).

## Turning it on
```
praetoriumd serve --vault PATH --git-sync [--pull-every 60] [--commit-every 300]
```
Sync is off unless asked for, since it commits and pushes on its own. With `--git-sync` the engine checks the
repository (below) and refuses to start if it isn't fit, saying why. Then, in a thread of its own, it:
- pulls at start and every `--pull-every` seconds (default 60), and pushes after any pull that leaves this clone
  ahead of the remote: its own merge, a merge by hand after a conflict, or a commit made by hand;
- commits a batch every `--commit-every` seconds (default 300) when anything changed, then pushes (which also
  retries a push that failed before). A rejected push is followed at once by a pull and a second push;
- when the engine stops (Ctrl+C, Ctrl+Break, SIGTERM or `praetoriumd stop`), makes a last commit and push, after
  the listeners and the file watcher have stopped and every request already taken has been answered, so a write
  an agent was told succeeded is in it (the push gets 20 s, since a service manager won't wait long). Stopping
  waits up to 60 s for it, a step already in progress included; past that the engine stops anyway and says so,
  and a git still running finishes on its own.

A failure is recorded as an event, logged, and tried again at the next turn; it never stops the loop, nor the
engine. Both intervals take 5 to 86400 seconds.

`GET /sync` ([HTTP API](http-api.md)) shows the branch and upstream, a halt, the last commit and push, and the
latest outcome of each step of the running engine. `praetoriumd sync status --vault PATH` works without the engine
and changes nothing: whether the repository is fit for sync, a halt, and the last commit and push (the outcome of
each step lives only in the running engine).

## What sync needs
Sync checks the repository before each commit and push, and stops with a message saying what to fix when:
- the vault isn't the root of a git repository;
- its checkout is on no branch, or the branch has no upstream on a remote (set one once with
  `git push -u <remote> <branch>`);
- a merge or rebase is in progress;
- git has no user to commit as (`user.name`, `user.email`);
- `.praetorium/` is tracked, or a `!` pattern in a `.gitignore` un-ignores it.

The engine's state in `.praetorium/` (index, history, locks) is never committed. Unless a rule already ignores the
whole folder, sync adds `/.praetorium/` to the repository's `.git/info/exclude`, which isn't part of the vault, so
no file in the vault changes. A rule that ignores only some of its files (`*.db`, in the vault or in your global
git excludes) doesn't count. Should anything stage a path under `.praetorium/` all the same, the batch is refused
and the path unstaged, so no commit ever holds it. `.praetorium/sync.json` is saved under a lock of its own
(`sync.lock`), since the engine and `praetoriumd sync resume` may save it at the same time.

git runs with `GIT_TERMINAL_PROMPT=0` and timeouts (30 s on this machine, 120 s for the network), so a missing
credential fails at once instead of hanging the engine. ssh runs with `-o BatchMode=yes` (it never prompts for a
passphrase), unless you set `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` yourself. A git that outlives its
timeout is killed with everything it started (hooks, credential helpers, ssh: on Windows through a job object), so
nothing it leaves running can hold the engine; an `index.lock` it leaves behind is removed. Each git runs in a process group (POSIX: a session) of its
own, so a Ctrl+C or Ctrl+Break meant for the engine doesn't kill git half-way through a commit or merge, which
would leave `.git/index.lock` behind; the engine finishes its last commit and stops. Under systemd, use
`KillMode=mixed`, so that the stop signal goes to the engine alone. Credentials in a remote's URL are masked in every
message the engine keeps. Hooks run as git runs them; a hook that fails a commit fails that batch.

**Line endings.** Writes keep each note's own line endings, so a note keeps the bytes it had. What git does with them
on commit and checkout is git's own settings: Git for Windows' installer sets `core.autocrlf` for the whole machine,
and an engine run under another account, or as a scheduled task, may see other settings than your shell. So
`serve --git-sync` says at start, and `sync status` says, which `core.autocrlf` and `core.eol` git applies to the
vault and where each is set (`core.autocrlf true (system), core.eol unset`). Check they match what you use by hand.

## Batch commits
Everything that changed in the vault (agents' writes, edits made in Obsidian, files dropped in by hand) is staged
under the vault write lock, so no write lands half-way through; a write that arrives meanwhile waits for the lock as
it would for another writer. The commit itself runs after the lock is released: the index holds the batch, and
writes from then on change only the files, so hooks or signing that take a while never keep writers waiting. The
author is the vault repository's own git user.

Everything sync does with git while it holds the vault lock (staging, and a pull's merge) shares one budget of 8 s,
below the 10 s a write waits for the lock. Past it, the step is stopped and undone (a merge is aborted, or reset if
git was killed before its merge commit), the lock is released, and the step is an `error`, tried again next time.

The message names who changed what, from the history's events since the last commit sync made:
```
praetorium: 4 files by Finch, Rook and external

Knowledge/SQLite.md: Finch (append ×2), Rook (supersede)
Knowledge/Fresh note.md (new): Finch (create)
Projects/demo-app.md: external (edit)
Inbox/loose.txt (new): no change recorded by Praetorium

Praetorium-Agent: Finch (vault, task-42/3)
Praetorium-Agent: Rook (research, task-43/1)
Praetorium-Agent: external (watcher)
Praetorium-Events: 4120..4182
```
- One line per changed file (50 at most; the rest are counted), with each agent whose writes changed it and what
  they did: the write operations, `edit` or `delete` for an outside change (agent `external`), and for a rename,
  the old path and the new one. Every note whose links a write rewrote is listed under it too: a rename's, and a
  `create` or `draft` with `--shared-name`. One that stopped partway still names the notes it had rewritten, as
  `create stopped partway`. A file no event explains is said to be so.
- A `Praetorium-Agent:` trailer for every agent, role and session with a write in the batch, so
  `git log --grep "Praetorium-Agent: Finch"` finds the commits an agent took part in, and
  `git log --format="%(trailers:key=Praetorium-Agent)"` lists them.
- `Praetorium-Events:` is the range of event ids the batch covers: `prae events` (or `GET /events`) shows each
  bullet, its text and its agent. That is how a bad commit is traced to the write behind it.

`.praetorium/sync.json` records sync's last commit (or merge) and the last event it covers. The next batch takes the
events after it, and of those only the ones on files the batch changes. A file whose change was undone, or which a
commit by hand took already, isn't in the batch, so its writers aren't named. If HEAD isn't sync's own commit
(someone committed by hand since), each file's events up to the one whose result HEAD already holds (the note's
hash equals HEAD's copy) are left out too. No clock is involved, so a commit from a machine whose clock is off
changes nothing. If `sync.json` is lost (like everything in `.praetorium/`, it is disposable), the batch takes the
events after the HEAD commit's time, to the second, with the same file rule.

## Push
After a commit the branch is pushed to its upstream, outside the vault lock (the network may be slow and a push
doesn't touch the files). The outcome is one of:
- `pushed`;
- `up-to-date`: nothing to send;
- `rejected`: the remote has commits this clone hasn't. Nothing is lost on either side; the next pull merges them
  and the push after it goes through;
- `error`: the network, credentials or a timeout. It is recorded and tried again next time.

## Pull
The remote is fetched outside the vault lock. If it has commits this clone hasn't:
1. under the vault lock, everything that changed here is committed (a batch, as above), so the merge starts from
   a clean tree and nothing here is left out of it;
2. still under the lock, the remote's commits are merged (`praetorium: merge origin/main`, or a fast-forward);
3. each note the merge changed is recorded as an outside change, `external_change` with source `git`
   ([events](events.md)), so that the file watcher knows the new text and doesn't report it again, and an agent's
   write based on the old text is refused (`if_match`).

Writes that arrive during the merge wait for the vault lock, as for any writer: a merge on this machine takes
milliseconds to a second. If a write holds the lock longer than the lock timeout (10 s), the pull is an `error`
and is tried again next time. Files that aren't notes (attachments, `.obsidian/`) are merged but not recorded.

Outcomes: `up-to-date`, `merged`, `resumed` (the conflict was merged by hand; see below), `conflict`, `halted`
(still waiting for a merge by hand) or `error` (the
network, credentials, a timeout, or a merge that failed without conflicting, such as a hook refusing it; the merge
is aborted and it is tried again next time).

## Conflicts
When the same lines changed on both sides, sync finds it before merging, without touching the files
(`git merge-tree`, git 2.38 or later), so no conflict marker ever reaches a note, not even for a moment. (With an
older git the merge runs and is aborted at once, which leaves markers in the file for that instant;
`praetoriumd serve --git-sync` warns about that at start.) Nothing is lost: this clone's side is in its commit (and its
files), the remote's in the remote's commit. Then:
- a `conflict` event names the files and both commits;
- sync **halts**: no commit, push or pull until the conflict is merged by hand. Its state is in
  `.praetorium/sync.json` (`halted`);
- agents' writes go on as usual. They stay uncommitted until sync resumes.

To resolve it, in the vault's folder:
```
git add --all && git commit -m "before merging by hand"   # the writes made since the halt
git merge <remote commit from the conflict event>          # or: git merge origin/main
# resolve the files, then
git add --all && git commit
```
Sync resumes by itself at its next pull, once HEAD contains the remote commit that conflicted (a `sync` event
with `action: resume`, `how: merged`, and the pull's outcome `resumed`), and pushes the merge at once, together
with anything else committed by hand. `praetoriumd sync resume --vault PATH` lifts the halt
without a merge (`how: forced`), whether or not the engine is running: sync then tries again, and halts again if
the conflict is still there.

## Records
Each commit, push, pull and resume, or its failure, is a `sync` event ([events](events.md)) under the reserved
agent `praetorium`, role `sync`; a merge conflict is a `conflict` event under it. No client may use that name (or
`external`).
