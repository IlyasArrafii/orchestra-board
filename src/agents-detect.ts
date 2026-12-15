// Agent CLIs as Orca knows them: `orca agent installed` (Orca 1.4.263 on) says which Orca can start, and Orca's
// model catalog gives their models. On an older Orca, or when the command fails, the board reads Orca's files: the catalog
// (<userData>/agent-model-catalog.db, or .json before Orca 1.4.255: models and effort levels per agent), its disabled list and
// default agent (<userData>/profiles/<profile>/orca-data.json), and which agent binaries are on PATH,
// which is how Orca's Settings → Agents finds "installed" agents. Node only.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import type { CatalogModel, DetectedAgent } from './protocol'
import { OrcaError, runOrca } from './task-actions'

type Known = { id: string; label: string; bins: string[]; takes: DetectedAgent['takes'] }

/**
 * Orca's agent ids with their binaries. `takes` follows `orca orchestration worker-start --help`:
 * --model works for Claude, Codex, Cursor, Antigravity, Grok and Muse (with --effort), Pi takes both
 * (with --effort mapped to --thinking by Orca), OMP takes both, OpenCode takes a model but no effort,
 * and other agents launch with their own config.
 */
export const KNOWN_AGENTS: Known[] = [
  { id: 'claude', label: 'Claude', bins: ['claude'], takes: 'model+effort' },
  { id: 'codex', label: 'Codex', bins: ['codex'], takes: 'model+effort' },
  { id: 'opencode2', label: 'OpenCode 2', bins: ['opencode2'], takes: 'model' },
  { id: 'opencode', label: 'OpenCode', bins: ['opencode'], takes: 'model' },
  { id: 'pi', label: 'Pi', bins: ['pi'], takes: 'model+effort' },
  { id: 'omp', label: 'OMP', bins: ['omp'], takes: 'model+effort' },
  { id: 'antigravity', label: 'Antigravity', bins: ['agy'], takes: 'model+effort' },
  { id: 'droid', label: 'Droid', bins: ['droid'], takes: 'none' },
  { id: 'cursor', label: 'Cursor', bins: ['cursor-agent'], takes: 'model+effort' },
  { id: 'grok', label: 'Grok', bins: ['grok'], takes: 'model+effort' },
  { id: 'muse', label: 'Muse', bins: ['muse'], takes: 'model+effort' },
  { id: 'gemini', label: 'Gemini', bins: ['gemini'], takes: 'none' },
  { id: 'copilot', label: 'Copilot', bins: ['copilot'], takes: 'none' },
  { id: 'aider', label: 'Aider', bins: ['aider'], takes: 'none' },
  { id: 'amp', label: 'Amp', bins: ['amp'], takes: 'none' },
  { id: 'kimi', label: 'Kimi', bins: ['kimi'], takes: 'none' },
  { id: 'qwen-code', label: 'Qwen Code', bins: ['qwen'], takes: 'none' },
  { id: 'goose', label: 'Goose', bins: ['goose'], takes: 'none' },
  { id: 'crush', label: 'Crush', bins: ['crush'], takes: 'none' },
  { id: 'zcode', label: 'ZCode', bins: ['zcode'], takes: 'none' }
]

type RawModel = {
  id?: string
  label?: string
  resolvedModel?: string
  description?: string
  isDefault?: boolean
  defaultEffort?: string
  efforts?: Array<{ value?: string; label?: string }>
}
type RawEntry = { agent?: string; discovered?: { models?: RawModel[]; at?: number } }

