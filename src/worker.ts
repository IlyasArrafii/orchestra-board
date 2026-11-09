// Orchestra Board's worker: keeps the board fresh, answers the editor, edits team.json and the prompt files
// for Settings, runs Jev decisions, and drives the status bar item. It stays running while the plugin
// is enabled, because the plugin has a status bar item.
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { detectAgents } from './agents-detect'
import { boardSignature, childEnv, countColumns, emptySnapshot, lightItem, resolveTeamFolder, runBoard, statusBarView } from './board-source'
import { DecisionEngine } from './decisions'
import { archiveInboxFile, ensureGuide, INBOX_DIR, INBOX_QUIET_MS, inboxBrief, parseInboxTask, readInbox, sessionPrompt } from './inbox'
import { DEFAULT_MODEL } from './jev'
import { stepTimer } from './timing'
import type { BoardItem, BoardResult, BoardSnapshot, DetectedAgent, TeamConfig, TeamState } from './protocol'
import { boardFileTarget, checkTeamFolder, defaultTeamFolder, focusedWorkspace, folderSuggestions, ownerOf, TEAM_DIR, type WorkspaceEntry } from './setup'
import { editableBeforeStart, planMove, rankedFits, resolveAgentRef } from './shared/model'
import {
  appendReview,
  assignSpec,
  briefTemplate,
  createReviewSpec,
  createSpec,
  createTaskWorktree,
  drainBoardInbox,
  ensureBoardHome,
  readBoardHome,
  readSpecBranch,
  repoBranches,
  recordRun,
  setPriority,
  setSpecBranch,
  setSpecLine,
  specPathOf,
  startWorker,
  worktreeSelector,
  type BoardHome
} from './task-actions'
import { agentIdAfterSave, DEFAULT_BOARD, deleteAgent, deleteTeam, exportTeam, importTeam, readConfig, readTeamState, saveAgent, saveBoard, saveTeam } from './team-store'

const CACHE_MS = 5_000
const AGENT_EVENT_DELAY_MS = 5_000
const FILE_EVENT_DELAY_MS = 1_500
const DEFAULT_REFRESH_SECONDS = 60
const MIN_REFRESH_SECONDS = 15
/** What the board shows before a team folder is set. */
const NO_TEAM: TeamState = { config: { version: 1, roles: [], teams: [], agents: [], board: DEFAULT_BOARD }, prompts: { agents: {}, teams: {} }, specCounts: {} }
const BOARD_FILE_TEXT = '{ "note": "Opened by the Orchestra Board plugin. The content of this file is not used." }\n'
const STATUS_ITEM = 'summary'
const TOKEN_SECRET = 'jevToken'
const SPEC_FILE = /^tasks\/[^/\\]+\.md$/
const WATCHED = ['tasks', 'agents', 'teams', INBOX_DIR]
const DETECT_CACHE_MS = 10 * 60_000
/** Jev's pick is applied (new task, or a start with no assignee) only when it is this clear. */
const JEV_ASSIGN_PROBABILITY = 0.6
const JEV_ASSIGN_CONFIDENCE = 0.5

const disposers: Array<() => void> = []

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Team-store and validation errors reach the editor as `invalid_params` with their message. */
function asHostError(error: unknown): Error {
  const code = (error as { code?: unknown }).code
  return codedError(typeof code === 'string' ? code : 'action_failed', errorMessage(error))
}

