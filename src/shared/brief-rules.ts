// A rule every brief the board writes, and ORCHESTRA.md, carries word for word: written once, so a change of wording
// reaches every brief and a test pins it in one place. It lives here rather than with the specs (task-actions.ts)
// because the guide's writer (inbox.ts) must not import that module, which imports inbox.ts itself. Pure.

/**
 * Several agents work on one machine at once: a process stopped by its image name, or by a match on its command line,
 * also ends another agent's run of a suite, a build or a check, and to that agent it reads as a crash with no failing
 * test. So a brief says to stop by the process ID its own command printed or its tool returned.
 */
export const STOP_PROCESSES_RULE =
  'Stop only processes you started yourself, by the process ID you hold (the one your command printed or your tool returned). ' +
  "Never stop processes found by name or by a match on their command line: other agents' work runs on the same machine, and such a stop ends it too."