export function userDataCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  const list: string[] = []
  if (env.ORCA_USER_DATA_PATH) list.push(env.ORCA_USER_DATA_PATH)
  if (platform === 'win32') list.push(join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca'))
  else if (platform === 'darwin') list.push(join(home, 'Library', 'Application Support', 'orca'))
  else list.push(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca'))
  return list
}

/** The newest catalog entry per agent; `id` is what --model takes (the resolved id when Orca has one). */
export function parseCatalog(raw: unknown): Map<string, CatalogModel[]> {
  const entries = ((raw as { entries?: RawEntry[] } | null)?.entries ?? []).filter((entry) => entry.agent && entry.discovered?.models)
  const newest = new Map<string, RawEntry>()
  for (const entry of entries) {
    const current = newest.get(entry.agent as string)
    if (!current || (entry.discovered?.at ?? 0) > (current.discovered?.at ?? 0)) newest.set(entry.agent as string, entry)
  }
  const out = new Map<string, CatalogModel[]>()
  for (const [agent, entry] of newest) {
    const seen = new Set<string>()
    const models: CatalogModel[] = []
    for (const model of entry.discovered?.models ?? []) {
      const id = model.resolvedModel || model.id
      if (!id || seen.has(id)) continue
      seen.add(id)
      models.push({
        id,
        label: model.label || id,
        description: model.description ?? '',
        isDefault: model.isDefault === true,
        efforts: (model.efforts ?? []).filter((effort) => effort.value).map((effort) => ({ value: effort.value as string, label: effort.label || (effort.value as string) })),
        defaultEffort: model.defaultEffort ?? null
      })
    }
    out.set(agent, models)
  }
  return out
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

type ReadOnlyDatabase = { prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] }; close(): void }

/** Opens an Orca SQLite file read-only. Throws when this Node has no node:sqlite or the file cannot be opened. */
async function openReadOnly(file: string): Promise<ReadOnlyDatabase> {
  const { DatabaseSync } = (await import('node:sqlite')) as { DatabaseSync: new (path: string, options: { readOnly: boolean; timeout?: number }) => ReadOnlyDatabase }
  // `timeout` waits briefly while Orca holds a write lock instead of failing at once.
  return new DatabaseSync(file, { readOnly: true, timeout: 1000 })
}

type ZstdDecompress = typeof zlib.zstdDecompressSync
type CatalogRow = { seq?: unknown; value?: unknown }

const ZSTD_PREFIX = 'z1:'
const MAX_CATALOG_ROW_BYTES = 64 * 1024 * 1024

/**
 * Each catalog row holds one JSON entry, optionally compressed by Orca.
 * Rows go newest `seq` first so that, at equal `discovered.at`, parseCatalog keeps the later row.
 */
export function catalogFromRows(rows: unknown[], decompress: ZstdDecompress | null = zlib.zstdDecompressSync ?? null): Map<string, CatalogModel[]> {
  const entries = rows
    .map((row) => row as CatalogRow)
    .filter((row): row is CatalogRow & { value: string } => typeof row.value === 'string')
    .sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0))
    .map(({ value }) => {
      if (value.startsWith(ZSTD_PREFIX) && !decompress) throw new Error("this Orca's Node has no zstd in node:zlib")
      try {
        if (decompress && value.startsWith(ZSTD_PREFIX)) {
          const encoded = value.slice(ZSTD_PREFIX.length)
          const bytes = Buffer.from(encoded, 'base64')
          // Buffer accepts malformed Base64. Orca writes canonical Base64.
          if (bytes.toString('base64') !== encoded) return null
          value = decompress(bytes, { maxOutputLength: MAX_CATALOG_ROW_BYTES }).toString('utf8')
        }
        return JSON.parse(value) as unknown
      } catch {
        return null
      }
    })
    .filter((entry) => entry && typeof entry === 'object')
  return parseCatalog({ entries })
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function readCatalogDatabase(file: string, decompress: ZstdDecompress | null): Promise<Map<string, CatalogModel[]>> {
  let db: ReadOnlyDatabase
  try {
    db = await openReadOnly(file)
  } catch (error) {
    throw new Error(/node:sqlite/.test(reason(error)) ? `this Orca's Node has no node:sqlite (${reason(error)})` : `agent-model-catalog.db did not open: ${reason(error)}`)
  }
  try {
    let rows: unknown[]
    try {
      rows = db.prepare('select seq, value from rows').all()
    } catch (error) {
      // A lock, or a file that is not a database, is not a schema problem.
      if (!/no such (table|column)/i.test(reason(error))) throw new Error(`agent-model-catalog.db could not be read: ${reason(error)}`)
      const version = (() => {
        try {
          return String((db.prepare("select value from meta where key = 'schema_version'").get() as { value?: unknown } | undefined)?.value ?? 'none')
        } catch {
          return 'none'
        }
      })()
      throw new Error(`agent-model-catalog.db has a schema this board does not know (schema_version ${version}): ${reason(error)}`)
    }
    const catalog = catalogFromRows(rows, decompress)
    if (rows.length && !catalog.size) {
      const formats = new Set<string>()
      for (const { value } of rows as CatalogRow[]) {
        const prefix = typeof value === 'string' ? /^z\d+:/.exec(value)?.[0] : undefined
        formats.add(prefix ? `prefix ${prefix}` : 'plain text that is not a catalog entry')
      }
      throw new Error(`agent-model-catalog.db has rows, but none in the format this board knows (${[...formats].join(', ')})`)
    }
    return catalog
  } finally {
    db.close()
  }
}

