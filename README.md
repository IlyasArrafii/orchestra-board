# Orchestra Board

A Linear-style board for agent teams in [Orca](https://www.onorca.dev). Plan the work with an agent in a session, and the tasks it writes become cards: Jev picks the worker for each, and the board starts it. Or write a task yourself and drag it to In Progress. When the worker reports, the board starts a reviewer, and you decide when the work is done.

- **Sessions:** start an agent from the board to brainstorm with you; the tasks you agree on come back as cards (see [Tasks from agents](#tasks-from-agents)).
- **Board:** Backlog, In Progress, Under Review and Done, with drag and drop.
- **Flow:** a canvas with one lane per agent, time from left to right, and dependency arrows.
- **Card details:** the brief as the ticket body, then three tabs: **Report** (every round of work with its report, its commits on the task branch and the files they changed; **View changes** under the latest round shows the task's whole change against its base as a pull request does: the totals, one toolbar row with a file filter (its × or Escape clears it), Expand all / Collapse all and the Split / Unified switch, and each file's diff split or unified, with line numbers, changed words, syntax colors and folded unchanged lines that expand; after the branch is merged and deleted it reads the change from the merge commit), **Reviewer** (every review round with its verdict; Open review shows the whole review) and **History** (every step with its time and who did it), plus status, assignee, priority, reviewer, branch and **Linked work tasks** in the side panel: the cards it is blocked by (those it still waits for first) and the cards it blocks, each with its status and assignee, a click away.
- **Agents started from the board:** every start (a task, a review, Start session, the orchestra-board command) runs on the CLI, model and effort set for the agent in Settings → Agents, and a change there applies to the next start. Report and Reviewer show what each round ran with ("Round 2 · Agent A · <model> · <effort>").
- **Jev decisions (optional):** [TypeSafe](https://typesafe.ai)'s Jev picks the best agent for a task, rates how well every agent fits, and picks a reviewer who is not the implementer.
- **Settings:** agents (CLI, model and effort detected from Orca), roles, teams, prompts, the Jev key and automation switches.

To follow one task from writing it to its merge, read [How the board works](#how-the-board-works).

Status: early (0.4.0). Built and tested on Windows with Orca 1.4.

Known limit: Report reads a round's commits from the task branch (`git log --numstat` since the branch left its base) and gives each commit to the round that was running at its commit time. A rebase rewrites those times, so after one, every rebased commit shows under the latest round. The board's own workflow never rebases a task branch.

## How the board works

This is the whole path of one task, from writing it to merging it and cleaning up. It uses one example team: **Agent A** does the task, **Agent B** reviews it, **Agent C** is another teammate, the **lead agent** plans with you (when the team has one), and **you** are the person. The names stand for whatever agents your own team has: each agent's prompt says who it is, and the board decides how the team works together.

**Who does what**

- **The board** is the only coordinator. It starts every agent, writes the spec each one works from, and keeps each card's context: its rounds, reports, reviews and history.
- **Agent sessions** (your chat with an agent, such as `orchestra-board agent <name>`) never coordinate workers themselves: they never run `orca orchestration worker-start`, `ask`, `reply` or `check` for board tasks. They assign, start and review through the `orchestra-board` commands, which hand each request to the board, and read what happened with `orchestra-board tasks`. So Orca never types its orchestration messages into your chat. A worker on a dispatched task is not a session: it asks and consults with `orca orchestration ask`, as its spec says.
- **Jev**, when it is the picker, picks the worker and the reviewer for a task by how well each agent's prompt fits it.
- **The agents** are your team's own (Agent A, Agent B, Agent C), each with its prompt.
- **A lead agent** (optional) plans the work with you in a session and writes the tasks, naming who does each and who reviews it.
- **You** make the final call on every card.

```
  a file in inbox/        New task        orchestra-board task
          └──────────────────┼──────────────────┘
                             ▼
                          Backlog        waits for an assignee, or for its Depends on
                             │           a clear pick, Start, orchestra-board start, or a drag to In Progress
                             ▼
                        In Progress      Agent A works in the task's own worktree
                             │           Agent A reports
                             ▼
                        Under Review     Agent B reviews it, read-only
                             │
          ┌──────────────────┼──────────────────────┬────────────────────┐
          │                  │                      │                    │
  you: Changes requested   you: Approve & merge   you: Approved      a git merge made
  (or the board, for its     (checks, then          or Closed         outside the board
   automatic rounds: back    git merge --no-ff)       │                    │
   to In Progress, Agent A   │   a conflict: Resolve  │                    │
   in its open session)      │   conflicts, then      │                    │
                             │   Approve & merge      │                    │
                             ▼                        ▼                    ▼
                           Merged ──────────────▶ Done ◀────────────── Merged
                                                    │
                                                    ▼
                                                 Cleanup   Merged: sessions closed, worktree and branch removed
```

1. **Write a task.** An agent writes one file per task to `inbox/` (for example the lead agent in a session with you), or you type `orchestra-board task <title>` into a CLI agent, which writes that file for you. Before it writes, the agent looks up whatever the repository or the board can answer, then asks you the rest in rounds: each round holds only the questions whose prerequisites are settled, numbered, each with its recommended answer, and it asks until nothing in the brief is assumed. The board's own brief has a Goal, a Context with the current behaviour and a **Decisions taken** list (each decision with its reason), a Scope with the desired behaviour, an **Out of scope** list and acceptance criteria that can each be checked on their own; a team's own `templates/task-brief.md` keeps its own sections, and the agent puts each decision under **Decisions taken** when the template has that list, else in the brief's context. Either way the brief describes behaviour and interfaces and names files by their path from the repository root, never by line numbers. So when Agent A starts, your answers are in its spec. The board imports each file, writes its spec in `tasks/` and shows it as a card. You can also write one yourself with **New task**, which starts from the team's `templates/task-brief.md` or, without one, from the same brief. See [Tasks from agents](#tasks-from-agents).
   - **Each agent keeps track of its own work.** `orchestra-board agent <name>` (Agent A, say) opens by listing Agent A's open cards from `orchestra-board tasks`: cards assigned to Agent A and not started, cards whose changes were requested, and reviews Agent A owes. It says which need Agent A now, or that there are none, and checks again before the session ends. Both run `tasks.ps1`, which the board writes to the team folder: it reads the board from `board.ps1 -Json`, leaves out Done cards, consults and review tasks (a review shows on the card it reviews), and prints one short line per open card (column, assignee, label, title, spec file, and the reviewer when there is one), or "No open cards.". With `-Agent agent-a` it keeps the cards Agent A does and the ones it reviews. `orchestra-board tasks` alone lists every open card. The whole board as JSON runs to about a megabyte, more than a CLI shows, so no command reads it raw.
2. **Who works on it, and when it starts.** The team's picker chooses the worker: Jev by fit, the lead agent through the task's `**Assignee:**` line, or you. With Jev or you as the picker, an Assignee line is only a suggestion. A task from `inbox/` with a clear pick starts at once; a task with a `**Depends on:**` line starts by itself once that task is Done. Any other card waits in Backlog until you press **Start** in its details or drag it to In Progress. Each start of a worker, a review or a consult keeps who was picked and how, with its round, in the card's history file, `state/history/<spec>.json`: Jev with its pick's probability and the probability its Noul gives that anyone fits, the spec's Assignee or Reviewer line, you (Assign, Start with an agent, New task, or `orchestra-board`), or a fallback such as the best fit. A pick made at an assign waits there until the start. The label comes from the decision the board made: a reviewer the board took as the best fit reads "the best fit", even when Jev's own pick, under its bar, was the same agent. A later start of the card's agent (a rework, a Retry) was not picked again, and reads "the card's assignee"; the first start keeps how Agent A was picked. The History tab shows it next to who did the step: "Started · Agent A · Jev 0.91, anyone fits 0.95", "Started (round 2) · Agent A · the card's assignee", "Review started · Agent B · Reviewer line", "Consulted Agent C · chosen by you". See [Who picks the agents](#who-picks-the-agents).
   - **From any CLI.** `orchestra-board assign <task> <agent>` and `orchestra-board start <task> [agent]`, typed into a CLI agent in the repository, do what Assign and Start in a card's details do; `<task>` is the card's title or its spec file. The command runs `request.ps1`, which writes one request to the team folder's `requests/` (`{ "action", "task", "agent" }`). The board claims it (moves it to `requests/processing/`), runs it through the same card queue and lock as its buttons, so it refuses what the buttons refuse, and writes the outcome to `requests/done/` (`{ "ok", "message" }`); the command waits up to 60 seconds and prints that message. When no outcome comes by then, the command removes its request if the board has not claimed it yet (the board is not running in Orca), so it never runs later, unasked, and says nothing changed; when the board has claimed it, the command says it is still working on it. An assign on a card that waits for its `**Depends on:**` says the card starts by itself once that task is Done. An unknown task or agent is refused with the reason. A request the board was running when it restarted is marked interrupted in `requests/done/` and never run again, since it may have started Agent A already.
3. **Where it runs.** By default each task gets a branch `orchestra/<spec name>` and an Orca worktree of its own, made from the branch the team's checkout is on; its review and any rework run there too. A team or a task can choose the current checkout instead. See [Where tasks run](#where-tasks-run).
4. **Agent A works.** The board starts Agent A in a session of its own, on the CLI, model and effort set for it in Settings. When Agent A asks a question, you get a notice and the board replies. When Agent A's process dies without a report, the card reads "Worker stopped" and **Retry** starts it again; a session that was stopped reads "Failed: needs a look". See [The board's own terminal and Run](#the-boards-own-terminal-and-run).
   - **Consulting a teammate.** Agent A's spec has a **Consults and commits** section, written at its first start (a spec started before the board wrote it gets it at its next rework, or as that rework's dispatch note when writing it would unlink an earlier round from the card). When the spec leaves a design decision open, Agent A consults before it decides, instead of leaving the decision for the review. It runs `orca orchestration ask --question "consult: <text>"` and ends its turn; the text holds the decision, the options it sees, the one it leans to and why, and the files involved, and may end with `suggest: <name>`, a hint only. To consult again on a revised approach to the same decision, the text starts with `revised:`, which continues the decision most recently answered with request changes; without it, a consult starts a new decision. With no teammate to consult, the section says only that.
     1. **Who answers.** The board asks Jev which teammate fits the question best, as it picks reviewers: the candidates are the active agents with a CLI other than Agent A, and Jev also sees the task's brief and the card's reviewer, Agent B. A clear pick at the reviewer's bar answers. When Jev says nobody fits, the board refuses at once: "No teammate clearly fits; decide from the spec." Otherwise (or without a Jev key) Agent A's suggestion answers when it is a candidate, else Agent B as the card's reviewer, else the best Good or Strong fit; with none of them, the same refusal. See [How the board picks who answers](#how-the-board-picks-who-answers).
     2. **The whole picture.** The board writes a read-only consult spec for the teammate, say Agent C, built the way a review spec is: Agent A's text as written, the task spec's path with its acceptance criteria, the `## Review` lines, each earlier round's report, every review, the earlier consults with their answers, and the code (the branch and its base, `git status --short`, `git diff --stat` of the branch and of what is not committed). It starts Agent C in Agent A's worktree, with no branch or worktree of its own, to read the diff there.
     3. **The answer.** Agent C answers with a verdict first, in the review's words: **approve** (Agent A's leaning is right: the decision is settled), **approve with changes** (Agent A applies them, then it is settled), or **request changes** (another way is better; Agent A revises and may consult again until a consultant approves). The board replies to Agent A with the whole answer, which wakes it in its own session; Agent A makes every change itself. When that reply fails (an answer too long for Orca's command line), the board keeps the answer in `state/consult-answers/` and sends a short reply naming the file, so Agent A always wakes. There is no limit on consults, and nobody commits for one. Three "request changes" in a row on one decision (its first consult and the `revised:` ones after it, even with consults on other decisions in between) send you one notice that Agent A and that decision's consultants disagree, and stop nothing, so you can step in.
     4. **The review sees it.** History shows each consult with who answered, how the board picked them and the verdict ("Consulted Agent C · Jev 0.82, anyone fits 0.90 · round 1", Approve · settled). Agent C's full report, when it names one, is kept in the card's history as Agent A's is (step 5). Agent B's review spec lists every consult, and a decision settled in one is not reopened in the review unless the change does not follow the advice or the advice contradicts the spec.

     With Settings → Decisions → **Consults run** set to **Inside the session when the CLI supports it**, Agent A on Claude Code picks a teammate from a list in its spec and asks a read-only subagent in its own session instead, and lists the consult in its report: no Jev, no full context, and the teammate runs on Agent A's model. See [Consults and one commit per task](#consults-and-one-commit-per-task).
5. **The report.** Agent A keeps the task as one commit on its branch, `<type>: <what the change does>`, made just before it reports. When Agent A reports, the card moves to Under Review within seconds, the board saves the round's commit to the card's history, and the Report tab shows the round with its report, its commit and the files it changed. When the report names a full report file (`--report-path`, often in the agent's own temporary folder, which gets cleaned), the board reads that file as UTF-8, up to 200 KB (a longer one is cut, with a note at the cut), and saves its text with the round in the card's history; it only reads the file, never writes there. Orca passes the path as the agent typed it, so a relative one is read in the task's worktree (the board's run record names it); with no worktree, the history notes "The report path was not absolute". A file already gone is noted: "The report file was gone when the agent reported". The board saves the report when the report's mail arrives, and again in the pass after each board read for any round, review or consult whose result names a report file and whose history has none yet, while the file is still there, so a failed read or write, or an Orca restart in between, does not lose it. **Full report** on the round opens the saved copy, so it still reads after the agent's folder is cleaned and the branch is deleted. Reviews and consults are kept the same way, in the history of the card they belong to, under the round they reviewed or asked in. See [How cards move](#how-cards-move).
6. **The review.** The review starts by itself: the reviewer is the task's `**Reviewer:**` line (with Jev or the lead agent as the picker), else, with Jev, Jev's reviewer or the best other fit, and never the implementer, here Agent B. Agent B gets a read-only review spec and works in the task's worktree; its verdict is shown as a suggestion. Whatever Agent B's prompt says, the review spec names the change (`git diff <base>...<branch>`, the base the task's branch was made from, plus anything not committed) and checks it on two axes. **Spec:** requirements missing or only partly done, behaviour nobody asked for, and requirements that look done but are wrong, each finding quoting its acceptance criterion. **Standards:** the rules the repository documents (CLAUDE.md, AGENTS.md, CONTRIBUTING.md, CODING_STANDARDS.md, docs/), then a short baseline of code smells as judgement calls (unclear names, duplicated logic, speculative generality, scattered edits for one change); a documented rule always wins over the baseline. The verdict comes first, then each finding tagged `[spec]` or `[standards]` with a severity, a file, a line and a scenario. Agent B's full report is kept like Agent A's, and the Reviewer tab shows **Full report** for it. When Agent B reviewed an earlier round of the card and its session is still open, the review of the new round starts in that session, so Agent B keeps what it saw. When there is no clear reviewer, you are the picker, or Settings says **Ask me**, the board asks you; **Review** in the card's details starts another review, for example by Agent C; so does `orchestra-board review <task> <agent>` from any CLI, through `requests/` as in step 2. See [Reviews](#reviews).
7. **Changes requested.** You drag the card back to In Progress with a note, or use **Send back to Agent A with the review**, whose note is the one an automatic round writes (below): a line naming Agent B and the round, then Agent B's report subject and full body. The board writes your note under `## Review` as a `Changes requested` line, then a `Rework` line: "Agent A continues with the changes above: amend the task's commit, add no commit." It looks up the dispatch of Agent A's last round in `state/orchestra-runs.json` and asks Orca (`orca orchestration worker-show`) whether its terminal is still open. When it is, the rework starts as a new Orca task in that terminal (`worker-start --terminal`), so Agent A keeps its context, and the move says "Agent A continues in the same session". When the terminal is gone or released, or Orca refuses it without making a task, a new Agent A starts on the spec as before, and the move says "Agent A starts again". Either way Agent A works in the same worktree and amends its one commit (`git commit --amend`) instead of adding one, so the branch still holds one commit; the Report tab keeps showing the commit saved for each earlier round, and the card shows the new round. Its next report starts the next review round. See [How cards move](#how-cards-move).
   - **Automatic review rounds.** Settings → Decisions → **Automatic review rounds** (team.json `board.reviewRounds`, 0 to 5, default 1: a team that never set it gets one automatic round) says how many times a reviewer's requested changes go back to the worker by themselves. At 0 the board asks you each time, as above. Above 0, when Agent B's report starts with **Request changes** or **Approve with changes** (any case), and the card has had fewer automatic rounds than the setting, the board does what Changes requested does, by itself: the note is Agent B's review, a line naming Agent B and the round, then the report's subject and full body, written as `Changes requested — <date> (Agent B via Orchestra Board). Agent B's review of round 1: …`, with the same `Rework` line, also signed by Agent B, and Agent A continues in its open session when it has one. The board counts a card's automatic rounds from its `Changes requested` lines signed `<reviewer> via Orchestra Board`, and it writes that name itself: a name's `(` and `)` are left out, and a reviewer named "user" is signed by its agent ID, so the count never mistakes a reviewer's round for yours. When Orca cannot start Agent A (it is unreachable), the board tries again on a later refresh and starts Agent A only: it writes no second pair of lines and uses up no round. It does the same for your **Send back to Agent A with the review** whose start failed: with automatic rounds above 0, a later refresh starts Agent A with your lines as they are, whatever the review's verdict, and counts no round. When Agent A reports, the next review starts by itself with Agent B (the agent of the last round's review card, not the name in the line), whatever **Start reviews** says, in Agent B's open session when it has one. On **Approve**, on a report whose verdict is unclear, or once the rounds are used up, the card waits for you. A round never writes a verdict: Merged is always yours (step 8), or a merge git shows happened (step 9). On a board that had no such setting before, a card already in Under Review whose latest review asks for changes, with no verdict of yours, goes back to Agent A at the first refresh after the upgrade (the default is one round): give it a verdict first, or set the rounds to 0, to keep it.
8. **Approve & merge.** Once Agent B's review of the latest round approves, the Report tab ends with a **Merge** section under that round's commit and files: the base branch, the commit that lands with its message, and the totals against the base (for example "18 files +660 −88"). **Approve & merge** checks again on every click, against the base as it is then: the landing shape (one commit of the task's own, a `<type>: <summary>` message, nothing uncommitted in the task's worktree, the team's checkout clean and on the base), then a merge into a temporary worktree of the base, then the project's checks there. Each step shows as it runs. When all pass, the board merges with `git merge --no-ff` in the team's checkout, so the base reads one commit and its merge commit per task, marks the card Merged and cleans up (step 11). A failed check merges nothing and offers **Send back to Agent A with this failure**. A conflict merges nothing and offers **Resolve conflicts with Agent A** (or the agent Settings names, say Agent C), which starts that agent in the task's worktree to rebase it onto the base; when it reports, you click Approve & merge again. The board never pushes. See [Approve & merge](#approve--merge).
9. **Done another way.** You can also mark a card Done yourself: **Approved** (a PR is open) or **Closed**, from its Status, or with a merge you make with git (step 10). See [When a card is Done](#when-a-card-is-done).
10. **A merge made outside the board.** When you merge an Under Review card's branch with git into the branch it was made from, the board marks the card Done as Merged on its next refresh, names the merge commit, and cleans up. Only a real merge of the card's own `orchestra/…` branch counts: a merge commit that takes the branch in, with commits of the branch's own. A fast-forward, a cherry-pick, a squash, or a branch not under `orchestra/` leaves the card as it is. See [When a card is Done](#when-a-card-is-done).
11. **The cleanup.** **Merged** (from Approve & merge, or a merge made outside the board) closes the card's sessions and, once the branch has landed in its base, removes the task's worktree and deletes the branch, keeping the commits, the Merge section, and every round's picks and full reports in the card's history, so the Report and Reviewer tabs still show them. **Closed** closes the sessions and keeps the worktree and the branch; **Approved** changes nothing. Anything left over shows **Clean up** in the card's details. See [When a card is Done](#when-a-card-is-done).
12. **Hearing about it.** You do not need the board open, or any chat session. Orca shows a desktop notification, and the board its toast, when Agent A reports ("<card>: Agent A finished round 1; the review starts", or "…; waits for a reviewer"), when a review finishes with its verdict ("<card>: Agent B approves; ready to merge", "…requests changes", "…approves with changes"), when a card waits for you (a reviewer or an assignee to pick, a ready card that did not start), when a card is Done (Approve & merge, merged outside the board, or a verdict, with what the cleanup did), and when a worker stopped, failed, asked a question, escalated or hit a usage limit. Each comes once per card and event, never again on a refresh, a reload or an Orca restart (the board keeps what it told in its plugin storage); the first time the board reads a team folder, what it shows then is not news. While cards wait for you, the status bar item reads **Orchestra · <n> need you** in the warning tone, with the cards and why in its tooltip. Each kind can be switched off in Settings → Board. See [Notifications](#notifications).

**Who decides what**

| Who | Decides |
|---|---|
| The worker (Agent A) | How to do the task, and what its report says. |
| The reviewer (Agent B) | Its review verdict, which is only a suggestion. |
| A consulted teammate (Agent C) | Its verdict on a decision Agent A asks about. It only advises: Agent A makes the change, and an approve settles the decision for the review. |
| Jev or the picker | Who does a task that has no assignee yet, who reviews it when the task has no Reviewer line, and (Jev, or the fallbacks) who answers a consult. |
| The board | Whether a card may merge: the landing shape, a clean merge with the base, and the project's checks. It merges only when you click Approve & merge and all of them pass. Within the **Automatic review rounds** you set, it sends a review that asks for changes back to the worker and starts the next review. |
| You | Every move that is not automatic, the reviewer when there is no clear one, how many review rounds run by themselves, and every card's verdict: Changes requested, Approve & merge, Approved or Closed. |

## Requirements

- Orca 1.4.248 or newer, with plugins turned on.
- PowerShell 7 (`pwsh`) on the PATH. The columns are computed by `scripts/board.ps1`.
- At least one agent CLI that Orca can start (Claude Code, Codex, …).
- Optional: a TypeSafe API key for Jev.

## Install

```sh
orca plugin install IlyasArrafii/orchestra-board
```

The plugin runs a worker, so Orca asks for approval and lists the access it needs (see [Access](#access)). Then focus the workspace your agents work in and run **Orchestra Board: Open board** from the command palette. The status bar item **Orchestra n · n · n** (or **Orchestra: set up** before there are agents) opens it too.

The board opens in an editor tab named after its file, `Orchestra Board.orchestraboard`: Orca shows a custom editor's file name on its tab and has no API to give the tab another title. A team folder from an earlier version keeps its `board.orchestraboard`, and the board goes on opening that file; to get the new tab name, close the board and rename the file.

A new board has no team and still opens. It points to Settings, where you add the agents and teams. Nothing needs setting up first: the team is saved in `.orca-team` in the focused workspace unless you pick another folder (see [The team folder](#the-team-folder)).

## The team folder

The board saves the team as plain files in one folder, the team folder. Agents start in the folder that contains it, so it sits at the root of the repository they work in, for example `<repo>/.orca-team`.

You never have to set it. Without one, **Open board** (or the first agent, team or task you save) uses `.orca-team` in the focused workspace, creates it, and saves that as **Team folder**. To use another folder, an existing team or any path, pick it in the board under Settings → Board → **Change folder**, or set **Team folder** in Orca → Settings → Plugins → Orchestra Board.

The folder holds:

```
.orca-team/
  team.json                 agents, roles and teams (Settings edits it)
  agents/<id>.md            each agent's prompt
  teams/<id>.md             a prompt shared by a team's members (optional)
  tasks/<agent>-<name>.md   task specs; the board writes these, you can too
  inbox/                    tasks agents propose, one file each (see Tasks from agents)
  CREATING-TASKS.md         how agents write those files (written by the board)
  templates/task-brief.md   the brief New task starts from (optional)
  state/                    what the board remembers (written by the board)
  Orchestra Board.orchestraboard  the file the board opens in (created by the command)
```

A minimal `team.json`:

```json
{
  "version": 1,
  "roles": ["Senior Software Engineer", "Principal Software Engineer"],
  "teams": [{ "id": "core", "name": "Core team", "description": "" }],
  "agents": [
    { "id": "ana", "name": "Ana", "role": "Senior Software Engineer", "team": "core", "agent": "claude", "model": "claude-opus-5-5", "effort": "high", "active": true, "color": "#2563eb", "note": "" },
    { "id": "ben", "name": "Ben", "role": "Principal Software Engineer", "team": "core", "agent": "claude", "model": "claude-opus-5-5", "effort": null, "active": true, "color": "#16a34a", "note": "" }
  ],
  "board": { "picker": "jev", "lead": null, "branch": "new" }
}
```

An agent with `"agent": null` is a lead: it shows on the board but is never started as a worker. An agent's ID comes from its name and names its files (`agents/<id>.md`, `tasks/<id>-<task>.md`); renaming an agent gives it a new ID and renames those files. A rename, even one that keeps the ID, is refused while one of its tasks runs or while the board is starting or changing any card. `board` holds the team's decision rules (Settings → Decisions and Settings → Board). Two of them are for Approve & merge: `board.checks`, the team's own merge checks in order, each run from the root of the temporary worktree, and `board.resolver`, the agent ID that resolves a merge conflict (`null`: each task's own worker). See [Approve & merge](#approve--merge). A check runs in a fresh worktree that holds only what git tracks (and `.orca/types` in a plugin's repository), so a check that needs a gitignored file copies it from the team's checkout, which `ORCHESTRA_CHECKOUT` names. A check runs through the system shell (cmd on Windows) with the board's PATH, which does not hold `node_modules/.bin`, so call tools from node_modules by their path. The temporary worktree sits next to the team's checkout, so a `node_modules` in the folder that holds both is `..\node_modules` from there. For a plugin whose worker typecheck reads the gitignored `.orca/tsconfig.worker.json`:

```json
{ "name": "Worker typecheck", "command": "node -e \"require('fs').copyFileSync(process.env.ORCHESTRA_CHECKOUT + '/.orca/tsconfig.worker.json', '.orca/tsconfig.worker.json')\" && ..\\node_modules\\.bin\\tsc -p .orca/tsconfig.worker.json" }
```

**Renames.** A rename also writes the new name into the prompt's first heading when it is `# <old name> — <role>` or `# <old name>` (the rest of the prompt stays), and into the `**Assignee:**` and `**Reviewer:**` lines that name the old ID or name in specs not started yet (a spec that cannot be written then, such as a file another program holds open, is skipped and logged). A spec already in Orca keeps its Assignee and Reviewer lines and its prompt heading, since the board links an Orca task to its card only while Orca's copy is the start of the file; when the ID changes, its file is still renamed. A card's saved history, `state/history/<spec>.json`, moves with its spec; one whose new name is taken already stays where it is. A spec already in Orca keeps its `**Reviews:**` and `**Depends on:**` lines too; one that names `tasks/<old id>-<rest>.md`, a file no longer there, reaches `tasks/<new id>-<rest>.md` through `renamed`, so each review stays with its own round of the card and a dependency still waits for, and is released by, the renamed card. In a spec not started yet the `**Reviews:**` link is rewritten to the new file. team.json `renamed` maps each old ID to the agent's current one (`{ "rizki": "tris" }`; renamed again, both old IDs lead to the newest; deleting the agent drops its entries), so started specs, inbox briefs, run records and requests that still name the old ID reach the agent. A name is also tried in its ID form (`Dewi Lestari` → `dewi-lestari`), so an old name reaches the agent too when that form is one of its IDs. For a rename made before the board kept this map, add the entry to team.json by hand: `"renamed": { "<old id>": "<current id>" }`. Settings → Agents shows "Renamed from …" on the agent, and says before a rename or a delete how many cards name the agent.

**Team check.** On each refresh and after every team change, the board checks the cards that are not Done. A card whose `**Reviewer:**` line, or `**Assignee:**` line while it has no owner, names no active agent with a CLI (after `renamed`), whose `**Depends on:**` names no card on the board, or whose agent has no prompt shows in the bar under the header ("1 card names an agent that does not exist"). **Review** lists those cards with what is wrong; for a card not started yet you pick the agent or drop the line. Dropping a `**Depends on:**` entry can make the card ready: when everything it still depends on is Done, the board starts it on the next refresh. The check never edits a spec by itself.

Settings → Agents → **Export JSON** saves the whole team (agents, teams, prompts and `board`) as one file; **Import JSON** adds the agents and teams of such a file (or a plain `team.json`) and updates the ones whose ID exists. Nothing is deleted, and a file with any invalid entry imports nothing.

**Specs.** A spec is the team prompt, the agent prompt, a line with only `---`, then the brief. A spec with no assignee yet is `tasks/unassigned-<name>.md` and starts with the `---` line. The brief starts with `# Task: <title>` and an optional `**Priority:** P1|P2|P3` line. These lines in the brief are read too: `**Assignee:**` and `**Reviewer:**` (agent IDs or names, the lead's picks), `**Depends on:**` (task titles, `;` between them) and `**Branch:**` (`new`, `current` or a branch). Do not put a line with only `---` in a prompt; use `***`.

**Verdicts.** Reviews are lines under `## Review` at the end of a spec, one per step: `<Verdict> — YYYY-MM-DD HH:MM UTC (who). note` (older lines with only a date still read). The board reads the last line that starts with `Approved`, `Merged`, `Closed`, `Changes requested`, `Interim` or `Rework`. A note over several lines continues on lines indented two spaces, such as a numbered list of findings; an indented line is never read as a verdict.

## Who picks the agents

Settings → Decisions → **Who picks the agents** sets the team's picker (team.json `board.picker`):

| Picker | A task without an assignee | A reviewer |
|---|---|---|
| **Jev** (default) | Jev's pick when Jev is clear that some agent fits and the pick has 60% or more (see [Jev](#jev-typesafe)), else, unless Jev says no agent fits, the best fit rated Good or Strong. Otherwise, or without a key, the board asks you. | Jev's pick when it has 50% or more behind the same clear yes, else, unless Jev says no agent can review, the best other fit rated Good or Strong. Otherwise the board asks you. |
| **A lead agent** | The agent on the task's `**Assignee:**` line, which the lead writes (for example in a session started with it). Without one, the board asks you. | Suggested from the task's `**Reviewer:**` line. |
| **Me** | The board asks you, showing Jev's suggestion when there is one. | Suggested by Jev when there is a key. |

"The board asks you" means the card waits in Backlog and the bar under the header says **N tasks have no assignee**; **Assign** lists them with the suggestion already chosen, its probability, and why the board did not act on it: no agent fits, Jev is unsure whether any agent fits, or the pick is under the bar. Dragging such a card to In Progress asks the same question.

## Tasks from agents

Tasks can start as a conversation instead of a form:

1. **Start session** in the board's header: pick an agent and, optionally, a topic. The board opens the agent's CLI in a new terminal of the workspace the team works in, on its model and effort (`orca agent launch --model --effort`). The first message tells the agent who it is, where its prompts are, to write tasks as `CREATING-TASKS.md` describes, and to start teammates only through the board, never with a `worker-start`, `--model` or `--effort` of its own. When the agent is the team's lead picker, it is told to name the assignee and reviewer too. Under **Or from the command line** the dialog shows the same session as an `orchestra-board` command, in a new tab (`orchestra-board agent <agent> --new`) or in the session you type it in (`orchestra-board agent <agent>`), each with Copy; the commands never carry the Topic field, so add a topic after the agent's name when you want one.
2. **Brainstorm** with it in that terminal. When you agree on work, the agent writes one file per task to `inbox/`. `CREATING-TASKS.md` gives it the team's brief template (`templates/task-brief.md`, when there is one, else the board's own brief), so these tasks read like tasks from New task, the lines it may add (From, Assignee, Reviewer, Depends on, Branch), and how to ask you in rounds before it writes.
3. **The board imports** each file about two seconds after it last changed: it writes the spec in `tasks/`, moves the file to `inbox/processed/` (or `inbox/rejected/` without a title), and asks the picker who does it.
4. **With a clear pick** the board assigns that worker and starts it at once: the card goes straight to In Progress. A task that waits for another (`**Depends on:**`) is assigned and starts by itself once that one is Done. Without a pick, the card waits in Backlog. A toast says which. When Jev or the lead picks (Settings → Decisions), the board asks the picker again after each refresh and each Jev answer that makes the choice clear: as soon as it is (Jev assesses the card, also after a key is saved later or with automatic assessment off, or the lead's Assignee line names an active worker) it assigns and starts the card the same way. A card it assigned that then did not start (the worker or its worktree failed) stays assigned and is started again with the next timed refresh (Auto refresh) or when you refresh the board, not on the refreshes its own tries cause. A card you assign, start or close in the meantime is yours, and so is every card made with New task, and every inbox card while you pick the assignees: switching the picker to Jev or the lead later does not start those. The board keeps the waiting cards in the plugin storage, so a reload during the import does not lose them.

Any agent can do step 2, not only one the board started: point it at `CREATING-TASKS.md`. A session agent's own CLI does not matter; workers always start with the CLI, model and effort set for them in Settings.

**The `orchestra-board` command.** Orca plugins cannot add terminal commands yet (plugin skills and MCP servers are reserved in Orca), so the command is typed into a CLI agent, which does it as `.orca-team/ORCHESTRA.md` says. Nothing is installed on the machine. While Settings → Board → **The orchestra-board command** is on (the default), the board keeps `ORCHESTRA.md` in the team folder and a Claude Code skill at `<repo>/.claude/skills/orchestra-board/SKILL.md`, so Claude Code started in the repository knows it without `@`:

```text
orchestra-board setup                             check the setup and say what is left to do
orchestra-board agents                            list the agents
orchestra-board agent agent-a plan billing        this session becomes that agent
orchestra-board agent agent-a plan billing --new  the agent starts in a new Orca tab
orchestra-board board                             the board's columns
orchestra-board tasks                             the open cards, one line each: column, assignee, label, title
orchestra-board task Add the login endpoint       write a task for the board
orchestra-board assign "Add the login endpoint" agent-a   put Agent A on a card not started
orchestra-board start "Add the login endpoint"            start it, as Start does
orchestra-board review "Add the login endpoint" agent-b   Agent B reviews it, as Review does
orchestra-board help                              this list
```

In another CLI, start with `@.orca-team/ORCHESTRA.md` (or ask it to read that file), then the command. Agents are found by name or ID. `--new` runs `session.ps1 -NewTab`, which opens the tab with `orca terminal create`. The skill is never written over one that is not the board's, and turning the setting off removes it.

**Sessions in a plain terminal.** The board keeps `sessions/<id>.md` (each agent's session brief, the same first message Start session sends) and `session.ps1` in the team folder. From the repository root:

```sh
pwsh .orca-team/session.ps1 agent-a "plan the billing page"          # the agent's CLI, model and effort, in this terminal
pwsh .orca-team/session.ps1 agent-a "plan the billing page" -NewTab  # in a new Orca tab
pwsh .orca-team/session.ps1 agent-a -Cli codex                       # another CLI, on its default model and effort
pwsh .orca-team/session.ps1 agent-a -Model m -Effort high            # another model (and effort) on the agent's CLI
pwsh .orca-team/session.ps1 agent-a -PrintOnly                       # print the command instead of running it
```

`session.ps1` starts claude, codex and gemini with a first message; for other CLIs it prints the brief to paste. It reads the agent from `team.json` when it runs and passes the effort the way each CLI takes it (`--effort` for claude, `-c model_reasoning_effort=` for codex); gemini has no effort flag, so it starts on the agent's model without the effort.

## Where tasks run

Settings → Board → **Where tasks run** (team.json `board.branch`):

- **A new branch for each task** (default): when a task starts, the board runs `orca worktree create` for branch `orchestra/<spec name>`, made from the branch the team's checkout is on and filed as its child in Orca, writes `**Branch:** orchestra/<spec name>` into the spec, and starts the worker in that worktree. Tasks that run at once never share files, and the review and any rework run in the same worktree. So when you make a branch in the workspace, its tasks become child branches of it.
- **The current checkout**: every task works in the folder that holds the team folder.

Git starts a new branch at the last commit, so the board checks the team's checkout first (`git status`, leaving out the team folder and the board's skill). With uncommitted changes it refuses the start, names the files (up to five, and how many more) and creates nothing: commit them, or run the task in the current checkout (this setting, or a `**Branch:** current` line), then start it again. A card the board started by itself (from inbox/, or once its dependencies are Done) shows as *Not started* and starts by itself after a refresh once that is done. The board remembers a waiting card across plugin reloads and Orca restarts (in the plugin storage, not the team folder).

Before a task's first start in a worktree of its own, the board writes a `**Worktree:**` line under its Branch line: the worker works only in the current folder (the task's worktree) and does not edit the team's checkout, named by its path. A task in the current checkout gets no such line. Rework leaves the spec above its review as it was: the board finds a task's earlier rounds by Orca's copy of the spec being the start of the file.

A task can override it: New task's **Branch** field, or a `**Branch:**` line (`new`, `current`, or an existing branch with an Orca worktree). The board merges only on Approve & merge, and only a task's own `orchestra/…` branch; it never pushes, and it removes a task's worktree only after Merged (see [When a card is Done](#when-a-card-is-done)).

## How cards move

| From → to | What happens |
|---|---|
| (a file in inbox/) | A new card. With a clear pick it starts at once in In Progress; otherwise it waits in Backlog until the picker's choice is clear or you act on it. See [Tasks from agents](#tasks-from-agents). |
| Backlog → In Progress | The board starts the assignee in Orca on that spec, in the task's worktree. With no assignee, you pick one (the picker's suggestion is chosen). |
| (a dependency is Done) | A card that waited for it starts by itself, with its assignee or the picker's choice. |
| (the agent reports) | The task is completed and the card moves to Under Review within seconds. See [Reviews](#reviews). |
| (the agent dies without a report) | The board stops its dispatch and the card reads "Worker stopped"; Retry starts it again. See [The board's own terminal and Run](#the-boards-own-terminal-and-run). |
| (Orca leaves the task `blocked`) | With a pending decision gate (`gate-list`), the card stays in In Progress as "Blocked by decision gate". With no gate and a worker that stopped, failed or exited (`worker-list`; Orca leaves a task blocked after `worker-stop` and `worker-abandon`), the card is handled as a failed task: Under Review, "Failed: needs a look", and a review counts as stopped. With no gate and a worker still on it, it reads "Blocked". When Orca cannot list the gates or the workers, every blocked card reads "Blocked by decision gate" as before. |
| Under Review → In Progress | Your note is written as `Changes requested`, followed by a `Rework` line (amend the task's commit, add no commit), and the same agent goes on: in its last round's session when that terminal is still open, else in a new one. When it reports, the next review round starts. |
| (a review asks for changes) | With Settings → Decisions → **Automatic review rounds** above 0 and rounds left, the board does Under Review → In Progress by itself, with the review as the note. See [Reviews](#reviews). |
| Under Review → Done | **Approve & merge** in the Report tab, once the review approves: the checks, then `git merge --no-ff` and `Merged`. See [Approve & merge](#approve--merge). Or you pick the verdict: `Merged`, `Approved` (PR open) or `Closed`. Done is always your call. See [When a card is Done](#when-a-card-is-done). |
| Backlog → Done | `Closed`. |
| Anything else | Refused, with the reason (a waiting card says what it waits for). |

Leads and inactive agents are never started. The board never stops a worker that is working, merges anything but an Approve & merge whose checks passed, or pushes.

### Approve & merge

A card shows the **Merge** section at the end of its Report tab, under the latest round's commit and file list, when it is in Under Review, runs in a branch of its own (`orchestra/<spec>`), its latest round has reported, and Agent B's review of that round approves (Approve, or Approve with changes). On Approve with changes the section says so plainly, "Review: Approve with changes by Agent B" with the review's subject and its first findings, and offers **Send back to Agent A with the review** next to Approve & merge; a plain Approve shows no such line. While a review asks for changes, still runs or gave no verdict, and on earlier rounds, there is none. It names the base branch (the branch the task was made from), the commit that lands with its message, and the totals of `git diff --numstat <base>...<branch>`; a branch with more than one commit says they land as one. **Approve & merge** and **View changes** sit on the right under the file list. The side panel has nothing about merging.

Each click of **Approve & merge** checks again, against the base as it is at that moment, never a result kept from before:

1. **The landing shape**, without an agent: the task branch holds commits of its own (more than one land as one), the latest message reads `<type>: <summary>` (`feat:`, `fix:`, `refactor:`, …), the task's worktree has no uncommitted change, and the team's checkout is clean (the team folder and the board's skill left out) and on the base branch. A failure merges nothing and says which. Send back is offered only for what Agent A can fix (the commits, the message, the task's worktree), not for the team's checkout.
2. **A merge into a temporary worktree** of the base: a detached worktree next to the team's checkout, named `orchestra-check-<spec>-…`, never the checkout itself. The checkout's `node_modules` folders are linked into it, so the checks run without an install. A conflict merges nothing: the section lists the conflicting files.
3. **The project's checks** in that worktree, in order: in a plugin's repository (the root holds `orca-plugin.json`) first `orca plugin types .`, shown as its own step, since `.orca/types` is gitignored and a fresh worktree has none; then every `typecheck`, `lint`, `build` and `test` script of each package.json git tracks (the root and folders such as `ui/`), run with the package manager its lockfile names (`bun`, `pnpm`, `yarn`, else `npm`); `orca plugin test .` when the root holds `orca-plugin.json`; then the team's own **Merge checks** (Settings → Board; team.json `board.checks`), each run from the repository root by the system shell, where `ORCHESTRA_CHECKOUT` names the team's checkout (for files git does not track, such as a gitignored config). The board names no project's commands itself. Each command shows as it runs, with pass or fail; one fails after 20 minutes. The first failure stops the rest and merges nothing: the section shows the command, its exit code and the end of its output, with **Send back to Agent A with this failure**, which opens the Changes requested move with that output as the note. A failed Plugin types step offers no Send back, since Agent A cannot fix it in the task.

The temporary worktree is removed whether the checks pass or fail; one left by a board that stopped while they ran is removed at its next start.

When all pass, under the card's lock and with the card read again (a review that asks for changes since, or a moved branch, merges nothing), the board refuses unless the team's checkout is still clean, on the base, and at the commit the checks ran on. A branch with more than one commit (a CLI that did not amend) becomes one commit with the same files first: `git commit-tree <branch>^{tree} -p <fork point>` with the latest commit's message and author, and `git update-ref` moves the branch to it with its old value checked, so the task's worktree stays clean. Then `git merge --no-ff orchestra/<spec>` in the team's checkout, with the message `Merge branch 'orchestra/<spec>'` and a body that holds the task's title, the first lines of Agent A's latest report and Agent B's verdict, so git keeps the reason where the team folder (gitignored) is not. The board never cherry-picks, squashes onto the base or pushes. The card then goes to Done the same way as a merge made outside the board: a `Merged — … (merged by Orchestra Board: orchestra/<spec> is in <base> at <merge>)` line, a "Merged from the board" step in History, and the Merged cleanup below. The section stays where it was as "✓ Merged to <base> · <merge commit> · <date>", with the totals, the checks that ran, View changes and what the cleanup did; it is saved in `state/history/<spec>.json` before the cleanup deletes the branch. When the branch held more than one commit, each round's commits are saved before it becomes one, so the Report tab still shows round 1's own commit after the cleanup. One landing runs at a time in a repository, so a second card's merge never lands on a base its checks did not see: it finds the base moved and asks for a new click. If something fails after the merge landed (writing the Merged line), the section says the merge landed and what failed, and the next refresh finishes the card as a merge made outside the board. When the cleanup keeps something, the section says what and why, with **Clean up**.

**A conflict.** **Resolve conflicts with <agent>** starts the agent Settings → Board names under **Merge conflicts are resolved by** (the task's worker, Agent A, by default; or a chosen agent such as Agent C) in the task's worktree, on the board's Run. Its brief (kept in `state/resolve/`, so it is no card) embeds the procedure: rebase the task branch onto the base; for each conflict read both sides' commit messages, task specs and reviews; resolve each hunk keeping both intents where possible, never inventing new behaviour or aborting; run the same checks the board runs; finish with the task as one commit, and report the new commit and what was resolved. The section shows that the agent is resolving, with **Stop <agent>** for one that hangs; a resolver whose worker Orca says exited without a report no longer holds the card. When it reports, Approve & merge shows again, and your click checks everything again.

### When a card is Done

Every work and review session starts with `--keep-open`, so its terminal stays after the agent reports: you can read it and carry on in it. The verdict decides what happens to them:

- **Merged** closes every session of the card that is still open (`orca orchestration worker-release`): each round of the work and each review, in any Run, also the ones a lead agent started from its own session; the board finds them by task ID in `orca orchestration worker-list`. Then, when the task ran in a branch of its own (in this repository) and that branch has landed in the branch it was made from, it removes the task's worktree and deletes the branch (`orca worktree rm --delete-branch`); the message gives the branch's last commit, so `git branch <branch> <commit>` brings it back. Just before removing them it saves each round's commits (hash, subject, and files with lines added and removed) to `state/history/<spec>.json`, and the Report tab reads them from there once the branch is gone; when that file cannot be written, nothing is removed. Landed means the base branch holds the task branch's commits, or the task branch's whole change since it left the base reverse-applies cleanly to the base branch's checkout (`git apply --check --reverse`, which writes nothing): a reviewed branch applied there as a patch while that checkout has uncommitted work, also when other tasks changed other parts of the same files. Otherwise the worktree and the branch stay, and the move's message says why: the branch is not merged and which files do not match, the worktree has uncommitted changes, a session of the card would not close (Orca kept it, with Orca's reason), or a session that is not this card's is open in the worktree (another task's agent on the same branch, or an agent someone started in a terminal there). The board never removes a worktree in any of those cases. A terminal with no agent in it (Orca opens one in every worktree) does not count, unless it printed output in the last 10 minutes: then a command may be running there (a dev server, a script), so the worktree stays, the message names that terminal, and Clean up can be tried again later. Orca stops the remaining terminals with the worktree. When `orca worktree rm` fails or the board stops waiting for it (after 60 seconds), Orca may still finish the removal: the message says so and names `orca worktree show --worktree id:<id>`, which tells whether it did. When no worktree of the task's branch is left but the branch is (Orca keeps a branch it cannot prove merged), the next Clean up deletes it once it has landed, after saving its history, and names its last commit.
- **Closed** closes the sessions and keeps the worktree and the branch.
- **Approved** (PR open) changes nothing.

A Done card that still has open sessions, or a Merged card that still has its worktree or its branch (done before the board cleaned up, a review still running when the card was Closed, or a cleanup that kept something), shows **Left over** in its details, with **Clean up**, which runs the same steps: on a Merged card it also removes the worktree as above; on any other Done card it only closes the sessions. A refresh never cleans up.

## Reviews

Settings → Decisions → **Start reviews** (team.json `board.reviews`) says what happens when a worker reports:

- **Automatically** (default): the board starts the review by itself with the picker's reviewer, never the implementer: the task's `**Reviewer:**` line (with Jev or a lead as picker), else (with Jev) Jev's reviewer when it is clear (see [Jev](#jev-typesafe)) or, unless Jev says no agent can review, the best other fit rated Good or Strong. A notice says who reviews what. When there is no clear reviewer (you pick the agents, the lead named nobody, or no agent fits), the board asks you as below.
- **Ask me**: the bar under the header says **N cards need a reviewer**; **Choose reviewers** lists them with the picker's suggestion chosen (never the implementer).

Starting a review, by the board or by **Start review**:

1. writes a read-only review spec, `tasks/<reviewer>-review-<name>.md` (`-r2`, `-r3` for the task's second and third round; `-2`, `-3` when the name is taken), with the reviewer's prompts, a `**Reviews:** tasks/<spec>.md (round N)` line, the task spec's full path in the team folder (read-only: the reviewer works in the task's worktree, where the gitignored team folder is not), the worker's report, the change to review (`git diff <base>...<branch>` plus anything not committed; when Orca names no worktree of the branch, the reviewer finds the base with `git merge-base`), a **How to review** section with the two axes, Spec and Standards (see [How the board works](#how-the-board-works), step 6), and the review's acceptance criteria: findings tagged `[spec]` or `[standards]`, the verdict first. The text is the same for every team and names no agent. A card with consults through the board also gets a **Consults** section (each consult with who answered, how the board picked them, the question and the answer, clipped like the report) and the rule that decisions settled in a consult are not reopened, unless the change does not follow the advice or the advice contradicts the spec;
2. starts the reviewer in the task's worktree.

A round's review spec is written once per reviewer. When the reviewer already has one for the round that no Orca task runs (a start cut off by a reload or a restart: the card reads "Review not started: <name>"), or whose review failed, the start uses that spec again; a spec of the round nobody started goes to the reviewer chosen. A reviewer whose review of the round runs or is done is not started again: pick another reviewer for another review. The board keeps a review it is starting (its own or yours, the first of a round or another one) in the plugin's storage until its reviewer has started, so a review cut off that way starts after the reload, once; a review whose reviewer did start before the reload, and failed since, is not started again by itself. When the board's start of a round's first review fails, a warning says why and the card waits for you in the decisions bar; when the board fails to finish a review you started that was cut off (a second review, or a retry), the warning is all that says so, and **Start review** tries again. Orca copies a review spec as it is, so its path to the task spec can be out of date: a rename of the implementer moves the task spec (in a review spec not started yet it rewrites only the `**Reviews:**` line), and a review spec written before the board named the absolute path says `.orca-team/tasks/<x>.md`. When the board starts an existing review spec that does not name the task spec's current path, it tells the reviewer that path in a message on its dispatch. The verdict stays yours: Approve, Send back or Merged, with the reviewer's verdict shown as the suggestion.

Settings → Decisions → **Automatic review rounds** (team.json `board.reviewRounds`, 0 to 5, default 1: a team that never set it gets one automatic round) sends a review back to the worker by itself. The board reads the verdict from the start of the review's report subject: "Request changes", "Approve with changes" or "Approve", in any case. With the setting above 0, a review of the card's current round that reports request changes or approve with changes goes back while the card has had fewer automatic rounds than the setting: a `Changes requested` line by `<reviewer> via Orchestra Board`, whose note names the reviewer and the round, then holds the report's subject and full body, a `Rework` line, and the worker's start, as for your Changes requested (in its open session when it has one). The board counts the automatic rounds from those lines (the board writes the name in them: no `(` or `)`, and the agent ID for a reviewer named "user"); a start Orca could not make is tried again without new lines or a used round, and so is the start of your own **Send back with the review**. The next review starts by itself with the same reviewer, whatever **Start reviews** says. Approve, an unclear verdict and used-up rounds wait for you, and no round writes a verdict.

The card shows "In review: <name>", then "Reviewed by <name>", and the review appears in the details under Reviewer, where Open review shows it in full. A review is not a card of its own: the board shows one card per task, and the column counts and filters count tasks only. Searching for a review's title or Orca task ID finds its task and opens the review inside it. A review whose task is no longer on the board (its spec was removed, or renamed other than by an agent rename) still shows as a card, and so does a failed review (its red "Failed: needs a look") until it is resolved, while its task reads "In review: <name>". In the task's details, under Reviewer, **Send back to <worker> with the review** opens the Changes requested move with a note that points to the review, so the worker runs again with it. **Review** in the details starts another review with any agent.

## Consults and one commit per task

At a task's first start the board writes a **Consults and commits** section into its spec, so every later round finds it there:

- **How to consult a teammate** in the middle of the task, before it reports, by Settings → Decisions → **Consults run** (team.json `board.consults`). Both ways start with when to consult: when the spec leaves a design decision open, before deciding it, instead of leaving it for the reviewer; a consult answers one decision and is not a review.
  - **Through the board** (`board`, the default, for every CLI): the worker runs `orca orchestration ask --question "consult: <text>"` (the decision, the options, its leaning and why, the files; optionally ending with `suggest: <name>`; `consult <name>: <text>` also works, the name being the suggestion) and ends its turn. The section lists no teammates. The board picks the consultant (Jev's clear pick at the reviewer's bar; else the suggestion, the card's reviewer, or the best Good or Strong fit; never the asker or an inactive agent; Jev's "nobody fits" or no candidate is refused at once with "No teammate clearly fits; decide from the spec."), writes a read-only consult spec `tasks/<consultant>-consult-<name>-r<round>-<n>.md` with a `**Consults:** tasks/<spec>.md (<round>)` line and a `**Picked:**` line, and starts the teammate in the asking task's worktree. The spec holds the worker's text, the task spec's path and acceptance criteria, the review lines, each earlier round's report, every review, the earlier consults and their answers, and `git status --short` with the `git diff --stat` of the branch and of the uncommitted work; the consultant reads the diff itself in the worktree. It answers with a verdict first (approve, approve with changes, or request changes), then the recommendation, reasons, risks and what to check, and the board replies to the worker with the whole answer (one too long for a reply, or whose reply fails, is kept in `state/consult-answers/` and a reply names the file; Merged and Closed remove the card's files there). A `suggest:` may sit on its own last line or after the last sentence. No limit on consults. A text that starts with `revised:` continues the decision most recently answered with "request changes" (a consult with no verdict neither ends nor breaks a decision); any other starts a new decision. Three "request changes" in a row on one decision send you one notice naming its consultants, and stop nothing.
  - **Inside the session when the CLI supports it** (`in-session`): a Claude Code worker starts a read-only subagent whose instructions are a teammate's prompt file (the section lists their absolute paths) and lists the consult in the `--body` of its worker_done, after the summary, under a **Consults** heading (the card's History reads it from there). It gives up Jev's pick and the full context, and the teammate runs on the worker's model. Any other CLI still consults through the board.

  Either way the consultant reads the work in progress as it is (`git status`, `git diff`, the new files), and nobody commits for a consult. A consult is advice: the worker makes every change.
- **One commit per task**: commit once, just before reporting, as `<type>: <what the change does>`; every later round amends that commit (`git commit --amend`) instead of adding one. When a worker's round ends (it reports, or fails), the board saves that round's commit to `state/history/<spec>.json`, so the Report tab still shows the commit of a round that a later round amended. A spec started before the board wrote the section gets it at its next rework, above `## Review`, when every earlier round stays linked to the card (Orca links a round by its copy being the start of the file); from round 3 on that is not so, and the spec stays as it is while the section goes to the worker as the rework's dispatch note. A Retry sends nothing new: Orca starts the worker again on the copy it kept.

The History tab shows each consult: "Consulted Agent C · Jev 0.82 · round 1" (or "· suggested by the worker", "· the card's reviewer", "· the best fit") with its verdict, and "settled" once a consult approves, from the consult card, which opens from History and is not a card of its own on the board; or "Consulted Agent C · round 2", in the session, from the report's Consults section. Merged and Closed close a consultant's session with the card's others.

### How the board picks who answers

When Agent A's `consult: <text>` arrives through the board, the board picks the teammate in these steps and stops at the first one that gives a name. Agent B is the card's reviewer; Agent C and Agent D are other teammates.

0. **The candidates.** The active agents with a CLI (and a prompt file in `agents/`), never Agent A, the asker. With no candidate at all, the board refuses at once (step 5).
1. **Jev**, when a key is saved in Settings → Decisions. The board sends one request, asked when the consult arrives and never cached: Agent A's text (up to 6,000 characters), the card's title and brief (up to 12,000), Agent A's name and role, the card's reviewer (Agent B, see step 3) and, for each candidate, its name, role and the first 900 characters of its prompt. Jev gives two answers:
   - `consultant`, a Choice: the candidate that fits the question best, with its probability. Jev is told to prefer the card's reviewer when it fits as well as another. With a single candidate there is no Choice: that candidate is the pick, at 100%, and the Noul decides alone.
   - `consultant_fits`, a Noul: can at least one candidate answer this question at all, from 0 to 1.

   What the board does with them, at the reviewer's bar, since a consult only reads:
   - **Noul 0.7 or more, and the pick at 50% or more:** the pick answers. History: "Jev 0.82" (the pick's probability).
   - **Noul 0.3 or less:** nobody can answer; the board refuses at once (step 5), with no fallback, whatever Agent A suggested.
   - **Anything else** (a Noul between 0.3 and 0.7, a pick under 50%), **or no Jev answer** (no key, an error, or no answer within 30 seconds): the board goes on to step 2.
2. **Agent A's suggestion**, when the text ends with `suggest: <name>` (on its own last line, or after the last sentence on one line) or starts `consult <name>:`, and that name is a candidate. It is a hint only: a clear Jev pick in step 1 wins over it. History: "suggested by the worker".
3. **The card's reviewer**, when it is a candidate: the spec's `**Reviewer:**` line, else Jev's reviewer for the card when it is clear (its Noul 0.7 or more and the pick at 50% or more); never the card's implementer (a Reviewer line that names the implementer gives no reviewer here). The decision is then agreed with the agent who will review the work, so the review does not reopen it. History: "the card's reviewer".
4. **The best fit of the card**: the candidate with the highest fit Jev rated for the card, when it is Good or Strong (a score of 1.5 or more out of 3; Partial and Poor never answer). The fit measures the task as a whole, not this question, which is why it comes last. The fits come from Jev's request for the card, which the board keeps until the card, the agents, the prompts or the model change, so they can be there even when Jev does not answer the consult; a card Jev never rated has none. History: "the best fit".
5. **None.** The board starts no consult and replies to Agent A at once: "The board did not start this consult: No teammate clearly fits; decide from the spec." Agent A decides itself, from the spec and its prompt, and goes on; the review then judges that decision like any other. History shows nothing for a refused consult.

**An example.** Agent A works on a card whose spec has `**Reviewer:** Agent B` and leaves open where a cache lives. It runs:

```sh
orca orchestration ask --from <its session> --question "consult: The spec leaves open where the parsed-config cache lives. Options: (1) a module-level Map in src/config.ts, cleared on file change; (2) a field on the Board class, passed down. I lean to (2): one owner, no global state, easy to reset in tests. Files: src/config.ts, src/board.ts. suggest: Agent C"
```

The candidates are Agent B, Agent C and Agent D. Jev answers `consultant` Agent B at 0.82 and `consultant_fits` 0.91: a clear pick, so Agent B answers, not Agent C, and History reads "Consulted Agent B · Jev 0.82 · round 1".

**Cases.** Agent A asks; the candidates are Agent B, Agent C and Agent D.

| Jev's answers | Suggestion | Card's reviewer | Fits of the card | Who answers | Why (History) |
| --- | --- | --- | --- | --- | --- |
| Agent D at 0.74, Noul 0.88 | Agent C | Agent B | Agent C Strong | Agent D | A clear Jev pick wins over the suggestion and the reviewer ("Jev 0.74"). |
| Agent D at 0.41, Noul 0.88 | Agent C | Agent B | Agent B Good | Agent C | The pick is under 50%, so Jev is unsure; the suggestion is a candidate ("suggested by the worker"). |
| Agent C at 0.70, Noul 0.55 | none | Agent B (Reviewer line) | Agent D Strong | Agent B | The Noul is between 0.3 and 0.7; no suggestion, so the card's reviewer ("the card's reviewer"). |
| no answer within 30 seconds | none | none | Agent C Good, Agent D Partial | Agent C | No Jev pick, no suggestion, no reviewer: the best Good or Strong fit ("the best fit"). |
| no key (fits from an earlier rating) | none | none | Agent C and Agent D Partial | nobody | No step gives a name; refused with "No teammate clearly fits; decide from the spec." |
| Agent C at 0.65, Noul 0.2 | Agent C | Agent B | Agent C Strong | nobody | A Noul of 0.3 or less refuses at once; the suggestion, reviewer and fits are not tried. |

## Jev (TypeSafe)

With a key saved in Settings → Decisions, the worker asks Jev one request per card at `https://api.typesafe.ai/v1/systemone` (model `jev-latest` by default):

- `assignee`: which active agent should do it (Choice, among the agents only);
- `assignee_fits`: can at least one of them do it, judged by each agent's role and prompt, including what an agent must never do (Noul: the probability of yes);
- `fit:<id>`: how well each active agent fits (Score: Poor, Partial, Good or Strong);
- `reviewer`: which other agent should review it (Choice, never the implementer);
- `reviewer_fits`: can at least one agent other than the implementer review it; a read-only reviewer is fine (Noul);
- `priority`: a P1–P3 suggestion (Score).

When a role has a single candidate, the board asks no Choice for it: that agent is the pick, and the Noul decides alone. A Choice always picks one option, even when none fits, so the question whether anyone fits is a Noul of its own rather than a "none" option ([companion Noul](https://docs.typesafe.ai/patterns/companion-noul)).

The board acts on a pick by itself (starts the worker, or the reviewer when the worker reports) by one rule:

- the Noul at 0.3 or under: no agent fits, and the board asks you, saying so;
- the Noul at 0.7 or over and the pick's probability at its role's bar or over: the board acts on the pick;
- anything else: the board asks you, with the pick and its probability as the suggestion. Unless the Noul said no agent fits, the best fit rated Good or Strong is used first.

The bars are on the probability of the pick, not on a Choice's confidence, which only restates that probability ([probability routing](https://docs.typesafe.ai/patterns/probability-routing)); so the same pick decides the same way however many agents the team has. The assignee's bar is 60%; the reviewer's is 50%, lower because a review only reads and can be redone with another reviewer, while the worker changes things ([confidence](https://docs.typesafe.ai/confidence)).

It sends the card's title and brief (up to 12,000 characters), and each active worker's name, role and the first 900 characters of its prompt. Answers are cached until the card, the agents, the prompts or the model change. The key is stored in Orca's encrypted plugin secrets and never reaches the editor page. Jev picks only when it is the picker; otherwise its answers are suggestions.

A worker's consult through the board is a request of its own, asked when the consult arrives and never cached: `consultant` (Choice among the active agents with a CLI, never the asker) and `consultant_fits` ("Can at least one of these teammates answer this question?", Noul), with the question, the card's title and brief, the asker and the card's reviewer. Its pick is used at the reviewer's 50% bar, since a consult only reads; whoever the team's picker is (see [Consults and one commit per task](#consults-and-one-commit-per-task)).

## The board's own terminal and Run

Every Orca orchestration Run needs a coordinator terminal, and a plugin worker has none. Without `--from`, Orca attributes the worker's orchestration calls to some live terminal, which can put the board's tasks into another session's Run, or bind a new Run to that session.

So the board opens one terminal tab of its own, **Orchestra Board**, which runs `inbox.ps1`. It binds a Run named "Orchestra Board" to that terminal and passes `--run` and `--from` on every start. Agent reports go to that Run and nowhere else. The tab opens without taking focus and says in one line what it is for. Orca gives the terminal a new handle when it restarts or reconnects while the tab stays open, so before opening another tab the board takes the newest **Orchestra Board** terminal left in the checkout and moves its Run there; it opens a new one only when there is none. It keeps one: any other **Orchestra Board** tab in the checkout is closed, unless it coordinates a Run. Closing the tab is fine, but the board does not wait for the next start: its watch (below) finds the tab gone at its next check, opens a new **Orchestra Board** tab within seconds and moves the board's Run there. When the Run itself is gone (`run_not_found`), the watch makes a new "Orchestra Board" Run. Both are recorded in `state/orchestra-board.json`; the tasks the board started are in `state/orchestra-runs.json`.

**The board reads its Run's mail as it arrives.** While the plugin is enabled, one `orca orchestration check --wait` waits on the board's Run as its terminal, for up to 10 minutes a call; when one ends (with mail or without), the next starts at once. The board takes the mail first, so Orca has nothing to type into a terminal as "You have 1 orchestration message". A check that fails starts again after a short back-off (2 s, doubling up to a minute); one that sends no keepalive for 60 seconds (Orca writes one every 15) is killed with the processes it started and replaced. Each check carries its own request ID (`--retry-request`); after the board kills one (deactivate, a new tab or team folder, no keepalive), the next check asks for that request again, so a batch Orca handed it just then is replayed and not lost. The watch stops when the plugin stops and starts again when it starts, so mail that came in meanwhile is read then. Each message is handled at once, through the card's queue:

- a **report** (`worker_done`): the board reads itself again and runs the card's next step, such as its review, without waiting for a refresh;
- a **question**: the board answers it (the person saw the question as a notice; decide from the spec, or stop with a failed `worker_done` that says what you need) and shows "<agent> asked: <question>";
- an **escalation** the worker sends itself, or any of Orca's own but the two below: a notification, and the card shows **Needs you** until its task settles;
- Orca's "ended its turn without sending worker_done" (payload `stopReason: "finished"`), which comes when a worker ends a turn while its checks run in the background and often reports minutes later: the card reads, in a neutral tone, "Paused: <agent> ended its turn without reporting", with the last line of its output in the details, and nobody is notified. The pause leaves the card when the worker reports, or when Orca shows it working again; after 15 minutes with neither (`worker-show` reports no activity), the card shows **Needs you** and you are notified, and that goes too if the worker works again. Orca reports only a dispatch's first idle turn until someone writes to it, so after the worker works again the board keeps watching the task, without a mark on the card, until it reports or settles: when the worker then shows no activity for 15 minutes from the last time it was seen working, the card shows **Needs you** and you are notified once. A consult the worker asked through the board counts as work while the consultant runs (the worker ends its turn to wait for the answer, as told), so the 15 minutes start again from the answer; a failed read of the worker's activity changes nothing. When the last output of an idle turn says the agent hit a usage limit with a reset time (a CLI in a terminal stops that way), it is a usage-limit pause instead;
- Orca's own escalation (an error or a stopped turn) that says the agent hit a **usage or session limit**; a worker's own escalation that mentions a limit (such as an API rate limit) asks for you as any other: the card reads "Paused: usage limit, resets <time>" (the time as the message says it, such as "6:40pm (Asia/Jakarta)"), with no red mark, and you are notified once however many copies Orca sends. One minute after the reset the board sends the dispatch one message, as the Run's coordinator (`orchestration send --to dispatch:<id>`), to continue where it stopped and finish with worker_done. A worker that hits the limit again sends a new escalation, and the board waits for that reset. When the message names no time, the card's details offer **Continue**, which sends that message.

Every work spec (in its **Consults and commits** section) and every review spec also tells the worker, whatever its CLI, to run long checks in the foreground or wait for them, and not to end its turn before worker_done, except right after it asks a question or a consult through the board, when ending the turn is how the answer arrives. A spec that started before the board wrote that rule keeps its text above `## Review`: its next rework gets the rule as a dispatch note.

Settings → Board → **Worker messages** says whether the board is watching its Run, with the time of the last message, or the last error.

**A worker that dies is noticed.** Every three minutes the board checks the dispatch of each In Progress task of its Run that sent no report (`worker-show`):

- Orca says the worker's process **exited** (liveness `exited`): the board stops the dispatch (`worker-stop`) and the card reads "Worker stopped: <agent> left no report". When Orca cannot confirm the stop (`stop_unknown`, which a gone terminal always gives), the board abandons the worker (`worker-abandon`), since Orca retries only a worker that is stopped, failed or abandoned; the stop counts once Orca says the worker is one of those. **Retry** in the card's details starts the same agent again on the same Orca task (its spec) and branch (`worker-start --task <task> --retry-of <dispatch>`).
- Orca **cannot verify** the worker (liveness `unverifiable`) and its terminal handle is stale (`orca terminal show` answers `terminal_handle_stale`): that is not proof, since after an Orca restart a live worker can look the same. The board stops nothing; the card reads "Worker not answering: <agent>", and **Stop and retry** in its details stops the dispatch and starts the agent again. The mark goes when the worker answers again or reports.
- A structured agent session has no terminal to show (`terminal_unsupported_for_agent_session`) and is never stopped.

A refresh only reads. Everything that changes a card (a start, an assign, a priority, a review, a verdict, an inbox task the picker assigns, a card whose dependencies are Done) waits its turn on that card, so two actions on one card never overlap. Before a start the board asks Orca: when the board's Run already has a task for the spec, or `state/orchestra-runs.json` or that Run shows a start of it in the last 10 minutes, the start is refused as already started; closing a card that has not started is refused the same way. An inbox task a person assigned, started or closed before the picker got to it is left alone and listed as changed on the board meanwhile. A repeated or cut-off request does not start a second worker once Orca has the task.

## Settings

| Setting | Default | |
|---|---|---|
| Team folder | empty: `.orca-team` in the focused workspace | Optional; see [The team folder](#the-team-folder). Also in the board under Settings → Board. |
| Auto refresh (seconds) | 60 | The board also refreshes when `tasks/`, `agents/`, `teams/` or `inbox/` change and when an agent's status changes. |
| Assess cards with Jev automatically | on | Ask Jev about cards whose brief or agents changed. |
| Jev model | `jev-latest` | |
| Desktop notifications | on | One switch for all, and one per kind: finished work and reviews, waits for you, Done, problems. Also in the board under Settings → Board. See [Notifications](#notifications). |

### Notifications

The board tells you what happens with the board closed, through Orca's desktop notifications (labeled with the plugin's name), and shows the same line as a toast when the board is open:

| Kind | When |
|---|---|
| Finished work and reviews | A worker reports ("<card>: <agent> finished round <n>; the review starts" or "…; waits for a reviewer"), or a review finishes with its verdict ("<card>: <agent> approves; ready to merge", "…requests changes", "…approves with changes"). The verdict is read from the review's report subject. |
| Waits for you | A card needs a reviewer you pick, a task from `inbox/` has no clear assignee, or a card whose dependencies are Done has no assignee or did not start. A report that already says "waits for a reviewer" is that notification. |
| Done | A card is Done: merged outside the board, or a verdict, with what the cleanup did. |
| Problems | A worker stopped or failed without a report, stopped answering, asked a question, escalated, or hit a usage limit; an idle turn after 15 minutes without a report or activity. A paused worker is not a problem until then. |

Each event is told once: the board keys it by the Orca task (or the card) and the event, and keeps the keys in its plugin storage, so a refresh, a reload or an Orca restart does not tell it again. A worker started again with **Retry** can fail, and be told about, again. The status bar item reads **Orchestra · <n> need you** in the warning tone while cards wait for you (a worker that needs you, a failed task, a reviewer or an assignee to pick), with each card and why in its tooltip; otherwise it shows the column counts. Clicking it opens the board.

## Access

The plugin is a `trusted-worker`: a Node process with your user's access. Capabilities: `workspace:read`, `workspace:write`, `agent:read`, `agent:launch` (Start session), `settings:own`, `storage:own`, `secrets:own` and `notifications:show` (desktop notifications labeled with the plugin's name).

Adding `notifications:show` changed the plugin's approval fingerprint: the first time you install or load this version, Orca asks you to approve the plugin once more.

It writes only inside the team folder: specs and review specs in `tasks/`, `team.json`, `agents/`, `teams/`, `state/`, `inbox/processed/` and `inbox/rejected/`, `CREATING-TASKS.md`, and `.trash/` for deleted prompts. One exception: Orca opens files of a workspace only, so when the team folder is outside every Orca workspace, **Open board** writes `Orchestra Board.orchestraboard` to `.orca-team` in the focused workspace. It runs `pwsh scripts/board.ps1` and the `orca` CLI (`terminal create`, `terminal list` and `terminal close` for its own terminal, `worktree list` and `worktree create` for a task's own branch and `worktree rm` once it is Merged (after `terminal list` shows no one else's agent in it and no recently active terminal), and `orchestration run-create`, `run-use`, `run-list`, `task-list`, `worker-start`, `check --wait` and `reply` for its own Run, `send` for a note to a worker's dispatch (such as the message to continue after a usage limit), `worker-show`, `terminal show`, `worker-stop` and `worker-abandon` for a worker of its Run that died without a report, `worker-list` and `worker-release` for a Done card's sessions), and `git` (read-only, apart from deleting a Merged task's branch that Orca kept). The landing check writes its patch to a temporary folder in `state/` and removes it after the check. It calls `api.typesafe.ai` only when a Jev key is saved.

## Development

```
orca-plugin.json   manifest
src/               the worker (loaded as TypeScript, no build) and logic shared with the UI
editor/            the built editor page; commit it after a UI change
ui/                the editor's source: React 19, shadcn/ui, Tailwind 4, dnd-kit, sonner
scripts/board.ps1  the column rules
inbox.ps1          what runs in the board's terminal
```

Orca counts every file in a development folder, including `node_modules`, so keep the UI's dependencies outside the plugin folder. A bun workspace one level up does that:

```sh
# in the folder that contains orchestra-board/
echo '{ "private": true, "workspaces": ["orchestra-board/ui"] }' > package.json
bun install --linker hoisted

cd orchestra-board
orca plugin types .        # writes .orca/types for type checking
orca plugin dev load .     # Orca asks for approval the first time

cd ui
bun run build              # writes ../editor/{index.html, main.js, main.css}
bun run typecheck

cd ..
orca plugin test .         # worker and shared-logic tests
orca plugin check .
orca plugin logs local.orchestra-board
```

Notes:

- `ui/bun.lock` is for a standalone `bun install` inside `ui/`, which works for building but puts `node_modules` in the plugin folder.
- Type checking `src/` needs Node's typings: extend `.orca/types/tsconfig.json` in a scratch tsconfig and add `node` to `types`.
- Orca reloads the plugin on every save in a development folder, so it can crash briefly while several files change. `orca plugin list` should show `running` when you are done.
- Never test drag moves on real specs: a start or a Changes requested move runs a real agent.

## Developing the board

You need this only if you develop the board while you use it on the board's own repository. If you install the board (`orca plugin install`), skip this section: an installed plugin runs from a copy in Orca's plugins folder, and Orca does not watch that copy.

**Why.** `orca plugin dev load <folder>` reloads the plugin whenever any file in that folder changes, and there is no way to exclude a path. When the team folder (`.orca-team`) sits inside the dev-loaded checkout, every verdict, history file, spec and state file the board writes restarts the board in the middle of what it is doing. You see "worker disconnected before responding", worker starts that never happen, and "plugin is not enabled with current consent" on storage writes. Settings → Board warns when the team folder is inside the board's own plugin folder.

**The fix.** Dev-load a runtime folder, a detached worktree of your branch, and leave the team folder in the checkout. The **Team folder** setting keeps pointing at `<checkout>/.orca-team`, and the board finds its scripts in the folder it runs from, so the board's writes never reload it. `scripts/dev-runtime.ps1` (PowerShell 7) sets this up:

```powershell
pwsh scripts/dev-runtime.ps1 setup    # create or update the runtime, unload the checkout, load the runtime, probe
pwsh scripts/dev-runtime.ps1 update   # move the runtime to the branch's commit: the board reloads once
pwsh scripts/dev-runtime.ps1 status   # the dev-loaded folder, the runtime's commit against the branch, the probe
pwsh scripts/dev-runtime.ps1 remove   # unload the runtime, load the checkout back (it asks first), remove the worktree
```

- `setup` creates the worktree (`git worktree add --detach`), or moves it when it exists, runs `orca plugin dev unload` for every loaded worktree of the repository other than the runtime (the checkout, or a runtime set up somewhere else), and `orca plugin dev load` for the runtime. When Orca needs approval, the script shows what it would grant and asks you; it passes `--approve` only after a yes.
- The probe writes `.dev-runtime-probe.tmp` in the team folder, waits for Orca to notice it, checks that the plugin's `devChangeCount` (`orca plugin list --json`) did not move, and then deletes the file. That file is the only thing the script writes in the team folder.
- **Run `update` after each merge.** The runtime does not follow your branch by itself.
- Options: `-Repo` (default: the repository the script is in), `-Runtime` (default: `<repo>-runtime`, next to the checkout), `-Ref` (default: the checkout's current branch) and `-TeamFolder` for the probe (default: `<repo>/.orca-team`).
