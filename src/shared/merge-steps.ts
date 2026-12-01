// The Merge section's steps as a person reads them: in groups (Ready to land, Checks on the merge result, Merge, and
// the Cleanup after them), each with its outcome, and a check's command without the folder of the program it runs.
import type { CleanupPart, CleanupResult, MergeStep } from '../protocol'

export type MergeGroupId = 'ready' | 'checks' | 'merge'

/**
 * One group of steps. `state` is the group's outcome: failed when a step failed, running while one runs (or some
 * passed and the rest wait), passed when all passed, skipped when it ended with steps that never ran (nothing
 * running, waiting or failed: the board stopped mid-run). `passed` of `steps.length` passed; `ms` is the steps'
 * total time, null when none was timed. `open`: whether the group shows its steps before a
 * click (the Merge group is always one open row). `failed` is the index of its failed step in `steps`.
 */
export type MergeGroup = {
  id: MergeGroupId
  name: string
  steps: MergeStep[]
  state: MergeStep['state']
  passed: number
  ms: number | null
  open: boolean
  failed: number | null
}

const GROUP_NAME: Record<MergeGroupId, string> = { ready: 'Ready to land', checks: 'Checks on the merge result', merge: 'Merge' }
const ORDER: MergeGroupId[] = ['ready', 'checks', 'merge']

/**
 * The group of each step, by its kind. A card merged before the trial merge and the merge were told apart saved both
 * as `merge`: the first is the trial merge (a check), a later one the merge.
 */
export function stepGroups(steps: MergeStep[]): MergeGroupId[] {
  let trialSeen = false
  return steps.map((entry) => {
    if (entry.kind === 'shape') return 'ready'
    if (entry.kind === 'land') return 'merge'
    if (entry.kind === 'merge') {
      if (trialSeen) return 'merge'
      trialSeen = true
    }
    return 'checks'
  })
}

function groupState(steps: MergeStep[]): MergeStep['state'] {
  const has = (state: MergeStep['state']) => steps.some((entry) => entry.state === state)
  if (has('failed')) return 'failed'
  if (has('running')) return 'running'
  if (steps.every((entry) => entry.state === 'passed')) return 'passed'
  // Some passed and the next waits for its turn: the group is still running.
  if (has('pending')) return has('passed') ? 'running' : 'pending'
  // Nothing runs or waits, and some never ran (the board stopped mid-run): the group ended without finishing.
  return 'skipped'
}

/** The steps in their groups, in order; a group shows once it has a step, so the groups fill in as Approve & merge runs. */
export function mergeGroups(steps: MergeStep[]): MergeGroup[] {
  const ids = stepGroups(steps)
  return ORDER.flatMap((id) => {
    const own = steps.filter((_, index) => ids[index] === id)
    if (!own.length) return []
    const state = groupState(own)
    const timed = own.filter((entry) => entry.ms !== null)
    const failed = own.findIndex((entry) => entry.state === 'failed')
    return [
      {
        id,
        name: GROUP_NAME[id],
        steps: own,
        state,
        passed: own.filter((entry) => entry.state === 'passed').length,
        ms: timed.length ? timed.reduce((sum, entry) => sum + (entry.ms ?? 0), 0) : null,
        // A group whose steps all passed folds; the Merge group is one row and never folds.
        open: id === 'merge' || state !== 'passed',
        failed: failed === -1 ? null : failed
      }
    ]
  })
}

/** One line of the Cleanup step: its part, a tick (`done`, `none`) or its reason (`kept`), and the whole account for its tooltip. */
export type CleanupLine = { label: 'Sessions' | 'Worktree' | 'Branch'; state: CleanupPart['state']; text: string; title: string }

/**
 * The Cleanup step's lines, one per part. The text names no dispatch ID: the sessions Orca kept show their reasons,
 * and the tooltip lists each with its ID, next to the ones that had moved to a later round (a result saved before the
 * board recorded those IDs has their count only, and shows as it did).
 */
