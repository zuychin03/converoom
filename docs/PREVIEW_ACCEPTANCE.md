# Windows preview acceptance

26/12/2026. Converoom 0.7.2 is a Windows preview. Since 0.5.0 a room runs itself from a goal, and the owner approves its plan; 0.6.0 made its results more honest and passed a live gate with real agents, and 0.7.0 lets the owner choose how much discussion comes before the plan. 0.7.1 changes only dependencies. 0.7.2 updates the Node in the Windows installer and moves connections to it on an upgrade. It is not full V1, V1.1 or V1.2 certification. The public [requirement matrix](REQUIREMENT_MATRIX.md) preserves all 97 requirements and the remaining gates, with a note on which of them 0.5.0 replaces or changes. The full implementation specification is local-only. The next four sections are about 0.8.0, which is not released yet. Sections from earlier previews are kept below as history.

## 0.8.0 Cursor's folder trust, every agent's models and two small faults, 26/12/2026

The build was the working tree of 0.8.0, which still reported version 0.7.2.

| Check | Result |
|---|---|
| Cursor 2026.12.23, started as 0.7.2 starts it | Refused. This version of Cursor does not work in a folder that it was not told to trust, so every turn of a Cursor agent fails. |
| Cursor 2026.12.23, started with `--trust`, live on Grok 4.5 | It answered in a new folder, as in a discussion, and in a copy of a small project, as in a part of a code change. |
| What the trust allows | Cursor followed the rule that the project keeps in `.cursor/rules`. The hooks and the MCP server named in the project's `.cursor` did not start. Cursor still asked before it ran a command, and did not run it when the answer was no. |
| The models that New room offers, read from the installed agents | Cursor 2026.12.23 offered 60, Claude Code 2.1.358 17, OpenCode 2.4.4 27 and Antigravity 1.6.4 8. The build before offered none for Cursor and three short names for Claude Code. The check of all agents took 11 and 15 seconds. |
| A model chosen for Cursor, live | Two Cursor agents worked at the same time, one on Grok 4.5 and one on Grok 4.6. Both answered, and Cursor's own default model stayed as it was. Before, the choice became the default of the next Cursor chat. |
| An effort chosen for Cursor, live | One agent on Grok 4.5 at low and one at high each answered a small question, and the settings of each session kept the chosen level. Of the 60 models that Cursor lists, 49 have effort levels. Auto and Claude Haiku 4.5 were refused before a prompt, with a message that names the model. Cursor's own defaults stayed as they were. Before, every effort failed the turn. |
| A request for a hidden file, such as `/.env` | Refused with status 403, by the local and the shared server. Before, the answer was 500, as if Converoom had broken. The file was never sent. |
| The pause test that sometimes failed on GitHub | Its room waits 275 times until the disk has kept a step. With a disk made slow on purpose the old test fails at the same step and with the same message as on GitHub. The new one waits longer and passes. |
| Unit tests | 863 passed and 1 was skipped, in 90 files |
| Browser flows, at 1280 and 360 pixels | 102 passed and 2 were skipped, which are for a wide window only |

Not covered:
- No room ran with Cursor on this build. The live checks started Cursor as Converoom does, outside a room.
- Cursor does not report how much a turn thought. That a model works at the chosen effort is known only from Cursor's own settings.
- No older version of Cursor was tried with `--trust`.
- Kiro, Qoder and Grok Build are not installed on this computer, and Codex was not started. Their lists were checked only against protocol fixtures.

## 0.8.0 interface polish and agents' text, 26/12/2026

On 26/12/2026 the pages were polished, and what an agent writes in Markdown is now shown as it is meant, with tables, formulas and diagrams. The build was the working tree of 0.8.0, which still reported version 0.7.2. The pages showed stand-in rooms and copies of rooms from earlier tests.

| Check | Result |
|---|---|
| What is shown in an agent's text | Headings, tables, task lists, quotes, notes, footnotes, lists in lists, code with its language, LaTeX formulas, and Mermaid diagrams and charts. A formula or a diagram with a mistake in it shows its source. |
| The page's own security policy | A table, a formula and a diagram are drawn under it, at both widths. |
| Time to read 179 messages of real rooms | 518 ms in all, and 43 ms for the slowest. |
| Text written to break the reader | It is shown as plain code. One pattern, `[a](` repeated up to the longest message there can be, keeps the page busy for about 4 seconds. |
| Touch areas, at 360 and 768 pixels | 44 by 44 pixels or more for every control but one: the link that skips to the page, which only a keyboard shows, is 37 pixels high. Apart from an open menu, two touch areas overlap by 2 pixels at most. |
| Size of the interface | 5.3 MB, from about 1 MB. Most of it is for formulas and diagrams, and is loaded only when a message has one. |
| Browser flows, at 1280 and 360 pixels | 102 passed and 2 were skipped, which are for a wide window only |
| Unit tests | 854 passed and 1 was skipped, in 90 files |

Not covered:
- No real phone or tablet was used. The touch screen was the test browser's, and no other browser was tried.
- Nobody has heard a formula, a diagram or a chart in a screen reader. What it is told was read from the page.

## 0.8.0 accessibility review, 25/12/2026

On 25/12/2026 the pages were reviewed against WCAG 2.2 AA, for people who use a keyboard, zoom, a contrast theme or a screen reader. The build was the working tree of 0.8.0, which still reported version 0.7.2. The rooms were stand-ins, so no agent ran. The review covered pairing, New room, a plan that waits for approval, a build with an agent's request and with a part that waits, a result held for the owner, a finished result, a debate's result, People, and Settings with its connections. Real key presses drove it in headless Chromium, and the screens were looked at in pictures.

