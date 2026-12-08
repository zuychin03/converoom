# Benchmark kit

This folder holds the kit for comparing three ways of doing the same coding task:

- **solo**: one agent alone.
- **review**: the same agent, then a Codex review that you ask for by hand and give back to the builder once.
- **room**: a Converoom room with a Code change result.

It is not part of the npm package. The first version only tests the kit itself, with one smoke run of each arm, so its results support no claims. The full benchmark in 0.7.0 adds tasks and repeats.

## Tasks

Each task under `tasks/` has:

- `project/`: the starting files. Each run gets a fresh Git project made from them.
- `TASK.md`: the brief. Every arm gets exactly this text.
- `hidden/`: acceptance tests that no agent sees. They are copied into a scoring copy only after the run, and `manifest.json` says how many there are.
- `reference/`: a correct solution, used by `tests/bench.test.ts` to prove that the hidden tests can be passed.

`invoice-discounts` is a two-part task: a rounding function in `src/money.js` and line discounts in `src/invoice.js` that must use it. The hidden tests check the rounding of negative halves, a discount applied once per line rather than per unit, the invoice total as a sum of rounded lines, the rendered text, and the refusal of a percent that is out of range or not a number. A part that rounds on its own instead of reusing the first part's function fails them.

## A run

Prepare a run right before you start it:

```sh
node bench/prepare.mjs --arm solo
```

It makes a folder under `%USERPROFILE%\converoom-bench` (or `--root DIR`, or `CONVEROOM_BENCH_ROOT`) named with the UTC time, the task and the arm. Inside are `project/`, a Git project with one commit, `TASK.md` and `run.json`. The root must be outside this repository. Start a stopwatch for your own time.

- **solo**: open `project/` in one agent, give it `TASK.md` as it is and let it finish. Count each answer you give it as an intervention.
- **review**: do the solo steps, then ask Codex to review the changes in `project/` against `TASK.md`, give its findings to the builder once and let it finish.
- **room**: in Converoom choose New room, Result Code change, the `project/` folder, your team and the text of `TASK.md` as the goal. Approve the plan and wait for the result. The result is a branch named `converoom/...` in the project.

Use the same models and effort in every arm, and note them with `--note`.

## Scoring

```sh
node bench/score.mjs --run RUN_ID --owner-minutes 6 --interventions 1 --turns 4
node bench/score.mjs --run RUN_ID --ref converoom/abcd-add-discounts --owner-minutes 3 --turns 14
```

Without `--ref` the score reads the project's working tree; with it, that branch or commit. The scorer copies the result out of the project, runs the project's own tests, copies in the hidden tests and runs them, then removes the copy. It never changes the project. It appends one line to `results.jsonl` in the bench root and prints a summary.

The elapsed time defaults to the time from prepare to score, which includes your setup and any wait before scoring. To compare arms, pass `--elapsed-minutes` with each arm's own start and end: for a room, from its creation to its result.

Each line has the run, arm, label, source, the elapsed minutes, your minutes, interventions and turns, `--usage` if a vendor showed any, a note, the changed files and lines, the project's own test results, and the hidden tests passed, failed and missing. Defects are the hidden tests that failed or did not load.

## Limits

- Agents can read anything on your disk, so the kit cannot stop one that searches for the hidden tests. Check the transcript if a run looks too good.
- Converoom records no vendor usage before 0.6.0.
- One run of each arm says nothing about which is better. The smoke run only shows whether the kit works.
- In the smoke run on 09/12/2026 (AEDT) every arm passed all 12 hidden tests, so `invoice-discounts` is too easy to tell the arms apart. It stays as the kit's own check; the full benchmark needs harder tasks.
- On Windows, Codex in a read-only sandbox cannot start `npm test` (`spawn EPERM`), so a Codex reviewer runs the tests with `node --test --test-isolation=none` instead.
