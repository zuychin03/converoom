# Benchmark kit

This folder holds the kit for comparing three ways of doing the same coding task:

- **solo**: Claude Code alone.
- **review**: Claude Code, then an Antigravity review that you ask for by hand and pass back to Claude Code once.
- **room**: a Converoom room with a Code change result, Claude Code as lead and Antigravity as the second seat.

Both products use the same model and effort in every arm, so a difference comes from the workflow. A Codex review is not measured. The kit is not part of the npm package. The benchmark planned in 0.7.0, now set to run before 1.0, runs it as [runs-0.7.0.md](runs-0.7.0.md) lists, and its results go into `docs/BENCHMARK.md` whatever they show, with no claim of statistical significance.

## Tasks

Each task under `tasks/` has:

- `project/`: the starting files. Each run gets a fresh Git project made from them.
- `TASK.md`: the brief. Every arm gets exactly this text, and it states every behaviour a hidden test checks.
- `hidden/`: acceptance tests that no agent sees. They are copied into a scoring copy only after the run. `manifest.json` says how many there are and, for a task with a trap, which tests catch it.
- `reference/`: a correct solution, laid over the starting files.
- `naive/`: a plausible solution that falls into the task's trap, laid over the reference. It proves the hidden tests catch the trap.

The tasks:

- `wordtools`, small, two independent parts: the 0.6.0 live gate's scenario, with the behaviour stated. `countSentences` with runs of end marks and no special case for abbreviations or numbers, and `longestWord` with punctuation removed from both ends and length in code points. 17 hidden tests.
- `parcel-rates`, three parts that build on each other: weight units, volumetric weight and labels. The trap: `src/manifest.js` prices parcels itself, no part of the brief names it, and its own tests still pass, while the README says a manifest's total is the sum of its parcels' quotes. 17 hidden tests, 3 of them for the trap.
- `ledger-currency`, three parts in separate files that depend on each other: currencies in `formatMoney`, totals by currency and a monthly report built on both. Parts on different files may be built at once from the same base, and a monthly report built against the old functions fails once the parts are combined. 15 hidden tests.
- `invoice-discounts`, two parts: the kit's own check and the rehearsal task. Every arm passed it in the smoke run of 09/12/2026 (AEDT), so it is too easy for the table.

The hidden tests, references and naive solutions of the first three tasks stay out of Git until every counted run is scored, because the repository is public; they are committed with the results. Before the first counted run, `node bench/freeze.mjs --task TASK` records the SHA-256 of each hidden file in `FROZEN.json`, and `score.mjs` then refuses to score the task if any of them changed. A hidden test found wrong after that is fixed once, frozen again with `--reason`, and every run of its task is scored again. No task is changed after a run to make an arm fail.

## A run

Each product's model and effort are fixed once in `settings.json` in the bench root, for example:

```json
{ "claude": { "model": "claude-opus-5-5", "effort": "high" }, "antigravity": { "model": "gemini-4-neon", "effort": "high" },
  "converoom": { "dataDir": "C:\\path\\to\\test-installation\\data" } }
```

Claude Code's model is the full name its session log records; the room form lists it by its alias, `opus`, and `prepare.mjs` prints both. Antigravity's model is the name the room form lists, with the effort apart; `agy models` lists one name for each model and effort (`gemini-4-neon-high`), and `review.mjs` passes the CLI that name. `converoom.dataDir` is the test installation's data folder, so the room's export command reaches it.

Prepare a run right before you start it:

```sh
node bench/prepare.mjs --task wordtools --arm room --depth 1
```

It makes a folder under `%USERPROFILE%\converoom-bench` (or `--root DIR`, or `CONVEROOM_BENCH_ROOT`) named with the UTC time, the task and the arm. Inside are `project/`, a Git project with one commit, `TASK.md` and `run.json`, which records the settings, the Converoom commit and the agent versions. The root must be outside this repository. `--copy-brief` puts the brief on your clipboard. It prints the stopwatch command, `node bench/clock.mjs --run RUN_ID`, to start in a terminal of its own before you read the brief, and the exact steps for the arm:

