# Benchmark run sheet

Planned in 0.7.0 and moved to before 1.0 on 15/12/2026, so the counted runs measure a build close to 1.0.

The rules are in [README.md](README.md). One task a day where your subscriptions allow. Tick a run when it is collected.

## Before the first counted run

- [ ] The build to measure is committed, the test installation runs from that commit with its own data folder, and this repository stays at that commit until the last run.
- [ ] `settings.json` in the bench root fixes each product's model and effort for every arm, with the test installation's data folder, for example `{ "claude": { "model": "claude-opus-5-5", "effort": "high" }, "antigravity": { "model": "gemini-4-neon", "effort": "high" }, "converoom": { "dataDir": "C:\\...\\data" } }`. Use the names `prepare.mjs` prints in the New room form.
- [ ] In the test installation, Settings, Limits for new rooms: Room time limit 1 hour; Turn limit and Rework rounds at their defaults (60 minutes and 2).
- [ ] Antigravity keeps no memory across conversations: `%USERPROFILE%\.gemini\antigravity-cli\knowledge` holds nothing but `knowledge.lock`.
- [ ] The hidden tests are frozen: `node bench/freeze.mjs --task wordtools`, then `parcel-rates` and `ledger-currency`.

## Before each day's first run

- [ ] No agent has updated since the task's first run; `prepare.mjs` records the versions in `run.json`. Hold updates until the task's five runs are done. Both agents update themselves: between 10/12 and 13/12/2026 Claude Code went from 2.1.319 to 2.1.345 and Antigravity from 1.5.22 to 1.5.30 with no Update pressed. Claude Code's documented switch is the `DISABLE_AUTOUPDATER` environment variable; Antigravity's help and settings show none, so compare each run's `run.json` with the task's first run, and if a version changed mid-task, note it against the runs. `prepare.mjs` prints that switch before the `claude` command, and the test installation is started with it set, so a room's Claude Code has it too.
- [ ] Antigravity's knowledge folder is still empty.

## The runs

Each run: `node bench/prepare.mjs --task TASK --arm ARM`, adding `--depth N` for a room; start the stopwatch it prints before you read the brief; follow what it prints; then collect, which reads your minutes from the stopwatch. For a room, start its export as soon as the result is in and type the code at once: the export asks for a one-use code that the terminal running Converoom prints, and the code lasts 5 minutes.

### wordtools

1. [ ] `--task wordtools --arm solo`
2. [ ] `--task wordtools --arm review`
3. [ ] `--task wordtools --arm room --depth 0`
4. [ ] `--task wordtools --arm room --depth 1`
5. [ ] `--task wordtools --arm room --depth 2`

### parcel-rates

6. [ ] `--task parcel-rates --arm room --depth 1`
7. [ ] `--task parcel-rates --arm room --depth 2`
8. [ ] `--task parcel-rates --arm solo`
9. [ ] `--task parcel-rates --arm review`
10. [ ] `--task parcel-rates --arm room --depth 0`

### ledger-currency

11. [ ] `--task ledger-currency --arm review`
12. [ ] `--task ledger-currency --arm room --depth 0`
13. [ ] `--task ledger-currency --arm room --depth 2`
14. [ ] `--task ledger-currency --arm solo`
15. [ ] `--task ledger-currency --arm room --depth 1`

A run stopped by a vendor outage or a usage limit is void: collect it with `--void "REASON"` and run the same line again on another day.

## After each task's last run

1. [ ] `node bench/blind.mjs --task TASK`
2. [ ] `node bench/score.mjs --blind all --task TASK`
3. [ ] `node bench/table.mjs --task TASK`, then write notes against the codes in `blind\TASK\notes.md` (or "No notes")
4. [ ] `node bench/table.mjs --task TASK --unblind`

## Repeats

When all three tasks are open: two cells of one task whose defects differ by exactly 1 are each run once more, at most six repeats in all. Ties are not repeated. `node bench/decide.mjs` lists them. A repeat follows the same steps, then blind, score and unblind again.

## Decisions

1. [ ] `node bench/decide.mjs` after the last repeat: the default discussion depth (P6) and whether the integration repair bar (B4) is met, with their numbers for `docs/BENCHMARK.md`