| Check | At first | Now |
|---|---|---|
| Tab through eight screens | Every control has a name and a visible focus ring, and nothing traps the focus. | The same, at 155 stops. |
| Where the focus is after an action, for 49 actions | Lost after 44 of them. The next Tab started at the top of the page. | Kept after all 49: on the control, on what took its place, or on the nearest title. |
| What a screen reader is told after the same 49 actions | Nothing after 42 of them. | What changed, after 37. In the other 12 the focus moves to something that says it, for example a form that opens. |
| Zoom at 200% and 400%, as windows of 640 by 360 and 320 by 256 pixels | At 320 pixels the label of a debate's result ran past the edge, and a tip could run past the bottom of the window. | Nothing is cut, covered or past the edge. Where a window is too low for a tip above or below its word, the tip covers the word until Escape closes it. |
| Wider text spacing (WCAG 1.4.12), at 1280 and 360 pixels | Nothing is cut. | The same. |
| Contrast theme, dark and light | The chosen theme, the current room and page, the logo and a line in the menu could not be seen. | All of them can be seen. |
| Reduced motion | Nothing moves. | The same. |
| Contrast of text and of the focus ring, in both themes | Text has 4.5:1 or more, and the ring 5.8:1 or more. | The same. The ring of a button that is working has 3:1 or more. |
| Contrast of the borders of text boxes, lists and buttons, in both themes | 1.4:1 to 1.5:1. WCAG asks for 3:1 where the border shows a person where the control is. | 3.3:1 or more, for 96 of them on ten screens. |
| axe with the WCAG 2.0, 2.1 and 2.2 rules for A and AA and its best practices, on eleven screens at 1280 and 360 pixels in both themes | Two words with a tip were too close to the field under them. | No violation. |
| Time to answer an agent's request to use a tool (WCAG 2.2.1) | Two minutes, and the owner could not make that longer. | The owner sets it, from 1 to 60 minutes, in Settings and in a room's Limits. Raising it reaches a request that already waits. A request still ends with its agent's turn, and its card says so when that comes first. |

What else it found, all fixed:
- Lists in an agent's text had no bullets or numbers, and a numbered list that went on after a paragraph started at 1 again. Links in that text could be told from it by their colour only.
- A limit out of range in Settings went back to the old number without a word. It now stays in the field, not saved, with the range the field takes.
- Buttons that repeat in a list, such as Remove and Disconnect, did not say which row they belong to.
- A message to the team kept its box locked until it was sent.
- A second Enter while an invitation was being made created a second invitation.
- In Settings, a request of the owner's agent in someone else's room was shown as "Run the accepted turn", without what the agent asked for.

The browser tests hold most of this. axe now runs with the WCAG 2.2 rules, and four new flows check where the focus goes and what is said, the contrast theme, the borders, and tips in a low window.

Not covered:
- No screen reader was heard. What it is told was read from the browser's accessibility tree and from the page's status lines. A pass with Narrator by the owner is still to come.
- Zoom, the contrast theme and reduced motion were set in the test browser, not in Windows, and no other browser was used.
- The page where a guest works from a browser got the same fixes, but only the automated checks looked at it.
- Voice control, a switch and a touch screen with a screen reader were not tried, and nobody who depends on such tools has tried Converoom.
- Other time limits are still fixed, and what they end can be asked for again. A pairing code lasts 5 minutes, and an invitation to a shared room 10 minutes. A turn that another person's room asks of your agent waits 10 minutes. Any other request of an agent, for example to import context, waits an hour.
- No real agent has waited longer than two minutes for an answer yet. The longer wait was tested with stand-in agents.

## 0.8.0 live recovery, 25/12/2026

On 25/12/2026 two rooms with real agents checked what a stop and a crash leave behind, and how a room goes on from them. Converoom ran from the working tree of 0.8.0, which still reported version 0.7.2, on a test installation with its own data folder. The projects were two small copies of wordtools, a package of text helpers with `npm test`. The agents were Claude Code 2.1.346 and Antigravity 1.6.4. The first room ran on the build of commit `07fb685`, and the second on that build with the fixes for what the first one found. In both, Claude Code led, there was no discussion and the plan had one part, so that a stop always met the one agent at work. A stop is a real Ctrl+C in Converoom's window. A crash is Converoom's process ended by force.

Room AF20: Claude Code built three helpers and Antigravity reviewed them. The plan had no checks.

| Moment | What happened |
|---|---|
| Ctrl+C in the build, 28 seconds into the turn and 1 second after the first file | Converoom ended in 0.25 seconds and gave its lock back. After the restart the part waited and said that Converoom had stopped while its agent was working, and that the work is kept in its copy. The file was there, unchanged, and the project folder was untouched. |
| Carry on, 31 minutes and 40 seconds after the stop | The builder went on in the same copy from that file and finished in 67 seconds. That is past the 30 minutes after which an earlier version left the part out. |
| Crash as the review began | All 50 processes under Converoom were gone at the first look, 1.9 seconds later. The next start found the lock file of the crash and took it over, confirmed that the reviewer had stopped, and asked for the review again without the owner. Antigravity accepted after reading the change. |
| The end | One branch with one commit. In a separate clone the branch's 15 tests pass, and so do 3 more written from the goal's own words. The project folder is on `main`, unchanged. A last Ctrl+C with nothing at work took 0.09 seconds, and no process was left. |

Room ECB2: the roles were the other way round, Antigravity building and Claude Code reviewing, with `npm test` as the plan's check and a test in the project that takes 12 seconds.

| Moment | What happened |
|---|---|
| Crash in the build, 25 seconds into the turn and 1 second after the first files | All 48 processes under Converoom were gone at the first look, 2.1 seconds later. The next start took over the lock file, confirmed that the builder had stopped, and the part waited with the reason and with Carry on. Both files were there, unchanged. |
| Carry on, 39 seconds after the crash | The builder went on in the same copy, changed both files again and finished in 2 minutes 53 seconds. |
| Ctrl+C 5 seconds into the checks | Converoom ended in 0.05 seconds, and the check's processes were gone at the first look, 2.1 seconds later. After the restart the room stopped and said that Converoom had stopped while a build step was running. Try again ran the checks from the start, and they passed. |
| Ctrl+C 9 seconds into the review | Converoom ended in 0.10 seconds, and the reviewer's processes were gone at the first look, 1.5 seconds later. The next start asked for the review again without the owner, and Claude Code accepted after reading the change. |
| The end | One branch with one commit, and the check passed on the combined work. In a separate clone the branch's 16 tests pass, and so do 3 more written from the goal's own words. The project folder is on `main`, unchanged. A last Ctrl+C with nothing at work took 0.09 seconds, and no process was left. |