/**
 * Orca's model catalog: agent-model-catalog.db (Orca 1.4.255 on), else agent-model-catalog.json.
 * `error` says why neither could be read; the catalog is then empty.
 */
export async function readCatalog(userData: string | null, decompress: ZstdDecompress | null = zlib.zstdDecompressSync ?? null): Promise<{ catalog: Map<string, CatalogModel[]>; error: string | null }> {
  if (!userData) return { catalog: new Map(), error: "Orca's user-data folder was not found" }
  const database = join(userData, 'agent-model-catalog.db')
  if (existsSync(database)) {
    try {
      return { catalog: await readCatalogDatabase(database, decompress), error: null }
    } catch (error) {
      return { catalog: new Map(), error: reason(error) }
    }
  }
  const json = join(userData, 'agent-model-catalog.json')
  if (!existsSync(json)) return { catalog: new Map(), error: `neither agent-model-catalog.db nor agent-model-catalog.json is in ${userData}` }
  const raw = readJson(json)
  if (!raw) return { catalog: new Map(), error: 'agent-model-catalog.json is not valid JSON' }
  return { catalog: parseCatalog(raw), error: null }
}

type AgentSettings = { disabled: string[]; defaultAgent: string | null }

function settingsFrom(raw: unknown): AgentSettings | null {
  const settings = raw as { disabledTuiAgents?: unknown; defaultTuiAgent?: unknown } | null
  if (!settings || typeof settings !== 'object' || !('defaultTuiAgent' in settings || 'disabledTuiAgents' in settings)) return null
  const disabled = Array.isArray(settings.disabledTuiAgents) ? settings.disabledTuiAgents.filter((id): id is string => typeof id === 'string') : []
  return { disabled, defaultAgent: typeof settings.defaultTuiAgent === 'string' ? settings.defaultTuiAgent : null }
}

/**
 * Orca keeps current settings in <profile>/profile-state.db (the `settings` document); orca-data.json
 * is an older export. Read the database read-only when this Node has node:sqlite, else the JSON.
 */
async function readSettings(userData: string): Promise<AgentSettings> {
  const profiles = join(userData, 'profiles')
  const names = existsSync(profiles) ? ['local-default', ...readdirSync(profiles).filter((name) => name !== 'local-default')] : []
  for (const name of names) {
    const database = join(profiles, name, 'profile-state.db')
    if (existsSync(database)) {
      try {
        const db = await openReadOnly(database)
        try {
          const row = db.prepare("select payload from profile_state_documents where domain = 'settings'").get() as { payload?: unknown } | undefined
          const parsed = settingsFrom(typeof row?.payload === 'string' ? JSON.parse(row.payload) : null)
          if (parsed) return parsed
        } finally {
          db.close()
        }
      } catch {
        // No node:sqlite here, or the schema changed: fall back to the JSON export.
      }
    }
    const parsed = settingsFrom((readJson(join(profiles, name, 'orca-data.json')) as { settings?: unknown } | null)?.settings ?? null)
    if (parsed) return parsed
  }
  return { disabled: [], defaultAgent: null }
}

function onPath(bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(platform === 'win32' ? 'where.exe' : 'which', [bin], { env, timeout: 4000, windowsHide: true }, (error) => resolve(!error))
  })
}

/** How long the board waits for `orca agent installed` before it reads Orca's files instead. */
export const ORCA_AGENTS_TIMEOUT_MS = 10_000

type OrcaAgent = { id: string; name: string; isDefault: boolean }

