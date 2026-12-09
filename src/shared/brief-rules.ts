// A rule every brief the board writes, and ORCHESTRA.md, carries word for word: written once, so a change of wording
// reaches every brief and a test pins it in one place. It lives here rather than with the specs (task-actions.ts)
// because the guide's writer (inbox.ts) must not import that module, which imports inbox.ts itself. Pure.

/**
 * Several agents work on one machine at once: a process stopped by its image name, by a match on its command line, or
 * by an ID copied from a process list also ends another agent's run of a suite, a build or a check, and to that agent
 * it reads as a crash with no failing test. A process list shows every session's processes and never says which agent
 * one belongs to, so an ID read from it is not an ID the agent holds. So a brief says to stop only by the process ID
 * the agent got when it started that process.
 */
export const STOP_PROCESSES_RULE =
  'Stop only processes you started yourself, by the process ID you got when you started each one. ' +
  "Never stop a process you found by name, by a match on its command line or in a list of running processes, even by its ID: such a list shows every session's processes on the machine, other agents' work runs there too, and such a stop ends it."