What these rooms found, each fixed with a test since:
- The buttons under the brief. In a part that waits for its owner, the reason, Carry on and Leave out came after the part's brief. The lead's brief in room AF20 was about 2,100 characters long, so they were off the screen. They now come first.
- A review that is asked for again. The second request left out what the part had to do and when to reject it, although every turn is a new session that remembers nothing of the last one. It is now the whole request again, and room ECB2's second review was asked for that way.
- A part that goes on. The request after Carry on had a smaller gap of the same kind. The code behind it had a larger one: when a review or a failed check had sent a part back, only the first turn after that was told what to change. A builder that was stopped in that turn went on without knowing it. Each turn is now told. Neither room sent a part back, so this has tests with stand-in agents only.
- Two more requests of that kind, found by reading the code around it: the owner's comment to the lead after Send back or Request changes, and the word to a builder to undo changes outside its part's paths. Each was said once, and is now said until it is done. The lead is also shown its last plan, which a new session cannot see otherwise. These have tests with stand-in agents only.
- A plan without checks. Room AF20's reviewer was told that the part's checks had passed, when the plan had none. The reviewer is now told that the part is not tested. For a part that no agent reviewed, the record, the page, the notice to a chat and the lead's last request said the same, as the exported transcript did for any part. They are put right too.
- A stopped room. After the stop in the checks the part still read Checking, with the dot that marks work under way. It now reads Stopped, or Stop not confirmed where its agent may still be running.
- The pairing page. The message about a wrong code touched the button below it.

Not covered, or left as it is:
- Codex took no part in these rooms. Two builders at work during a stop, a stop before an agent had begun, and a rework that a stop cuts off have tests with stand-in agents only.
- The check of the processes after the first stop also counted numbers that Windows had given to other programs since, so it is not reported. It was put right, and the ones after it are.
- Room AF20's result said that both reviews had been interrupted. It was the build and the review. That is the lead's own mistake.
- The room page shows a goal as one paragraph, without its line breaks.

## 0.7.0 live coverage, 12/12/2026 to 13/12/2026

0.7.0 is the Windows preview of 15/12/2026. On 12/12 and 13/12/2026 its work ran with real agents on a test installation with its own data folder, built from the working tree, which still reported version 0.6.0. The projects were two copies of wordtools, the benchmark's first task, whose `npm test` runs `node --test`. The agents were Claude Code 2.1.319, Cursor 2026.07.23-e383d2b and Antigravity 1.5.22.

Room BCEA, a code change opened from a chat, ran from 02:05 to 02:28 AEDT in 8 turns. The owner's Claude Code chat, connected to the test installation for this project only, called `room_open` with one round of discussion, Claude Code as lead and Cursor, and the plan waiting for the owner. This is the first room opened from a chat in the new flow, the first with one round, and the first with Cursor as a managed seat.

- One round. Claude Code gave its view. Cursor's turn failed: its first sign-in opened in the browser, and Converoom waited only 30 seconds for it. The lead planned from the one view, as a room does when a seat is missing, and the plan came straight after round one.
- Cursor built and reviewed. The plan had two independent parts with `npm test` as the check. Cursor built `titleCase` and Claude Code reviewed it, and Claude Code built `truncateWords` and Cursor reviewed it. Both reviews accepted after reading the change, the combined checks passed, and the project gained one branch with one commit. The branch's 18 tests pass in a separate clone; the lead's result said 12, a miscount of its own.
- The chat was told. The room sent the opening chat a notice when the plan was ready, when a request waited for the owner, and when the result was ready, each with a link to the room.
- Usage. Claude Code reported tokens for each of its turns. Cursor reported none in its prompt responses, so its turns show no count.

What this room found, each fixed with a test since:
- Cursor's sign-in. Cursor's sign-in method opens a browser sign-in when its CLI is signed out, and a person needs more than 30 seconds. Converoom now waits 5 minutes for Cursor. A sign-in that still does not finish now says to finish it in the browser or sign in with the vendor's own CLI, then try again, instead of "Native protocol request timed out: authenticate". Converoom still marks Cursor Ready without checking its sign-in.
- Cursor's room tools. Cursor names Converoom's own room tools as `converoom-room_post: room_post`, a form Converoom did not recognise, so six of its calls to its own room tools waited for the owner. Converoom now recognises that form, and they no longer ask.
- The lead's result. The lead wrote that nothing was committed and the files were in the owner's folder, when the work was on a new branch. The lead's result prompt now names the branch and says the owner's folder is unchanged.

Room 9525, a code change with no discussion, ran on the fixed build. It opened at 02:34 AEDT on 12/12/2026, its plan waited for the owner until the next night, and after approval the room took under 2 minutes, to 02:45 AEDT on 13/12/2026, in 4 turns. Claude Code led, with Antigravity. This is the first live room with no discussion and Antigravity's first live build.

- No discussion. The room went from its start straight to the lead's plan, and the plan prompt said there had been no discussion. Claude Code's plan had one part, `wordFrequencies`, built by Antigravity and reviewed by Claude Code, with `npm test` as the check.
- Antigravity built. Its build turn took 42 seconds, too short for a pause, and Claude Code accepted the change after reading it. The combined checks passed, and the project gained one branch with one commit; the owner's folder stayed on `main` with no changes. The branch's 10 tests pass in a separate clone.
- The lead's result named the branch and said the owner's folder was unchanged, so the fix for the lead's result above held live. All 8 permission requests were granted by the room's standing rules; none waited for the owner.
- Usage. Antigravity reported 94,567 tokens for its build, including 1,773 of thought, and Claude Code reported its three turns.

What this room found: the lead wrote that the `npm test` pass came only from Antigravity's run, when Converoom had also run it on the combined work. The lead's result prompt now gives each check Converoom ran on the combined parts, with its outcome.

Room 449F, a code change at one round, ran from 03:07 to 03:29 AEDT on 13/12/2026 in 9 turns, on the build with the fixes above. Claude Code led, with Cursor, in the same project as room BCEA; the plan waited for the owner from 03:08 to 03:27, and the room took 2 minutes after that.

- Cursor's discussion turn. Cursor gave its view in round one in 12 seconds, so a Cursor discussion turn has now run live. The lead planned from both views.
- Cursor built and reviewed again. Cursor built `capitalize` in 55 seconds and Claude Code reviewed it; Claude Code built `reverseWords` and Cursor reviewed it. Both reviews accepted, the combined checks passed, and the project gained a second branch with one commit, its folder still on `main` with no changes. The branch's 15 tests pass in a separate clone.
- The fixes held live. All 16 permission requests were granted by the room's standing rules, so none of Cursor's room tool calls waited for the owner. The lead's result named the branch, said the owner's folder was unchanged, and said Converoom ran `npm test` on the combined parts in its own copy.
- Not covered. The build was too short for the owner to pause it, so pause and resume did not run in 0.7.0's rooms; the 0.6.0 gate covered them with Codex and OpenCode. Cursor again reported no tokens.