export default function activate(orca: OrcaWorkerApi): void {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let cache: BoardResult | null = null
  let fullItems = new Map<string, BoardItem>()
  let teamState: TeamState | null = null
  let inflight: Promise<BoardResult> | null = null
  let signature = ''
  let pending: ReturnType<typeof setTimeout> | null = null
  let interval: ReturnType<typeof setInterval> | null = null
  const watchers: FSWatcher[] = []
  let watchedKey = ''

  const engine = new DecisionEngine({
    token: async () => (await orca.secrets.get(TOKEN_SECRET)) || null,
    model: async () => {
      const value = await orca.settings.get('jevModel')
      return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_MODEL
    },
    auto: async () => (await orca.settings.get('jevAuto')) !== false,
    protection: async () => {
      try {
        return (await orca.host.call('secrets.protection')).status
      } catch {
        return 'unknown'
      }
    },
    storage: orca.storage as never,
    fetch: globalThis.fetch as never,
    log: (message) => orca.log(message),
    changed: () => void republish(),
    status: (status) => orca.panels.post('jev.changed', status)
  })
  const ready = engine.init().catch((error) => orca.log(`Jev cache could not be read: ${errorMessage(error)}`))

  /**
   * The files the team folder keeps for agents: CREATING-TASKS.md, sessions/, session.ps1, ORCHESTRA.md (the
   * orchestra-board command, which names this plugin's board.ps1) and its Claude Code skill in the repository.
   */
  function writeTeamFiles(folder: string, config: TeamConfig): Promise<void> {
    return ensureGuide(folder, { board: config.board, agents: config.agents, boardScript: join(pluginRoot, 'scripts', 'board.ps1') })
  }

  // Work still in flight when the worker stops (a dev reload, Orca quitting) must not start timers or watchers
  // afterwards: they would keep the process alive and the team folder locked.
  let stopped = false
  disposers.push(() => {
    stopped = true
    if (pending) clearTimeout(pending)
    if (interval) clearInterval(interval)
    for (const watcher of watchers.splice(0)) watcher.close()
    engine.stop()
  })

  /** Null until the team folder is set: by Open board, the first saved agent or team, or the setting. */
  async function teamFolder(): Promise<string | null> {
    return resolveTeamFolder(await orca.settings.get('teamFolder'))
  }

  /** For cards that already exist, so their folder does too. */
  async function requireFolder(): Promise<string> {
    const folder = await teamFolder()
    if (!folder) throw codedError('invalid_params', 'The board has no team folder yet. Add an agent in Settings first.')
    return folder
  }

  /** Orca's workspaces and the focused one. */
  async function workspaces(): Promise<{ all: WorkspaceEntry[]; focused: WorkspaceEntry | null }> {
    const { workspaces: all } = await orca.host.call('workspace.list')
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    return { all, focused: focusedWorkspace(context, all) }
  }

  /**
   * The team folder, set to <focused workspace>/.orca-team the first time the board needs one, so a new
   * user goes straight to Settings and adds agents. Settings → Board can move it later.
   */
  let adopting: Promise<string> | null = null
  async function ensureFolder(known?: { all: WorkspaceEntry[]; focused: WorkspaceEntry | null }): Promise<string> {
    const folder = await teamFolder()
    if (folder) return folder
    adopting ??= (async () => {
      const { all, focused } = known ?? (await workspaces())
      const next = defaultTeamFolder(all, focused)
      if (!next) throw codedError('invalid_params', `Focus the workspace your agents work in (the team is saved in its ${TEAM_DIR} folder), or pick a folder in Settings → Board.`)
      await mkdir(next, { recursive: true })
      await orca.settings.set('teamFolder', next)
      orca.log(`Team folder set to ${next}`)
      return next
    })().finally(() => {
      adopting = null
    })
    return adopting
  }

  // Throttle, not debounce: agent status events can arrive every second, and a debounce would never fire.
  function schedule(delayMs: number): void {
    if (pending || stopped) return
    pending = setTimeout(() => {
      pending = null
      void load(true)
    }, delayMs)
  }

  /** Watches tasks/, agents/ and teams/; a new team gets them later, so watch again when one appears. */
  function watchFolder(folder: string | null): void {
    if (stopped) return
    const present = folder ? WATCHED.filter((name) => existsSync(join(folder, name))) : []
    const key = folder ? `${folder}|${present.join(',')}` : ''
    if (key === watchedKey) return
    for (const watcher of watchers.splice(0)) watcher.close()
    watchedKey = key
    if (!folder) return
    for (const name of present) {
      const path = join(folder, name)
      try {
        watchers.push(watch(path, () => schedule(FILE_EVENT_DELAY_MS)))
      } catch (error) {
        orca.log(`Cannot watch ${path}: ${errorMessage(error)}`)
      }
    }
  }

  async function updateStatusBar(result: BoardResult): Promise<void> {
    try {
      await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...statusBarView(result) })
    } catch (error) {
      orca.log(`statusBar.update failed: ${errorMessage(error)}`)
    }
  }

  function snapshotFrom(base: Pick<BoardSnapshot, 'generatedAt' | 'teamFolder' | 'columns'>, state: TeamState): BoardSnapshot {
    return {
      ...base,
      items: [...fullItems.values()].map(lightItem),
      agents: state.config.agents,
      teams: state.config.teams,
      board: state.config.board,
      decisions: engine.current()
    }
  }

  function post(result: BoardResult): void {
    const next = result.ok
      ? `${result.snapshot.teamFolder}\n${boardSignature(result.snapshot.items)}\n${JSON.stringify(result.snapshot.decisions)}\n${JSON.stringify(result.snapshot.agents)}\n${JSON.stringify(result.snapshot.board)}`
      : `error:${result.error}`
    if (next === signature) return
    signature = next
    orca.panels.post('board.changed', { loadedAt: result.loadedAt, counts: result.ok ? countColumns(result.snapshot.items) : null })
  }

  /** Rebuild the snapshot from memory (new decision, team edit) without running board.ps1. */
  async function republish(): Promise<void> {
    if (!cache?.ok || !teamState) return
    cache = { ok: true, snapshot: snapshotFrom(cache.snapshot, teamState), loadedAt: Date.now() }
    post(cache)
  }

  async function refresh(): Promise<BoardResult> {
    await ready
    const folder = await teamFolder()
    let result: BoardResult
    try {
      // No team folder yet: an empty board, which points to Settings.
      const [script, state] = folder ? await Promise.all([runBoard(folder, join(pluginRoot, 'scripts', 'board.ps1')), readTeamState(folder)]) : [emptySnapshot(null), NO_TEAM]
      fullItems = new Map(script.items.map((item) => [item.key, item]))
      teamState = state
      await engine.setContext(script.items, state.config.agents, state.prompts.agents)
      result = { ok: true, snapshot: snapshotFrom(script, state), loadedAt: Date.now() }
      watchFolder(folder)
    } catch (error) {
      result = { ok: false, error: errorMessage(error), teamFolder: folder, loadedAt: Date.now() }
      orca.log(`Board refresh failed: ${result.error}`)
    }
    cache = result
    if (stopped) return result
    void updateStatusBar(result)
    post(result)
    if (result.ok && folder) {
      void engine.enqueue()
      void drainInbox()
      void importInbox(folder)
      void startReady(folder)
    }
    return result
  }

  function load(force: boolean): Promise<BoardResult> {
    if (!force && cache && Date.now() - cache.loadedAt < CACHE_MS) return Promise.resolve(cache)
    if (inflight) return inflight
    inflight = refresh().finally(() => {
      inflight = null
    })
    return inflight
  }

  async function startInterval(): Promise<void> {
    const configured = Number(await orca.settings.get('refreshSeconds'))
    const seconds = Math.max(MIN_REFRESH_SECONDS, Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REFRESH_SECONDS)
    if (stopped) return
    if (interval) clearInterval(interval)
    interval = setInterval(() => void load(true), seconds * 1000)
  }

  async function openInOrca(absolutePath: string, known?: WorkspaceEntry): Promise<boolean> {
    const owner = known ?? ownerOf(absolutePath, (await orca.host.call('workspace.list')).workspaces)
    if (!owner) {
      throw codedError('action_failed', `No Orca workspace contains ${absolutePath}`)
    }
    const inside = relative(owner.path, absolutePath).replace(/\\/g, '/')
    try {
      await orca.host.call('editor.open', { workspaceId: owner.id, path: inside })
    } catch (first) {
      // Older hosts may want the absolute path; keep the first error if that fails too.
      try {
        await orca.host.call('editor.open', { workspaceId: owner.id, path: absolutePath })
      } catch {
        throw first
      }
    }
    return true
  }

  /** After a team edit: new agents, prompts and colours, and every decision they touch goes stale. */
  async function afterTeamChange(state: TeamState): Promise<TeamState> {
    teamState = state
    await engine.setContext([...fullItems.values()], state.config.agents, state.prompts.agents)
    await republish()
    void engine.enqueue()
    return state
  }

  async function teamCall(run: (folder: string) => Promise<TeamState>): Promise<TeamState> {
    try {
      const hadFolder = Boolean(await teamFolder())
      const folder = await ensureFolder()
      const state = await afterTeamChange(await run(folder))
      // A new, renamed or removed agent changes sessions/<id>.md and CREATING-TASKS.md.
      await writeTeamFiles(folder, state.config)
      if (!hadFolder) void load(true)
      return state
    } catch (error) {
      throw asHostError(error)
    }
  }

  orca.panels.handle('board.load', (input) => load(Boolean(input?.force)))

  orca.panels.handle('board.item', async (input) => {
    if (!fullItems.size) await load(false)
    return { item: fullItems.get(String(input?.key ?? '')) ?? null }
  })

  orca.panels.handle('board.openSpec', async (input) => {
    const specFile = typeof input?.specFile === 'string' ? input.specFile : ''
    if (!SPEC_FILE.test(specFile)) {
      throw codedError('invalid_params', 'specFile must look like tasks/<name>.md')
    }
    return { opened: await openInOrca(join(await requireFolder(), specFile)) }
  })

  orca.panels.handle('board.setup', async () => {
    const folder = await teamFolder()
    try {
      const { all, focused } = await workspaces()
      return { teamFolder: folder, suggestions: folderSuggestions(all, focused) }
    } catch (error) {
      orca.log(`Change folder could not list workspaces: ${errorMessage(error)}`)
      return { teamFolder: folder, suggestions: [] }
    }
  })

  orca.panels.handle('board.setTeamFolder', async (input) => {
    let folder: string
    try {
      folder = checkTeamFolder(String(input?.path ?? ''))
      await mkdir(folder, { recursive: true })
    } catch (error) {
      throw asHostError(error)
    }
    await orca.settings.set('teamFolder', folder)
    // A refresh already running read the old folder; wait it out so this one reads the new folder.
    if (inflight) await inflight.catch(() => undefined)
    await load(true)
    return { teamFolder: folder }
  })

  orca.panels.handle('team.load', async () => {
    try {
      const folder = await teamFolder()
      return folder ? await readTeamState(folder) : NO_TEAM
    } catch (error) {
      throw asHostError(error)
    }
  })
  // A rename gives the agent a new ID and renames its specs, so it waits until none of its tasks is running.
  orca.panels.handle('team.saveAgent', (input) =>
    teamCall(async (folder) => {
      const create = Boolean(input.create)
      const before = String(input.agent?.id ?? '')
      const after = create ? before : agentIdAfterSave(await readConfig(folder), input.agent, false)
      if (!create && after !== before) {
        const busy = [...fullItems.values()].filter((item) => item.persona === before && (item.column === 'In Progress' || item.state === 'queued-deps' || item.state === 'queued-ready'))
        if (busy.length) throw codedError('invalid_params', `${input.agent?.name ?? before} has ${busy.length} task(s) running or queued in Orca. Rename after they report, since the rename renames their spec files.`)
      }
      const state = await saveAgent(folder, input.agent, String(input.prompt ?? ''), create)
      if (!create && after !== before) void load(true)
      return state
    })
  )
  orca.panels.handle('team.deleteAgent', (input) => teamCall((folder) => deleteAgent(folder, String(input.id))))
  orca.panels.handle('team.saveTeam', (input) => teamCall((folder) => saveTeam(folder, input.team, String(input.prompt ?? ''), Boolean(input.create))))
  orca.panels.handle('team.deleteTeam', (input) => teamCall((folder) => deleteTeam(folder, String(input.id))))
  // teamCall rewrites CREATING-TASKS.md and the session briefs, which say who picks the agents.
  orca.panels.handle('team.saveBoard', (input) => teamCall((folder) => saveBoard(folder, input.board ?? {})))
  orca.panels.handle('team.export', async () => {
    try {
      return await exportTeam(await requireFolder())
    } catch (error) {
      throw asHostError(error)
    }
  })
  orca.panels.handle('team.import', async (input) => {
    try {
      const folder = await ensureFolder()
      const result = await importTeam(folder, input?.data)
      await afterTeamChange(result.state)
      await writeTeamFiles(folder, result.state.config)
      void load(true)
      return result
    } catch (error) {
      throw asHostError(error)
    }
  })

  orca.panels.handle('jev.status', () => engine.status())
  orca.panels.handle('jev.setToken', async (input) => {
    const token = String(input?.token ?? '').trim()
    if (!token || /\s/.test(token)) throw codedError('invalid_params', 'Paste the TypeSafe API key without spaces.')
    await orca.secrets.set(TOKEN_SECRET, token)
    void engine.enqueue()
    return engine.status()
  })
  orca.panels.handle('jev.clearToken', async () => {
    await orca.secrets.delete(TOKEN_SECRET)
    return engine.status()
  })
  orca.panels.handle('jev.test', () => engine.test())
  orca.panels.handle('jev.assess', async (input) => {
    if (!fullItems.size) await load(false)
    const { decision, error } = await engine.assess(String(input?.key ?? ''))
    return { decision, error }
  })
  orca.panels.handle('jev.assessAll', async (input) => {
    await engine.enqueue(Boolean(input?.all), false)
    return engine.status()
  })

  let detected: { at: number; agents: DetectedAgent[] } | null = null
  orca.panels.handle('agents.detect', async (input) => {
    try {
      if (!detected || input?.refresh || Date.now() - detected.at > DETECT_CACHE_MS) {
        detected = { at: Date.now(), agents: await detectAgents(childEnv(process.env)) }
      }
      return { agents: detected.agents, error: null }
    } catch (error) {
      return { agents: [], error: errorMessage(error) }
    }
  })

  orca.panels.handle('task.branches', async () => {
    const folder = await teamFolder()
    if (!folder) return { current: null, branches: [] }
    try {
      return await repoBranches(childEnv(process.env), dirname(folder))
    } catch (error) {
      orca.log(`Branches not listed: ${errorMessage(error)}`)
      return { current: null, branches: [] }
    }
  })

  orca.panels.handle('task.template', async () => {
    const folder = await teamFolder()
    return { brief: folder ? await briefTemplate(folder) : '' }
  })

  /** The board's own terminal and Run (state/orchestra-board.json), one setup at a time. */
  let homeChain: Promise<unknown> = Promise.resolve()
  function boardHome(folder: string): Promise<BoardHome> {
    const next = homeChain.catch(() => undefined).then(() => ensureBoardHome(childEnv(process.env), { teamFolder: folder, repoRoot: dirname(folder), inboxScript: join(pluginRoot, 'inbox.ps1') }))
    homeChain = next
    return next
  }

  /** After each refresh: mark the board Run's messages read and answer questions (see drainBoardInbox). */
  let draining = false
  let lastDrainError = ''
  async function drainInbox(): Promise<void> {
    if (draining) return
    draining = true
    try {
      const folder = await teamFolder()
      if (!folder) return
      const home = await readBoardHome(folder)
      if (!home.terminal || !home.runId) return
      for (const message of await drainBoardInbox(childEnv(process.env), { terminal: home.terminal, runId: home.runId })) {
        if (message.type === 'question') orca.log(`Answered a question from task ${message.payload?.taskId ?? '?'}: ${message.subject ?? ''}`)
      }
      lastDrainError = ''
    } catch (error) {
      // A closed board terminal fails here until the next start opens a new one; say so once.
      const message = errorMessage(error)
      if (message !== lastDrainError) orca.log(`Board inbox not read: ${message}`)
      lastDrainError = message
    } finally {
      draining = false
    }
  }

  /** The card as the board last saw it; actions refuse cards that are gone or changed state. */
  async function currentItem(key: string): Promise<BoardItem> {
    const result = await load(true)
    const item = result.ok ? fullItems.get(key) : undefined
    if (!item) throw codedError('invalid_params', `The card ${key} is no longer on the board.`)
    return item
  }

  async function taskCall<T>(run: (folder: string) => Promise<T>): Promise<T> {
    try {
      const value = await run(await ensureFolder())
      await load(true)
      return value
    } catch (error) {
      throw asHostError(error)
    }
  }

  /**
   * Starts an agent on a spec, on the board's Run, in the task's worktree (`worktree`, or what taskWorktree
   * decides), and records it in state/orchestra-runs.json.
   */
  async function launch(folder: string, agentId: string, key: string, kind: 'work' | 'review', title: string, worktree?: string): Promise<{ name: string; taskId: string }> {
    const config = await readConfig(folder)
    const agent = config.agents.find((entry) => entry.id === agentId)
    if (!agent) throw codedError('invalid_params', `There is no agent "${agentId}".`)
    if (!agent.active) throw codedError('invalid_params', `${agent.name} is inactive. Activate the agent in Settings first.`)
    const where = worktree ?? (await taskWorktree(folder, key, config))
    const home = await boardHome(folder)
    const started = await startWorker(childEnv(process.env), { agent, specPath: specPathOf(folder, key).file, title, worktree: where, home })
    await recordRun(folder, { ...started, key, agent: agent.id, kind, worktree: where })
    return { name: agent.name, taskId: started.taskId }
  }

  /**
   * Where a task runs: its `**Branch:**` line, else the team's rule (Settings → Board). `new` makes the task's own
   * worktree and branch (orchestra/<spec>) and writes it back as the Branch line, so rework and review find it.
   */
  async function taskWorktree(folder: string, key: string, config: TeamConfig): Promise<string> {
    const repoRoot = dirname(folder)
    const mode = (await readSpecBranch(folder, key)) ?? config.board.branch
    if (mode !== 'new') return worktreeSelector(mode, repoRoot)
    const branch = await createTaskWorktree(childEnv(process.env), { repoRoot, specName: specPathOf(folder, key).name })
    await setSpecBranch(folder, key, branch)
    return worktreeSelector(branch, repoRoot)
  }

  /** Jev's worker for a card: its pick when that is clear, else the best fit when Good or Strong; else why not. */
  async function jevWorker(key: string): Promise<{ agent: string | null; why: string }> {
    const { decision, error } = await engine.decide(key)
    if (!decision) return { agent: null, why: `Jev could not decide: ${error ?? 'no decision'}` }
    const pick = decision.suggested
    if (pick.agent && pick.probability >= JEV_ASSIGN_PROBABILITY && pick.confidence >= JEV_ASSIGN_CONFIDENCE) return { agent: pick.agent, why: 'Jev picked it' }
    const best = rankedFits(decision)[0]
    if (best && best.score >= 1.5) return { agent: best.agent, why: `the best fit (${best.level})` }
    return { agent: null, why: 'Jev found no clear fit for this task' }
  }

  /**
   * Who does a card that has no assignee, by the team's picker (Settings → Decisions): Jev's clear pick, the
   * lead agent's `**Assignee:**` line, or nobody when you pick. Null with the reason: the board asks you.
   */
  async function chooseWorker(item: BoardItem, config: TeamConfig): Promise<{ agent: string | null; why: string }> {
    if (config.board.picker === 'lead') {
      const named = resolveAgentRef(item.proposedAssignee, config.agents)
      if (named) return { agent: named.id, why: 'the lead picked them' }
      return { agent: null, why: item.proposedAssignee ? `the lead named "${item.proposedAssignee}", who is not an active agent with a CLI` : 'the lead named no assignee' }
    }
    if (config.board.picker === 'me') return { agent: null, why: 'you pick the assignees (Settings → Decisions)' }
    return jevWorker(item.key)
  }

  /** Who starts a card: the agent you chose, else its assignee, else the team's picker. */
  async function pickAssignee(item: BoardItem, config: TeamConfig, chosen?: string): Promise<string> {
    if (chosen) {
      if (!resolveAgentRef(chosen, config.agents)) throw codedError('invalid_params', `"${chosen}" is not an active agent with a CLI.`)
      return chosen
    }
    if (item.persona !== '-') return item.persona
    const choice = await chooseWorker(item, config)
    if (!choice.agent) throw codedError('invalid_params', `Pick an assignee first: ${choice.why}.`)
    return choice.agent
  }

  /**
   * After each refresh: inbox/ files become cards. The team's picker chooses each worker; with a clear choice the
   * board assigns it and starts it at once (In Progress), unless the card waits for another task. Without one,
   * the card waits in Backlog and the board asks you.
   */
  let importing = false
  async function importInbox(folder: string): Promise<void> {
    if (importing) return
    importing = true
    try {
      const config = await readConfig(folder)
      await writeTeamFiles(folder, config)
      const { ready, waiting } = await readInbox(folder)
      if (waiting) schedule(INBOX_QUIET_MS)
      if (!ready.length) return
      const created: Array<{ key: string; title: string }> = []
      const refused: string[] = []
      for (const entry of ready) {
        const task = parseInboxTask(entry.text)
        if ('error' in task) {
          await archiveInboxFile(folder, entry, 'rejected')
          refused.push(`${entry.name} (${task.error})`)
          continue
        }
        const spec = await createSpec(folder, config, { title: task.title, priority: task.priority, agentId: null, brief: inboxBrief(task, config.agents) })
        await archiveInboxFile(folder, entry, 'processed')
        created.push({ key: spec.key, title: task.title })
      }
      const started: string[] = []
      const queued: string[] = []
      const parked: string[] = []
      if (created.length) {
        // The picker reads the new cards from the board (Jev's request, the lead's **Assignee:** line, what each waits for).
        if (inflight) await inflight.catch(() => undefined)
        await load(true)
        for (const task of created) {
          try {
            const item = fullItems.get(task.key)
            const choice = item ? await chooseWorker(item, config) : { agent: null, why: 'the card did not load' }
            if (!choice.agent) {
              parked.push(`"${task.title}" (${choice.why})`)
              continue
            }
            const moved = await assignSpec(folder, config, task.key, choice.agent)
            const name = config.agents.find((agent) => agent.id === choice.agent)?.name ?? choice.agent
            if (item?.state === 'waiting') {
              queued.push(`"${task.title}" for ${name}, after ${item.waitingFor.join('; ')}`)
              continue
            }
            const run = await launch(folder, choice.agent, moved.key, 'work', task.title)
            started.push(`"${task.title}" by ${run.name}`)
          } catch (error) {
            parked.push(`"${task.title}" (${errorMessage(error)})`)
          }
        }
        await load(true)
      }
      const parts = [
        started.length ? `Started ${started.join(', ')}.` : '',
        queued.length ? `Assigned and waiting: ${queued.join(', ')}.` : '',
        parked.length ? `Need an assignee: ${parked.join(', ')}.` : '',
        refused.length ? `Not imported: ${refused.join(', ')}; see inbox/rejected.` : ''
      ].filter(Boolean)
      notice(`New tasks from inbox/. ${parts.join(' ')}`, parked.length || refused.length ? 'warning' : 'success')
    } catch (error) {
      orca.log(`Inbox import failed: ${errorMessage(error)}`)
    } finally {
      importing = false
    }
  }

  /** Who reviews a card: the chosen reviewer, else Jev's pick, else the best fit; never the implementer. */
  async function pickReviewer(item: BoardItem, chosen?: string): Promise<string> {
    if (chosen) {
      if (chosen === item.persona) throw codedError('invalid_params', 'The implementer cannot review their own work.')
      return chosen
    }
    const named = resolveAgentRef(item.proposedReviewer, teamState?.config.agents ?? [])
    if (named && named.id !== item.persona) return named.id
    const { decision, error } = await engine.decide(item.key)
    const pick = decision?.reviewer?.agent
    if (pick && pick !== item.persona) return pick
    const fallback = rankedFits(decision ?? undefined).find((fit) => fit.agent !== item.persona)
    if (fallback) return fallback.agent
    throw codedError('invalid_params', error ? `Jev could not pick a reviewer: ${error}` : 'No other active agent can review this. Pick a reviewer.')
  }

  const reviewing = new Set<string>()
  const roundOf = (item: BoardItem) => (item.taskId ? item.olderTaskIds.length + 1 : 1)

  /** Writes a review spec for the card's current round and starts the reviewer on it. */
  async function requestReview(item: BoardItem, chosen?: string): Promise<string> {
    if (!item.specFile || item.reviews) throw codedError('invalid_params', 'Only a task card with a spec file can be reviewed.')
    if (item.column !== 'Under Review') throw codedError('invalid_params', 'Only cards in Under Review can be reviewed.')
    const round = roundOf(item)
    const guard = `${item.key}#${round}`
    if (!chosen && (reviewing.has(guard) || (item.reviewer && item.reviewer.round === round))) {
      throw codedError('invalid_params', 'This round already has a review. Pick a reviewer to ask for another one.')
    }
    reviewing.add(guard)
    try {
      const folder = await requireFolder()
      const reviewerId = await pickReviewer(item, chosen)
      const full = fullItems.get(item.key) ?? item
      const spec = await createReviewSpec(
        folder,
        await readConfig(folder),
        {
          name: item.specFile.replace(/^tasks\//, '').replace(/\.md$/, ''),
          specFile: item.specFile,
          title: item.title,
          priority: item.priority,
          persona: item.persona,
          taskId: item.taskId,
          round,
          report: full.report ? { subject: full.report.subject, body: full.report.body, filesModified: full.report.filesModified } : null
        },
        reviewerId
      )
      // The reviewer reads the work where it was done: the task's own branch, or the team's checkout.
      const started = await launch(folder, reviewerId, spec.key, 'review', spec.title, worktreeSelector(await readSpecBranch(folder, item.key), dirname(folder)))
      return `${started.name} is reviewing it (Orca task ${started.taskId}).`
    } catch (error) {
      reviewing.delete(guard)
      throw asHostError(error)
    }
  }

  /**
   * After each refresh: a card whose dependencies are all Done (board.ps1 no longer marks it waiting) starts by
   * itself. Its assignee does it; without one the team's picker decides, and when it cannot, a person picks.
   * Reviews never start by themselves: the board asks you who reviews (the editor's review prompt).
   */
  const readyTried = new Set<string>()
  let startingReady = false
  async function startReady(folder: string): Promise<void> {
    if (startingReady) return
    startingReady = true
    const started: string[] = []
    try {
      const config = await readConfig(folder)
      for (const item of [...fullItems.values()]) {
        if (item.state !== 'not-started' || !item.specFile || item.taskId || !item.dependsOn.length || readyTried.has(item.key)) continue
        readyTried.add(item.key)
        try {
          const choice = item.persona !== '-' ? { agent: item.persona, why: '' } : await chooseWorker(item, config)
          if (!choice.agent) {
            notice(`"${item.title}" is ready (its dependencies are Done) but has no assignee: ${choice.why}.`, 'warning')
            continue
          }
          const key = item.persona === choice.agent ? item.key : (await assignSpec(folder, config, item.key, choice.agent)).key
          const run = await launch(folder, choice.agent, key, 'work', item.title)
          started.push(`"${item.title}" by ${run.name}`)
        } catch (error) {
          notice(`"${item.title}" is ready but did not start: ${errorMessage(error)}`, 'warning')
        }
      }
    } finally {
      startingReady = false
    }
    if (started.length) {
      notice(`Dependencies done. Started ${started.join(', ')}.`, 'success')
      void load(true)
    }
  }

  /** A line for the board's toast and the plugin log. */
  function notice(message: string, tone: 'success' | 'warning'): void {
    orca.log(message)
    orca.panels.post('board.notice', { message, tone })
  }

  orca.panels.handle('task.create', (input) =>
    taskCall(async (folder) => {
      const config = await readConfig(folder)
      const assignee = String(input.assignee ?? '')
      const direct = assignee !== 'jev' && assignee !== 'later' ? assignee : null
      const created = await createSpec(folder, config, { title: String(input.title ?? ''), priority: input.priority, agentId: direct, brief: String(input.brief ?? '') })
      const branch = typeof input.branch === 'string' ? input.branch.trim() : ''
      if (branch) await setSpecLine(folder, created.key, 'Branch', branch)
      const waitsFor = (Array.isArray(input.dependsOn) ? input.dependsOn : []).map((title) => String(title).replace(/;/g, ',').trim()).filter(Boolean)
      if (waitsFor.length) await setSpecLine(folder, created.key, 'Depends on', waitsFor.join('; '))
      if (assignee !== 'jev') {
        return { key: created.key, assigned: direct, message: direct ? `Created ${created.specFile}.` : `Created ${created.specFile}. You pick the agent when it starts.` }
      }
      await load(true)
      const { decision, error } = await engine.assess(created.key)
      const pick = decision?.suggested
      if (pick?.agent && pick.probability >= JEV_ASSIGN_PROBABILITY && decision && decision.suggested.confidence >= JEV_ASSIGN_CONFIDENCE) {
        const moved = await assignSpec(folder, config, created.key, pick.agent)
        const fit = decision.fits?.[pick.agent]
        return { key: moved.key, assigned: pick.agent, message: `Jev picked ${config.agents.find((agent) => agent.id === pick.agent)?.name ?? pick.agent}${fit ? ` (${fit.level})` : ''}.` }
      }
      const why = error ?? (pick?.agent ? `Jev leaned to ${pick.agent} (${Math.round(pick.probability * 100)}%) but was not sure enough.` : 'Jev found no agent that fits.')
      return { key: created.key, assigned: null, message: `Created ${created.specFile} unassigned. ${why}` }
    })
  )

  orca.panels.handle('task.assign', async (input) => {
    const item = await currentItem(String(input.key))
    const editable = editableBeforeStart(item)
    if (!editable.ok) throw codedError('invalid_params', editable.reason)
    return taskCall(async (folder) => assignSpec(folder, await readConfig(folder), item.key, input.agent ? String(input.agent) : null))
  })

  orca.panels.handle('task.priority', async (input) => {
    const item = await currentItem(String(input.key))
    const editable = editableBeforeStart(item)
    if (!editable.ok) throw codedError('invalid_params', editable.reason)
    return taskCall(async (folder) => {
      await setPriority(folder, item.key, input.priority)
      return { key: item.key }
    })
  })

  // A working session: the agent's CLI in a new terminal of the workspace the team works in, told who it is
  // and how to write tasks. Orca's agent.launch takes no model, so the CLI starts on its default model.
  // It writes no file: every refresh and team edit keeps the team files current, and a write here would make
  // Orca reload a development plugin whose folder holds the team, in the middle of this request.
  orca.panels.handle('session.start', async (input) => {
    const timer = stepTimer()
    try {
      const folder = await timer.step('folder', () => ensureFolder())
      const config = await timer.step('config', () => readConfig(folder))
      const id = String(input?.agent ?? '')
      const agent = config.agents.find((entry) => entry.id === id)
      if (!agent) throw codedError('invalid_params', `There is no agent "${id}".`)
      if (!agent.agent) throw codedError('invalid_params', `${agent.name} has no Agent CLI (a lead). Give it one in Settings → Agents to start a session.`)
      if (!agent.active) throw codedError('invalid_params', `${agent.name} is inactive. Activate the agent in Settings first.`)
      const repo = dirname(folder)
      const { workspaces: all } = await timer.step('workspaces', () => orca.host.call('workspace.list'))
      const owner = ownerOf(repo, all)
      if (!owner) throw codedError('action_failed', `No Orca workspace holds ${repo}, where the team works. Add it to Orca, or move the team folder in Settings → Board.`)
      const hasTeamPrompt = Boolean(agent.team && existsSync(join(folder, 'teams', `${agent.team}.md`)))
      const picksAgents = config.board.picker === 'lead' && config.board.lead === agent.id
      const prompt = sessionPrompt({ agent, teamFolder: folder, hasTeamPrompt, topic: String(input?.topic ?? ''), picksAgents })
      const cli = agent.agent
      await timer.step('agent.launch', () => orca.host.call('agent.launch', { workspaceId: owner.id, agent: cli, prompt }))
      orca.log(`Session started: ${agent.name} (${cli}) in ${owner.path} (${timer.summary()})`)
      return { message: `${agent.name} started in a new ${cli} terminal in ${basename(owner.path)}. Tasks it writes to inbox/ come to the board.` }
    } catch (error) {
      orca.log(`Session not started: ${errorMessage(error)} (${timer.summary()})`)
      throw asHostError(error)
    }
  })

  orca.panels.handle('task.review', async (input) => {
    const item = await currentItem(String(input.key))
    const message = await requestReview(item, input.reviewer ? String(input.reviewer) : undefined)
    await load(true)
    return { message }
  })

  orca.panels.handle('task.move', async (input) => {
    const item = await currentItem(String(input.key))
    const plan = planMove(item, input.to)
    const note = String(input.note ?? '').trim()
    if (plan.action === 'refuse') throw codedError('invalid_params', plan.reason)
    return taskCall(async (folder) => {
      if (plan.action === 'start') {
        const config = await readConfig(folder)
        const agentId = await pickAssignee(item, config, input.agent ? String(input.agent) : undefined)
        const key = item.persona === agentId ? item.key : (await assignSpec(folder, config, item.key, agentId)).key
        const started = await launch(folder, agentId, key, 'work', item.title)
        return { message: `${started.name} started on it (Orca task ${started.taskId}).`, started: true }
      }
      if (plan.action === 'verdict') {
        const verdict = input.verdict
        if (!verdict || !plan.options.includes(verdict)) throw codedError('invalid_params', `Choose one of: ${plan.options.join(', ')}.`)
        const line = await appendReview(folder, item.key, verdict, note)
        return { message: `Wrote "${line}" in ${item.specFile}.`, started: false }
      }
      if (!note) throw codedError('invalid_params', 'Say what should change; the agent gets your note.')
      if (item.persona === '-') throw codedError('invalid_params', 'This card has no agent to send the changes to.')
      const config = await readConfig(folder)
      const name = config.agents.find((agent) => agent.id === item.persona)?.name ?? item.persona
      await appendReview(folder, item.key, 'Changes requested', note)
      await appendReview(folder, item.key, 'Rework', `${name} restarted with the changes above.`)
      const started = await launch(folder, item.persona, item.key, 'work', item.title)
      return { message: `${started.name} is reworking it with your note (Orca task ${started.taskId}).`, started: true }
    })
  })

  // The board opens with or without a team. Without a team folder it takes <focused workspace>/.orca-team,
  // and the empty board points to Settings to add the agents.
  orca.commands.register('orchestra-board.open', async () => {
    const known = await workspaces()
    if (!known.all.length) throw codedError('action_failed', 'Open a workspace in Orca first, then run Orchestra Board: Open board again.')
    const folder = await ensureFolder(known)
    const target = boardFileTarget(folder, known.all, known.focused)
    if (!target) throw codedError('action_failed', 'Focus a workspace in Orca, then run Orchestra Board: Open board again.')
    if (!existsSync(target.file)) {
      await mkdir(dirname(target.file), { recursive: true })
      await writeFile(target.file, BOARD_FILE_TEXT, 'utf8')
    }
    await openInOrca(target.file, target.workspace)
    return 'Orchestra Board opened.'
  })

  orca.commands.register('orchestra-board.refresh', async () => {
    const result = await load(true)
    return result.ok ? statusBarView(result).tooltip : `Orchestra Board failed to load: ${result.error}`
  })

  orca.events.on('agent.status.changed', () => schedule(AGENT_EVENT_DELAY_MS))

  const settingsSubscription = orca.settings.onDidChange(({ key }) => {
    if (key === 'refreshSeconds') void startInterval()
    if (key === 'teamFolder') void load(true)
    if (key === 'jevModel' || key === 'jevAuto') {
      void (async () => {
        if (teamState) await engine.setContext([...fullItems.values()], teamState.config.agents, teamState.prompts.agents)
        await republish()
        void engine.enqueue()
        orca.panels.post('jev.changed', await engine.status())
      })()
    }
  })
  disposers.push(() => settingsSubscription.dispose())

  void startInterval()
  void load(true)
}

export function deactivate(): void {
  while (disposers.length) {
    disposers.pop()?.()
  }
}
