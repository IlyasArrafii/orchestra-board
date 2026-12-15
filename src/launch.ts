// What an agent starts with: its CLI, model and effort from team.json (Settings → Agents). Every start builds its
// arguments here (worker-start for tasks and reviews, `orca agent launch` for Start session, and the CLI's `session` for
// the orchestra-board command), so a change in Settings applies to the next start, whichever way it comes.
import type { Agent } from './protocol'

export type LaunchAgent = Pick<Agent, 'name' | 'agent' | 'model' | 'effort'>

/** What a start runs on: the effort only with a model, since Orca refuses --effort without --model. */
export type LaunchSettings = { cli: string; model: string | null; effort: string | null }

/**
 * The CLIs the orchestra-board CLI's `session` starts itself, with the flags each one takes for a model and for an effort. Codex reads its
 * effort from the `model_reasoning_effort` setting; Gemini has no effort flag, so it starts without the effort.
 */
const CLI_FLAGS: Record<string, { model: (id: string) => string[]; effort: ((level: string) => string[]) | null }> = {
  claude: { model: (id) => ['--model', id], effort: (level) => ['--effort', level] },
  codex: { model: (id) => ['--model', id], effort: (level) => ['-c', `model_reasoning_effort=${level}`] },
  gemini: { model: (id) => ['--model', id], effort: null }
}

/** The CLIs the orchestra-board CLI's `session` can start with a first message. */
export const SCRIPT_CLIS = Object.keys(CLI_FLAGS)

/** The CLIs `session` starts without the agent's effort, because they take no effort flag. */
export const CLIS_WITHOUT_EFFORT = SCRIPT_CLIS.filter((cli) => !CLI_FLAGS[cli].effort)

/** A start the team cannot make, such as one of the lead: the board shows it as a refused request. */
export class LaunchError extends Error {
  code = 'invalid_params'
}

export function launchSettings(agent: LaunchAgent): LaunchSettings {
  if (!agent.agent) throw new LaunchError(`${agent.name} is the lead and is never started as a worker. Pick another agent.`)
  const model = agent.model || null
  return { cli: agent.agent, model, effort: model ? agent.effort || null : null }
}

/**
 * The CLI, model and effort arguments of an agent's start. `orca` is what `orca orchestration worker-start` and
 * `orca agent launch` take (`--agent`, `--model`, `--effort`); `cli` is the agent CLI's own command line, CLI first,
 * with the flags that CLI takes (none for a CLI `session` does not know, and no effort for one without the flag).
 */
export function launchFlags(agent: LaunchAgent, target: 'orca' | 'cli' = 'orca'): string[] {
  const { cli, model, effort } = launchSettings(agent)
  if (target === 'orca') return ['--agent', cli, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]
  const flags = CLI_FLAGS[cli]
  if (!flags) return [cli]
  return [cli, ...(model ? flags.model(model) : []), ...(effort && flags.effort ? flags.effort(effort) : [])]
}