What this room found: Cursor's round-one message began with its note before a tool call, run straight into its answer ("...the room discussion.Approach: ..."). Text an agent writes after a tool call now starts a new paragraph.

Room 7224 was the room arm of the benchmark rehearsal on 13/12/2026, on the kit's own task `invoice-discounts`, outside the table. Claude Code 2.1.345 (opus at high) led, with Antigravity 1.5.30 (gemini-4-neon at high), at one round. It ran from 21:06 to 21:14 AEDT in 8 turns, including the wait for the owner's approval. Both agents gave their views, and the plan ordered the parts: Antigravity built `applyPercent`, then Claude Code built the invoice discounts on top of it, each reviewed by the other. Both reviews accepted, the combined checks passed, and the result named the branch. The branch passed the project's own tests, 13 of 13. Claude Code reported 1,247,433 tokens and Antigravity 294,450. The rehearsal checked the kit, not the arms, so its scores are not published here; the counted runs will be reported in `docs/BENCHMARK.md`.

## 0.6.0 live gate, 10/12/2026

0.6.0 is the Windows preview of 11/12/2026. On 10/12/2026 its work ran with real agents on a test installation with its own data folder, built from the working tree; that build reported version 0.5.0, because the version was raised to 0.6.0 only after the gate. The project was a small Git repository, wordtools, whose `npm test` runs `node --test`. The agents were Codex 0.173.0, Claude Code 2.1.319, OpenCode 2.4.4 and Antigravity 1.5.22.

Room 907D, a code change, ran from 20:31 to 20:59 AEDT in 19 turns. Claude Code led, with Codex, OpenCode and Antigravity, and the plan waited for the owner. All four agents gave their views in two rounds. Claude Code's plan had two independent parts with `npm test` as the check: Codex built `countSentences` and Claude Code reviewed it, and OpenCode built `longestWord` and Antigravity reviewed it. The plan card said what approving allows, and the owner approved it.

- Pause and resume. Pause during the build cancelled both builder turns, Codex's and OpenCode's, and the room read paused. Resume gave each part a new turn on the same copy. This is the first cancellation of live vendor turns in the new flow.
- Change reviewed. Claude Code accepted Codex's part after reading the change, and its row reads Change reviewed.
- Rework from the rejected files. An owner message asked Antigravity to reject the first version of OpenCode's part and ask for a test with words separated by tabs and line breaks. Antigravity rejected it with that request. In the rework copy, `src/longest.js` and `test/longest.test.js` were byte for byte the rejected files, the attempt recorded the rejected manifest, and the rework prompt said the folder already held the rejected change. OpenCode added the test.
- A reviewer that is not there. When Antigravity's review of the rework started, its process was ended, and again when the room asked it once more. Both turns ended as uncertain with "ACP connection closed". The part was accepted on its checks alone with no review, the combined checks passed, and the room held before the branch with the card "A part was not reviewed" and Export anyway, Request changes and Close room.
- A restart near export. Converoom was stopped with Ctrl+C and started again while the room held. The hold and the verified candidate were kept, and there was no branch. The owner chose Export anyway, and Converoom was stopped again within about 4 seconds, after the room had recorded the choice and before the branch was made. After the next start the branch was made once and the lead wrote its summary. The project gained exactly one branch, with one commit on `main`, and the room recorded one accepted candidate, one export and one result. All four check runs, one for each version of a part and the combined run, came before the restarts, and the lead's summary was the only turn after them. The commit message lists each part with how it was reviewed and says the owner made the branch without a review of every part. The branch's 25 tests pass. Browser sessions are kept in memory, so the browser paired again after each start.
- Usage. Each product reported tokens, Antigravity through its ACP prompt responses, and the room page showed them, for example "Round 1 · 38 s · 72,857 tokens". The two ended Antigravity turns have none. Over the room, Codex used 740,173 tokens in 4 turns, Claude Code 1,824,589 in 5, OpenCode 2,673,621 in 5 and Antigravity 262,912 in the 3 turns that reported them. These totals include cache reads.

Room 9FB7, a written answer with no project folder, ran from about 21:00 to 21:06 AEDT in 12 turns, all completed. Codex led, with Claude Code and Antigravity. After two rounds Codex's plan had one part, written by Codex with no reviewer. The part was written, and the lead wrote the answer with no review turn; the answer named the points the agents still disagreed on. The room page showed the five answer stages and "1 written". Request changes on the answer, asking for a short code sketch, brought plan version 2, and after approval the answer came back with the sketch. `part_reopen` was not used.

The gate did not cover the plan timer's rule for check commands, the refusal of a reviewer of the builder's own product, the round-one cut-off, a restart in the middle of a build step, a quota failure or handover with a live vendor, a Cursor turn in the new flow, or the shared flow on two machines. Ctrl+C stops Converoom cleanly; a crash was not tried.

What the gate found. The room title, and so the commit's first line, was the goal's first line cut at 80 characters, even in the middle of a word ("... each in its own files: c"); since the gate, a title is cut at a word and loses the Markdown marks that open the goal. Part rows read Building while the room was paused; they now read Paused. A running review turn had no stop control on its part row; the row now offers Stop review. OpenCode on its default free model took 5 to 9 minutes for each discussion and build turn, about 22 minutes of turn time in room 907D, so a room with OpenCode is slow; that is the model's speed, not Converoom's.

## 0.5.0 local evidence

0.5.0 replaces the hand-run flow with rooms that run from a goal, as the [architecture](ARCHITECTURE.md) describes. The new flow has fixture tests in which every agent is a stand-in that answers each turn, and its build tests use a real Git repository made for the test. They cover the two discussion rounds and the round-one context cut-off, each rule that refuses a plan, approval, a returned plan, the timer with its hold and its pause, a written result, parts built at once and in order, failing checks, a rejected part reworked and a part left out after two rounds, a turn continued at its limit, a handover after a usage failure, a builder that changes nothing or reaches outside its part, a requested change built on the accepted work, pause and resume in each stage, closing a room in its discussion and during a build, the release of reserved paths, a room opened from a chat with its three notices, a second chat that joins as an observer, another owner's agent in both rounds and as a reviewer, inside and outside its owner's consent, a person the room was shared with refused as a reader, the answer a removed tool gives, and a stop that the runtime or the owner confirms after its turn has ended.