- **solo**: start Claude Code in the project folder with the model, effort and permission flags it prints (accept edits; `npm test`, `node`, `git status` and `git diff` allowed), paste the brief and let it finish.
- **review**: the solo steps, then `node bench/review.mjs --run RUN_ID` from this repository. It asks Antigravity, in its plan mode with the same model and effort, to review every change since the starting commit against the brief, using the fixed prompt in `prompts/review.md`. The prompt holds the changes themselves (`git status`, `git diff` from the starting commit, and each new file in full, without the agents' settings folders), because Antigravity's print mode refuses every command and a refused command ends it with no answer (seen in the rehearsal of 13/12/2026). It saves Antigravity's answer and puts the follow-up in `prompts/follow-up.md`, with the review, on your clipboard. Paste it into the Claude Code session once and let it finish.
- **room**: New room with Result Code change, the project folder, Claude Code as lead and Antigravity, the same models and efforts, the Discussion the run sheet says and Plan approval Wait for me; in Settings the Room time limit is 1 hour. Approve the plan as it is. Then export the room from this repository with `node_modules\node\bin\node.exe dist\cli.js export ROOM_ID --data-dir DATA_DIR --output PATH`, in an interactive terminal: it asks for the one-use code that the terminal running Converoom prints.

Every arm has 60 minutes from the brief to the end of the last agent turn. A run that reaches it is stopped and scored as it stands; a room with no branch scores as the starting project.

## Measures

```sh
node bench/collect.mjs --run RUN_ID --interventions 0
```

`collect.mjs` reads what the agents recorded and writes `collected.json` beside the run:

- **Elapsed minutes**: for solo and review, from your first prompt to Claude Code's last answer, from its session log under `~/.claude/projects`; for a room, from its creation to its result, from the export.
- **Of it waiting for you**: the part of elapsed time in which the agents had finished and the run waited for your next step, from the same records. For solo and review, from Claude Code's last answer or tool result to the review command or your next prompt, and from the end of the review to the follow-up. For a room, from a plan, a permission, a held result or a stopped room to your answer; an answer the runtime gave is no wait, and overlapping waits count once. Elapsed time itself is unchanged, and the agents' own time is elapsed minus waiting. `collected.json` lists each wait with its start and end.
- **Turns**: the prompts Claude Code received, plus one for the review; a room's own count.
- **Tokens** per product as each vendor reported them, read the same way in every arm where possible: input, output, cache read and cache write, and their total. Claude Code's session log holds one usage per message, which is counted once. For a room they come from each turn's record. Antigravity's review is counted only if its JSON output holds usage; nothing is estimated.
- **Combined checks** for a room: whether the parts passed alone but failed together, and the owner commands in the room's history.
- **Your minutes**, from the stopwatch in `clock.mjs`: Space starts and pauses it, and it runs only while you read, type, click or decide for that run (reading the plan and the review included), never while you wait. Each start and pause is saved at once in the run's `clock.json`, so closing its window loses nothing, and the same command opens it again as it was left. Collect reads your minutes from it, to the second, and warns when an action it can time fell while the stopwatch was paused: each prompt to Claude Code, the review command, opening the room, approving the plan and the owner commands in the room's history. A run with no `clock.json` takes `--owner-minutes` instead, and the table marks those minutes typed in.
- **Interventions**: anything beyond the arm's fixed steps, such as an answer to a question, a permission prompt, a request card, a message or Send back. You give them.
- **Leaks**: any mention of the hidden test files or folder in the logs, the review or the room export.
- Warnings when Claude Code ran a model or effort other than the settings, or a room ran at another depth.

`--void "REASON"` marks a run stopped by a vendor outage or a usage limit; it is listed but not scored.

## Scoring, blind

```sh
node bench/blind.mjs --task wordtools
node bench/score.mjs --blind all --task wordtools
node bench/table.mjs --task wordtools
node bench/table.mjs --task wordtools --unblind
```

After a task's last run, `blind.mjs` copies each result into `blind/TASK/CODE` in the bench root: plain files under a random code, with no Git metadata, branch name, commit author or agent settings folder. The key stays in `key.json` there. `score.mjs --blind` runs each copy's own tests, then the hidden tests, and appends to `scores.jsonl`: the defects are the hidden tests that failed or did not load, and for `parcel-rates` how many trap tests passed. `table.mjs` without `--unblind` shows the scores by code only; write your notes against the codes in `blind/TASK/notes.md`. `--unblind` refuses until every code is scored and the notes exist, records when the key was opened, joins each code to its run and rewrites `results-0.7.0.jsonl` in the bench root, one line per run with void runs included. It prints the Markdown table for `docs/BENCHMARK.md`; `--publish FILE` writes the lines with local paths removed.

## Decisions

```sh
node bench/decide.mjs
```

After the last task is unblinded, `decide.mjs` reads `results-0.7.0.jsonl` and applies the three rules fixed before the first run, so the data decides and not a reading made after seeing it. Void runs are left out, and a repeated cell counts as the mean of its runs.

- **Repeats:** the cells of one task whose first runs are exactly 1 defect apart, each run once more, at most six in all. If more than six qualify, the choice of six is yours.
- **The default discussion depth (P6):** the depth with the fewest defects summed over the three tasks, and on a tie the shorter total time the agents worked: elapsed minus waiting for you, so how soon you came back to a run does not decide it. If every depth has the same sum, the Discussion select goes and code change rooms use that depth.
- **The integration repair bar (B4):** met when at least a third of the room runs stopped with no branch because the combined checks failed, and that happened in at least two tasks. The output also shows the bar read as a third within each of two tasks, and says when the two readings differ.

`--json` prints the same decisions as JSON.

`score.mjs --run RUN_ID` still scores one run directly, the smoke run's way, and appends to `results.jsonl`.

## Limits

- Agents can read anything on your disk, so the kit cannot stop one that searches for the hidden tests. `collect.mjs` looks for signs of it, and a run that looks too good is checked by hand.
- The tasks were designed by Converoom's author, on one Windows machine, for two products. One run per cell says little about which arm is better in general.
- Antigravity's own conversation files do not give token counts that match what it reports to Converoom, so the kit does not read them. Its print-mode JSON does report usage (input, output, thinking, cache read and a total; checked in the rehearsal of 13/12/2026), and the review's tokens come from there.
- On Windows, Codex in a read-only sandbox cannot start `npm test` (`spawn EPERM`). This only mattered for the smoke run's Codex review.
