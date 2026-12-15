// Rules the board writes into its briefs word for word: written once, so a change of wording reaches every brief and a
// test pins it in one place. They live here rather than with the specs (task-actions.ts) because the guide's writer
// (inbox.ts) must not import that module, which imports inbox.ts itself. Pure.

/**
 * Several agents work on one machine at once: a process stopped by its image name, by a match on its command line, or
 * by an ID copied from a process list also ends another agent's run of a suite, a build or a check, and to that agent
 * it reads as a crash with no failing test. An ID got at a start is often a shell's: the real work runs as its child
 * processes, which keep running when only the shell stops. So a brief says to stop a process only by the ID the agent
 * got when it started it, in one stop that also ends its children, and never to find a child in a process list and
 * stop it by its ID: such a list shows every session's processes and never says which agent one belongs to.
 */
export const STOP_PROCESSES_RULE =
  'Stop only processes you started yourself, each by the process ID you got when you started it, in one stop that also ends its child processes, which keep running when only it stops. ' +
  "Never stop a process you found by name, by a match on its command line or in a list of running processes, even by its ID and even when it is a child of yours: such a list shows every session's processes on the machine, other agents' work runs there too, and such a stop ends it."

/**
 * Every brief that ends in a worker_done carries this word for word: it says how the report reaches the board, so the
 * body Orca stores, and the full report file the board copies into the card, are always the ones the agent wrote for
 * its own task. A report written to a fixed name, or to a path a shell and the program that reads it resolve
 * differently, can send as the task's report, or be read as its full report, a file of that name another task left,
 * with nothing failing and neither the agent nor the board noticing.
 */
export const REPORT_FILE_RULE =
  'Give worker_done its report with `--body`. If you pass it in a file instead (`--body-file`) or name a full report file (`--report-path`), write a new file for this report, with your task ID in its name, and give the flag you use the same full path you wrote it to, in the form your operating system uses (on Windows, with its drive letter), never a `/tmp/…` path: ' +
  'on Windows a shell and the program that reads the file can read `/tmp` as two different folders, and a file of that name that another task left is then sent, as your report, or read as your full report file.'