/** `orca agent installed`'s agents, or null when the answer is not in the shape this board knows. */
function parseOrcaAgents(result: unknown): OrcaAgent[] | null {
  const list = (result as { agents?: unknown } | null)?.agents
  if (!Array.isArray(list)) return null
  const agents: OrcaAgent[] = []
  for (const raw of list) {
    const entry = raw as { id?: unknown; name?: unknown; default?: unknown } | null
    if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || typeof entry.default !== 'boolean') return null
    if (!agents.some((agent) => agent.id === entry.id)) agents.push({ id: entry.id, name: entry.name || entry.id, isDefault: entry.default })
  }
  return agents
}

/** The agents Orca can start on this machine, or why Orca did not say (and the board reads Orca's files instead). */
async function askOrca(env: NodeJS.ProcessEnv): Promise<{ agents: OrcaAgent[] } | { reason: string }> {
  try {
    const agents = parseOrcaAgents(await runOrca(['agent', 'installed'], env, ORCA_AGENTS_TIMEOUT_MS))
    return agents ? { agents } : { reason: '"orca agent installed" gave an answer this board does not know' }
  } catch (error) {
    if (error instanceof OrcaError && error.timedOut) return { reason: `"orca agent installed" did not answer within ${ORCA_AGENTS_TIMEOUT_MS / 1000} s` }
    if (error instanceof OrcaError && /unknown command/i.test(error.message)) return { reason: 'this Orca has no "orca agent installed"' }
    return { reason: `"orca agent installed" failed: ${reason(error)}` }
  }
}

const catalogModels = (catalog: Map<string, CatalogModel[]>, id: string, takes: DetectedAgent['takes']) => (takes === 'none' ? [] : catalog.get(id) ?? [])

/** Today's detection, from Orca's files and the PATH: Orca's command was not there or did not answer. */
async function detectFromFiles(userData: string | null, catalog: Map<string, CatalogModel[]>, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<DetectedAgent[]> {
  const settings = userData ? await readSettings(userData) : { disabled: [], defaultAgent: null }
  const installed = await Promise.all(KNOWN_AGENTS.map(async (known) => catalog.has(known.id) || (await Promise.all(known.bins.map((bin) => onPath(bin, env, platform)))).some(Boolean)))
  return KNOWN_AGENTS.map((known, index) => ({
    id: known.id,
    label: known.label,
    installed: installed[index],
    enabled: !settings.disabled.includes(known.id),
    isDefault: settings.defaultAgent === known.id,
    takes: known.takes,
    models: catalogModels(catalog, known.id, known.takes)
  })).sort((a, b) => Number(b.installed && b.enabled) - Number(a.installed && a.enabled))
}

/**
 * Orca's list decides: the agents it lists are installed and enabled, in its order and under its names. A known
 * agent it leaves out stays, as not available: Orca leaves out missing and turned-off agents alike.
 */
function detectFromOrca(listed: OrcaAgent[], catalog: Map<string, CatalogModel[]>): DetectedAgent[] {
  const available = listed.map((agent): DetectedAgent => {
    // An agent the table does not know starts on its own config: the board knows nothing of its model flags.
    const takes = KNOWN_AGENTS.find((known) => known.id === agent.id)?.takes ?? 'none'
    return { id: agent.id, label: agent.name, installed: true, enabled: true, isDefault: agent.isDefault, takes, models: catalogModels(catalog, agent.id, takes) }
  })
  const missing = KNOWN_AGENTS.filter((known) => !listed.some((agent) => agent.id === known.id)).map(
    (known): DetectedAgent => ({ id: known.id, label: known.label, installed: false, enabled: false, isDefault: false, takes: known.takes, models: catalogModels(catalog, known.id, known.takes) })
  )
  return [...available, ...missing]
}

/**
 * The agents, why Orca's model catalog could not be read, and why the agents were read from Orca's files instead
 * of `orca agent installed` (each null when it was not so). Only the machine Orca runs on: no --worktree.
 */
export async function detectAgents(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): Promise<{ agents: DetectedAgent[]; catalogError: string | null; fallbackReason: string | null }> {
  const userData = userDataCandidates(env, platform, home).find((dir) => existsSync(dir)) ?? null
  const [{ catalog, error: catalogError }, orca] = await Promise.all([readCatalog(userData), askOrca(env)])
  if ('agents' in orca) return { agents: detectFromOrca(orca.agents, catalog), catalogError, fallbackReason: null }
  return { agents: await detectFromFiles(userData, catalog, env, platform), catalogError, fallbackReason: orca.reason }
}
