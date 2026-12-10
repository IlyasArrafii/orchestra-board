// A rule every brief the board writes, and ORCHESTRA.md, carries word for word: written once, so a change of wording
// reaches every brief and a test pins it in one place. It lives here rather than with the specs (task-actions.ts)
// because the guide's writer (inbox.ts) must not import that module, which imports inbox.ts itself. Pure.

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