export function cleanupLines(result: CleanupResult): CleanupLine[] {
  const { sessions } = result
  const kept = sessions.kept.length ? `${sessions.kept.length} kept open (${[...new Set(sessions.kept.map((entry) => entry.reason))].join('; ')})` : ''
  const closed = sessions.closed ? `closed ${sessions.closed}` : ''
  const moved = sessions.moved ? `${sessions.moved} moved to a later round` : ''
  const movedIds = (sessions.movedIds ?? []).map((dispatchId) => `${dispatchId}: moved to a later round`)
  const sessionLine: CleanupLine = sessions.error
    ? { label: 'Sessions', state: 'kept', text: "kept open: Orca's worker list could not be read", title: sessions.error }
    : {
        label: 'Sessions',
        state: kept ? 'kept' : closed || moved ? 'done' : 'none',
        text: [closed, moved, kept].filter(Boolean).join(', ') || 'none was open',
        title: [...movedIds, ...sessions.kept.map((entry) => `${entry.dispatchId}: ${entry.reason}`)].join('\n')
      }
  const line = (label: 'Worktree' | 'Branch', part: CleanupPart, done: string): CleanupLine => ({
    label,
    state: part.state,
    text: part.state === 'done' ? [done, part.reason].filter(Boolean).join(', ') : part.state === 'kept' ? `kept: ${part.reason}` : part.reason || 'none',
    title: part.detail
  })
  return [sessionLine, line('Worktree', result.worktree, 'removed'), line('Branch', result.branch, 'deleted')]
}

/**
 * The Cleanup group's row: its outcome, how many of its parts passed of how many (null when the row shows no count),
 * and whether it shows its lines before a click.
 */
export type CleanupGroup = {
  /**
   * `passed`: every part is done or had nothing to do, with nothing left to clean up; `kept`: a part stayed, or the
   * card still holds something; `waiting`: the cleanup waits for the lead's runs, so nothing was cleaned up yet.
   */
  state: 'passed' | 'kept' | 'waiting'
  /** The parts that passed (a part `done` or `none`); null when there is no count to show. */
  passed: number | null
  /** How many parts the cleanup has; null when there is no count to show. */
  total: number | null
  open: boolean
}

/**
 * The Cleanup group as the section draws it: a part `done` or `none` counts as passed, a `kept` one does not, so a
 * cleanup that kept something opens with its reason in view and one that removed everything folds. The card still
 * holding something keeps it open, since Clean up sits on its row. A cleanup that waits for the lead's runs is open
 * with no count and is not passed: nothing was cleaned up yet. A card merged before the cleanup was kept part by part
 * has no parts to count, so its sentence shows in an open group with no count.
 */
export function cleanupGroup(result: CleanupResult | null | undefined, { left, waiting = false }: { left: boolean; waiting?: boolean }): CleanupGroup {
  if (waiting) return { state: 'waiting', passed: null, total: null, open: true }
  if (!result) return { state: left ? 'kept' : 'passed', passed: null, total: null, open: true }
  const lines = cleanupLines(result)
  const passed = lines.filter((line) => line.state !== 'kept').length
  return { state: passed === lines.length && !left ? 'passed' : 'kept', passed, total: lines.length, open: passed < lines.length || left }
}

/** What a program's file name drops to show its name: the extensions Windows runs a program by. */
const PROGRAM_EXTENSION = /\.(exe|cmd|bat|com|ps1)$/i
/** An absolute path: a drive (`C:\` or `C:/`), a UNC share (`\\server`), or POSIX `/`. */
const ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/

/**
 * A check's command as the Merge section shows it: when it starts with an absolute path to a program (quoted or not),
 * the program's name without its folder and extension, then its arguments. Any other command shows as it is. For
 * display only: the command that runs, and the one the board saves, stay whole.
 */
export function shortCommand(command: string): string {
  const trimmed = command.trimStart()
  const quoted = trimmed.startsWith('"')
  const end = quoted ? trimmed.indexOf('"', 1) : trimmed.search(/\s/)
  if (quoted && end === -1) return command
  const program = quoted ? trimmed.slice(1, end) : end === -1 ? trimmed : trimmed.slice(0, end)
  if (!ABSOLUTE.test(program)) return command
  const name = program.split(/[\\/]/).pop()?.replace(PROGRAM_EXTENSION, '') ?? ''
  if (!name) return command
  const rest = end === -1 ? '' : trimmed.slice(quoted ? end + 1 : end).trim()
  return rest ? `${name} ${rest}` : name
}