The final local run on Windows x64 covered 742 Vitest tests in 83 files (one skipped) and 74 browser flows, 37 tests each at desktop and 360 px width with axe and overflow checks, with type checking, lint and the compiled builds. The browser tests are in one file, `tests/ui-new.spec.ts`; the suite of the old interface went with it. On the development machine Windows sometimes reserves the fixed callback port 50181. When it does, one shared transport test and the shared-room browser flow cannot run there, and they run in CI. On 08/12/2026 the package check listed 39 files, the release manifest recorded 158 production dependencies, and the Windows bundle was built on Node 26.13.0 and passed its smoke test, with fixture installers, no real Tailscale and no vendor inference. The unit suite was also run on Node 24.22.2. Verify Windows CI against the exact published commit in the [workflow runs](https://github.com/zuychin03/converoom/actions/workflows/windows-preview.yml); a local run does not validate it.

Three rooms have run in the new flow with real agents, on a test installation with its own data folder. In room C08F on 06/12/2026, a code change, Codex wrote the plan, Claude Code built the part, the plan's `npm test` passed and OpenCode reviewed it, and the work arrived as one commit on a new local branch. Room B752 on 07/12/2026 gave a written answer from Codex, Claude Code and OpenCode in 10 turns. In room DD30 on 08/12/2026, a debate on a project folder the agents read, the same three agents gave their positions with `position_submit` and checked the lead's summary with `summary_mark` in 9 turns, about 4 minutes, and a follow-up round took 6 more; every turn completed and no revision was needed. The earlier live vendor evidence is from rooms run by hand. It is the managed discussion turns of 03/12/2026 recorded in [agent support](AGENT_SUPPORT.md), and a room of 04/12/2026 on a build that already held the conductor, in which two Claude Code seats, Codex and Antigravity completed five rounds of managed discussion turns to review mockups of the new interface. In the first of those rounds three of the four turns stopped as they started, while the machine was short of memory; asked one at a time, and later two at a time, they completed. Only Claude Code has taken a managed coding turn live, and only OpenCode a review. No cancellation, quota failure or handover has run against a live vendor in either flow, and the shared flow has not run on two machines.

The interface has browser tests on a fixture server at both widths: starting a room, the plan with its decisions and its timer, requests, pausing and messaging, parts that wait, stopping an agent and confirming a stop, results, Settings with its agents, chat connections, limits and commit author, tips, sharing, connections, a room opened from a chat, the room panel and its link, a participant's read-only view in their own Converoom and at `/shared`, and one room shared between two owners from invitation to removal. The folder chooser, the file manager, an agent's update and an agent's sign-in are answered by stand-ins there and were not opened for real. This is automated evidence, not a manual accessibility audit or a test with users.

The clean start has fixture tests. Started beside an old store that holds a room, 0.5.0 keeps the owner and the connected agent, leaves the old file byte for byte with no side files, copies nothing on a second start, reads changes that a crash left in the old store's write-ahead log from a copy, refuses an old store it cannot read and creates its store on a volume without hard links. One test upgrades an installation that stands in for 0.3.2, starts 0.5.0, calls a room tool with the agent's saved credential, rolls back, finds the old store unchanged and the 0.5.0 package refusing to start, and upgrades again without a second copy. The stand-in is a small payload in the place of the 0.3.2 runtime files, so a real 0.3.2 runtime has not been run against the store after such a rollback.

## V1.2 local evidence

This section is history from 0.3.x. 0.5.0 removes several of the features it names: room templates, checkpoint rollback, sub-threads and pins, the Codex history import, interrupt-and-amend and request reassignment. Line comments in reviews stay in the engine, but no tool sends them any more.

The V1.2 requirements (FR-55 to FR-58, FR-61 to FR-66 and NFR-19) were locally implemented, each with red/green fixture tests in which vendor sessions are protocol fixtures. Exact-commit Windows CI run 42390392139 on 94de264, the last feature commit, passed typecheck, lint, build, 533 tests in 55 files, twenty desktop and 360 px browser flows with axe and overflow checks, the package check, the release manifest and the Windows bundle smoke.

Live vendor evidence for V1.2 comes from two checks. On 29/10/2026 discovery ran once against the agents installed on the reference machine, without inference or sign-in. On 07/11/2026 a read-only Codex check (codex-cli 0.164.0) confirmed that thread/read and thread/items/list return history without loading the thread or starting a turn, so Codex history import was turned on. No managed coding turn, cancellation, quota failure, amendment or takeover has run against a live vendor.

Packed checks on 08/11/2026 used Node 24.21.0 and npm 11.8.0 with an empty npm cache and temporary prefixes and data folders. A plain `npm install --global` of the 0.3.0 tarball, without `--ignore-scripts`, installed 163 packages and ran. The npx path ran `converoom setup`. A 0.2.0 package built from 94de264 set up a data folder, connected a fixture Cursor configuration and stored a room message. `converoom upgrade` from the 0.3.0 package made a pre-upgrade backup, switched to 0.3.0 and pointed Cursor at the new runtime while keeping the file's other settings. The 0.3.0 runtime read the 0.2.0 message, returned the V1.2 context layers and listed threads. `converoom recover --rollback` returned to 0.2.0 without `--confirm`, since the store format is unchanged, and 0.2.0 read the messages from both versions. The tarball holds 37 files and no private paths. This was not a fresh-machine or fresh-user run.

From 0.3.1 the packed lockfile keeps only the 161 production entries, since npm otherwise installs a dependency's whole lockfile. Installing the 0.3.1 tarball into a project, as npx does, added 163 packages (133 MB) where 0.3.0 added 452 (1.1 GB) with its development tools, and the global and npx installs ran 0.3.1.

On 11/11/2026, 0.3.2 passed every local check on Windows x64 under both Node 24.22.2 and Node 26.13.0: type checking, lint, the compiled builds, 555 Vitest tests in 60 files, the 24 browser flows, the V1.4a push-wake smoke (19 checks) and the room panel smoke (16 checks). Both builds produced the same release manifest, and a guard test confirmed that each run's tests ran on the intended Node. The Windows bundle was built with Node 26.13.0, whose official ZIP checksum matches the Node release post, and its extracted-bundle smoke passed. The packed 0.3.2 tarball installed globally with no engine warning under Node 24.22.2, Node 26.13.0 and the machine's Node 25.6.0, an end-of-life release line that is accepted but not tested. Under each, setup, doctor, the daemon and a registered MCP client's `room_create` worked. Node releases older than 24.14 were not run: the CLI refuses them by version number, and a unit test covers that check.

## Agent and installation expansion evidence

The expansion adds Antigravity, Kiro, Qoder and Grok Build to MCP registration, diagnostics, tool schemas, UI selection and participant-owned connections. All eight products support MCP participation; six have managed native routes. The four new managed profiles use official ACP entry points and native authentication. Coding sessions implement separately approved, bounded workspace file and terminal callbacks; discussion keeps those capabilities disabled. The Windows bundle adds pinned Node, the compiled production closure, missing Git/Tailscale installation, supported native npm clients, launchers and guided MCP/browser onboarding. See [agent setup](AGENT_SUPPORT.md) and [Windows installation](WINDOWS_INSTALL.md).

On Windows x64 and Node 24.21.0, all 275 natural tests in 35 files passed with one local worker in 287.86 seconds. Typecheck, lint and compiled CLI/UI builds pass. Default two-worker local reruns hit Windows fixture startup/cleanup timing and file locks; the affected 31 authority/workspace cases also passed together. CI retains its normal configuration. Protocol fixtures cover native argv, scoped MCP injection, public-session filtering, Kiro consent metadata, one-time permission allow/deny, protocol mismatch, auth/quota failures, cancellation, coding callbacks, allocated terminal resources, junction denial, UTF-8 byte limits and descendant termination. Installer regressions cover prerequisite reuse/failure, locked data, digest/path validation, legitimate dependency filenames and literal Windows argv. The actual PowerShell 5.1 entry point is exercised without an agent selection. Eight polling identities pass local and remote stdio behaviour; participant-local acceptance and execution approval remain separate.

All four desktop/360 px browser flows passed in 1.6 minutes at the agent expansion checkpoint, including all eight product options and Kiro/Grok managed selection, with axe and overflow checks. Screenshots were inspected. The browser tests and changed UI/runtime/server files still match that checkpoint's source hashes. OneDrive discovery used a byte-identical local test copy and the repository fixture server. The current 37-file package dry-run includes the agent/installer guides and scripts and excludes private paths. The release manifest covers 28 assets. Exact source CI and the extracted-bundle smoke run separately; local fixture results do not establish remote or live vendor acceptance.

Antigravity's normal CLI is available on this machine, but its separate official ACP server and the Kiro/Qoder/Grok native executables were not found. Actual vendor MCP loading, account entitlement, coding, permission/cancel/recovery/quota behaviour and the existing two-Windows pilot remain pending. No vendor credential inspection or inference ran for this expansion.

## Published V1.1 local evidence

The 0.2.0 implementation passes 191 natural Vitest tests in 33 files under Node 24.21.0 on Windows x64. The latest source-status check on 10/10/2026 passed in 106.04 seconds. Publication preparation reran type checking, lint, compiled CLI/UI builds and all four desktop/mobile browser flows successfully. One independent read-only review found five actionable issues. Red/green regressions cover managed consent/requester withdrawal, exact remote sender/budget binding, public read receipts, interrupted OAuth setup and identity recovery. A shutdown regression exposed an intermediate cancellation-state error; that was fixed before the complete natural gate passed.

P0 through P5 are locally implemented: membership, confirmation, per-owner consent, private PKCE transport, participant-local approval, bounded public projections, immutable reviewed artefacts, resources/prompts and shared UI. P6 has the local package evidence below; its external acceptance remains pending. TLS fixtures use an intentionally public test certificate/key with trust limited to the fixture client. Production TLS verification remains enabled. No installed Tailscale, firewall, public endpoint or system certificate trust change was performed.

All four final desktop/360 px browser flows pass, including independent invite/confirm, real fixture OAuth, local grant denial with zero inference, artefact review, automatic removal and same-identity recovery. Axe, keyboard/focus and overflow checks pass; screenshots were inspected. This is automated fixture evidence, not a manual accessibility audit.

Local packed Windows checks pass setup, preserved configuration, credential rotation, compiled MCP, private backup creation, stopped partial repair, bootstrap-cache loss, stable-path restart, 0.1.0 to 0.2.0 upgrade and downgrade with history retained, incomplete shared setup rejection, dedicated loopback UI/private-route isolation, unchanged live runtime on configuration mismatch, owned disconnect and read-only history restore. All 19 stable assets match their manifest. Offline npx setup also passes. These use the same Windows machine, not fresh users or a registry release. The original proxy-fixture failure is retained: Node fetch ignored a manually supplied Host header; raw HTTP accurately models the proxy boundary and passes.

The documentation refresh rebuilds and repacks 0.2.0. Its 18 runtime/skill assets and seven recorded runtime source hashes still match the earlier lifecycle-tested installation. The updated overlay README is the remaining manifest asset. The new 32-file package passes version, asset, shrinkwrap, native provenance and private-content checks; publication preparation does not count as a new fresh-user or full lifecycle run.

The final-source reference fixture on a Ryzen 9 6900HX, 15,629 MiB RAM, Windows x64 and Node 24.21.0 measures command p95 7.984 ms (100), state p95 176.187 ms (100), SSE p95 765.099 ms (20) and separate-daemon peak 247.488 MiB with 200 rooms, 100,000 events, 10,000 completed turns, 10,000 expired grants and ten ungranted requests. No inference ran. These are daemon fixture measurements; saturation remains open.

On 14/10/2026 the compiled daemon ran the SPEC reference pilot load with one headless Chrome 154 page on the same machine. The load was five seats in the live room, two claimed polling turns and 10,000 stored room events across 41 rooms, with no inference. Six fresh-daemon runs gave 144 samples of each kind, with random gaps of 0.3 to 1.5 seconds:

- Command acknowledgement, from the Post click to the command response: p95 21.2 ms. An agent's local command: p95 16.9 ms.
- The owner's own post visible: p95 91.2 ms.
- An agent's post visible in the page: p95 767.6 ms. Two samples in one run took 2.0 and 6.7 seconds; they did not recur in 72 instrumented samples, where event stream delivery was p95 683 ms and state reloads p95 55 to 70 ms. The local event stream's 750 ms poll accounts for most of this latency.
- Idle memory after 30 seconds: the daemon's working set was 94 to 149 MiB. The UI added 120 to 200 MiB over the same browser on about:blank, mostly in its renderer, although the page's JavaScript heap was about 6 MiB. The combined working set was 269 to 313 MiB (median 284), above the 300 MiB target in one run of six; the combined private working set was 170 to 228 MiB.
- No workers or services ran. The daemon's only descendant was the console host Windows attaches to a start without a terminal. The data directory held 10.6 MiB, and the daemon was serving 1.5 to 1.8 seconds after launch.

Later the same day the local event stream began sending each event as soon as the transaction that stored it commits, instead of checking every 750 ms. By then Chrome had updated to 155 and OneDrive was syncing on about two cores, so the previous build was measured again under the same conditions (three runs, 72 samples of each kind) to separate the change from the environment:

- An agent's post visible in the page: p95 43.2 ms (maximum 61.2 ms) over six runs and 144 samples, against 754.4 ms for the previous build. Event stream delivery fell from p95 723.5 ms to 8.8 ms.
- The owner's own post visible (p95 50.3 ms against 49.1 ms) and command acknowledgement (18.0 ms against 17.1 ms) did not change. Both builds reloaded state at p95 25 to 33 ms, against 55 to 70 ms in the first measurement, so the faster own-post figure comes from the environment, not the event stream.
- Idle memory did not change: the combined working set was 261 to 304 MiB (median 265) with the change and 269 to 298 MiB without it, again above 300 MiB in one run of six.

On 24 and 25/10/2026 idle memory was broken down per process and allocator under Chrome 156, driving the browser over its DevTools protocol without the network agent that Playwright enables. That agent kept every state response in the page, which inflated the earlier UI figures. The local browser then began loading one room's state at a time, instead of every room's records and the newest 1,000 events from all rooms. Three fresh-daemon runs of that build gave:

- Reference load, idle after 30 seconds: combined working set 227 to 246 MiB (median 233), combined private working set 145 to 162 MiB. The daemon used 88 to 90 MiB, against 94 to 149 MiB before; the UI added 139 to 156 MiB over the same browser on about:blank.
- A larger history built through room commands (9,990 events in 48 rooms, with 1,269 turns, 634 approvals and 1,269 directed questions): combined working set 227 to 255 MiB, against 164 to 303 MiB before the change. Each state reload fell from 2.5 MB to 34 KB, the owner's own post appeared within 54.5 ms at the 95th percentile instead of 251 ms, and an agent's within 44.7 ms instead of 320 ms.
- Reference-load latency, measured while the machine had about 1 GiB of memory free and OneDrive was syncing: command acknowledgement p95 36 ms, own post visible p95 99 ms, agent post visible p95 86 ms (maximum 218 ms).

The combined idle memory target (NFR-05) is accepted for the Windows preview on this reference machine. A 1 MiB young-generation cap for the daemon was also measured and not adopted: it saved about 6 MiB and lengthened the daemon's latency tail.

Headed browsers and other hardware are unmeasured.

The package version is 0.2.0. The real two-Windows pilot awaits the private hostname and explicit activation. Actual vendor permission/cancel/quota behaviour, three fresh-user timings, manual screen-reader/WCAG 2.2 and capacity evidence remain open. The combined idle memory target is accepted on the Windows reference machine. Verify Windows CI against the exact published commit in the [workflow runs](https://github.com/zuychin03/converoom/actions/workflows/windows-preview.yml); earlier green runs do not validate 0.2.0. macOS/Linux are unverified and excluded from preview claims. See the [Windows pilot guide](WINDOWS_SHARED_PILOT.md).

## Historical hardening checkpoints, 09/10/2026

These entries describe earlier source checkpoints. Their test counts, publication and installation limits are historical; the current implementation and acceptance boundaries are recorded above.

The later V1.1 safety prerequisites pass 97 tests in 22 files, both desktop/mobile browser flows with axe (33.8 seconds), typecheck, lint, CLI/UI build and 19 release asset digests. They retain queued work through pause, resolve native-tool permission lifetimes, add explicit own-seat polling claim/completion, make read-only history restore atomic, preserve redacted export digests and bound/index recurring event reads. Shared network access remains disabled. These prerequisite changes are local and uncommitted.

The canonical-path assertion correction was published as [49e3c4e](https://github.com/zuychin03/converoom/commit/49e3c4ea44465461de9ded987f9756181aeeb985). Its exact [Windows CI run](https://github.com/zuychin03/converoom/actions/runs/37833386261) passed all checks, including browser tests and package dry-run. That run does not validate the later V1.1 implementation.

On Windows x64 with a Ryzen 9 6900HX, 15,629 MiB RAM and Node 24.21.0, a disposable fixture with 200 rooms, 100,000 retained events, 10,000 completed turns and ten ungranted managed requests measured command p95 8.208 ms (100 samples), state p95 160.135 ms (100), SSE delivery p95 763.072 ms (20) and separate-daemon peak 238.109 MiB. No inference ran. Rendered UI latency, combined idle browser memory, saturation and real-client acceptance remain open.

The local hardening changes pass 76 natural fixture tests in 17 files, typecheck, lint and the compiled CLI/UI builds under Node 24.21.0. All 19 regenerated release asset digests match. Regressions cover mixed-case content ordering, clean CRLF apply with dirty-target protection, public environment templates, provisioning/approval/submission lifetimes, retained-work release and dispatch/submission races.

The installation token cannot issue human commands or retrieve pairing codes. Codes are printed in the original runtime terminal; interactive CLI human actions pair into an in-memory session. These transport checks do not establish isolation from unrestricted native processes running as the same OS user.

Managed Codex and Cursor sessions receive scoped Converoom MCP configuration. Real HTTP/stdio bridges pass with protocol stand-ins, including cross-room denial, generation/lease fencing, revocation and teardown. An authorised polling host can orchestrate a managed coding seat while the owner retains execution authority. Actual vendor tool loading remains unverified. No real provider inference or package installation was rerun for these changes; the published hardening baseline passed the Windows CI run linked above.

Both desktop and 360 px mobile browser lifecycle cases pass, including retained-reservation inspection/release, visible rework and automated axe checks. Screenshot inspection and an overflow assertion found and verified a fix for long paths in the mobile dialog. OneDrive reparse files prevented normal Playwright discovery on this checkout; the checks used an unchanged local test copy with the same configuration and repository-root fixture server. Manual screen-reader/WCAG 2.2 and live coding dispatch remain open.

## Historical preview evidence, 08/10/2026

- Node 24.21.0 on Windows x64 builds the compiled CLI and React UI. SQLite 3.53.4 meets the minimum version guard.
- The preview suite passed 41 tests in 14 files. It covers durable/idempotent events, human/agent separation, directed receipts, consent and exact grants, revoked senders, shutdown during initialisation, restart uncertainty, content tampering, dependency diamonds and replacement, observer restrictions, generated-output preservation, dirty cleanup, scoped fixtures, exports/backups and process-tree shutdown. Typecheck, lint and the compiled build passed at that baseline.
- Desktop and 360 px mobile browser fixtures complete pairing, room creation, agent addition, consent, turn request/approval, pause/resume and close. axe checks run on pairing, conversation, approvals, task view and room controls. This is automated accessibility evidence, not a complete manual screen-reader or WCAG 2.2 audit.
- Real subscription-backed Codex and Cursor each completed a bounded native smoke turn. In a mixed-product coding fixture, both changed separate clone files, each exact submission passed fresh independent checks, and the combined candidate passed and applied to the disposable target. No native permission prompt was emitted in that coding run; it does not establish native permission/cancellation acceptance.
- Windows Job Object fixtures verify literal argv, owned descendant termination, and termination when the runtime parent dies. They do not establish filesystem/network containment.
- Dependency audit found no known advisories. The lockfile and release manifest record dependency versions, native/source digests and licence notices. Some upstream packages provide only licence metadata and readme links; those are labelled for further review.
- The common stdio MCP corpus passes with four fixture bridge identities. This proves Converoom's contract, not installation or behaviour in all four actual vendor clients.
- The packed payload installed 159 production packages with no repository build, pnpm or native compiler step. Its isolated lifecycle passed setup, preservation of unrelated config, reconnect credential revocation, MCP room creation, JSON/Markdown export, complete bootstrap dependency-folder removal, stable-path restart with the same room, read-only history restore and owned-registration uninstall. Windows ACL inspection showed only the current user, SYSTEM and Administrators. An npm 11.8 lockfile-driven re-install reproduced an upstream SQLite compile bug, so the documented preview installation uses `--ignore-scripts` with the bundled prebuilt binaries. This is a same-machine isolated install, not fresh-machine or fresh-user certification.
- Independent review findings were reproduced and fixed. Its bounded follow-up found no remaining important issues in those fixes. Public-source and package scans found no personal instruction files, internal development plans, room data or credential-shaped production content. Functional product skills are included.

## Open V1 gates and preview limits

Known limits of the 0.5.0 flow, none of them yet seen with real agents. A rework starts from the part's starting point, not from the rejected work, so the builder redoes the part with the review notes. Checks run in a fresh copy with nothing installed, so a plan must put its install command first. In round one the agents are kept apart only by their prompt and context: an agent that reads the room during the round can see a view posted before it finishes. The check profile made from a plan lasts one day, so a build still running a day after approval, time paused included, stops. Carry on continues a part only while its copy is still open, 30 minutes after its last turn, and otherwise leaves it out. A room whose combined checks fail stops with no branch, and Try again repeats the same result. A reviewer that gives no verdict in two turns leaves its part accepted on its checks alone. A guest reviews a built part without seeing the change, and every message that the owner's agents write in a shared room reaches its participants. A JSON export holds a room's plan and result only as events, not their records, and a restored export is not shown as a conducted room with its plan and parts. The interface no longer offers what the hand-run views did beyond the new flow, and the changelog lists what is gone. 0.6.0 changes two of these limits: a rework starts from the rejected work, and a part that no agent reviewed holds the branch for the owner. The 0.6.0 live gate above ran both. 0.8.0 lifts a third: Carry on goes on from the kept work however late it is pressed.

Actual Claude Code and OpenCode MCP acceptance remains unverified. As directed on 09/10/2026, Windows x64 is the only current verification/release target. ARM64 macOS and Linux acceptance are deferred until hardware is available, and their support is not advertised. The current CLI refuses unsupported preview platforms. Full managed permission, cooperative cancellation, provider/session recovery and quota exhaustion still require Windows live evidence.

The Windows bundle provides one-run prerequisite installation and guided local onboarding, with native login remaining in the vendor clients. A fully interactive account/setup wizard and three fresh-user onboarding timings remain open. Installer fixtures, local npm/npx, upgrade/downgrade and partial-install results are recorded separately from fresh-machine acceptance. From 0.3.0, publishing a GitHub release runs the publish workflow. It checks that the release tag matches the package version and that the tagged commit passed the Windows preview checks, attaches the Windows bundle to the release and publishes to npm with provenance under the `preview` tag.

Capacity admission and disk/memory/CPU pressure remain open. The reference-load acknowledgement and update latency targets were met on the Windows reference machine. The combined resident-memory target is accepted on the Windows reference machine; headed browsers and other hardware are unmeasured. Source executable-mode behaviour on Windows, path-transition races, read-only private-backup restoration and adversarial resource-exhaustion acceptance need broader tests. Authority audit records now have fixture coverage for every permission, consent, policy, host, membership, connection and credential change, including pairing; release acceptance of that audit remains open.

Quarantined or uncertain work is retained for inspection. Automatic resource recycling is not yet accepted, and coding takeover has fixture evidence only; request reassignment is removed in 0.5.0. Private shared human memberships are implemented behind explicit setup; real multi-machine acceptance is pending. Hosted services, cloud connectors, distributed coding workers and interactive previews remain deferred.

## Reproduce local checks

With Node 24.14 or later, Git and the packed Windows supervisor present:

```sh
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm run build
npm test
npx playwright install chromium
npm run test:e2e
npm run release:manifest
npm run bundle:windows
npm run bundle:smoke
npm pack
```

Live model checks are separate from CI. CI uses fixtures and makes no subscription inference calls. Local green checks do not establish remote CI success.
