import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { catalogFromRows, detectAgents, KNOWN_AGENTS, ORCA_AGENTS_TIMEOUT_MS, parseCatalog, readCatalog, userDataCandidates } from './agents-detect'
import { OrcaError, setOrcaRunner, type OrcaRunner } from './task-actions'

test("Orca's catalog: newest entry per agent, resolved model ids, efforts, duplicates dropped", () => {
  const catalog = parseCatalog({
    version: 3,
    entries: [
      { agent: 'claude', discovered: { at: 1, models: [{ id: 'old', label: 'Old' }] } },
      {
        agent: 'claude',
        discovered: {
          at: 2,
          models: [
            { id: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', isDefault: true, efforts: [{ value: 'high', label: 'High' }, { value: 'max', label: 'Max' }] },
            { id: 'claude-opus-5-5', label: 'duplicate' },
            { id: 'sonnet', label: 'Sonnet' }
          ]
        }
      },
      { agent: 'codex', discovered: { at: 5, models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', defaultEffort: 'low', efforts: [{ value: 'low' }] }] } },
      { agent: 'broken' }
    ]
  })
  assert.deepEqual([...catalog.keys()], ['claude', 'codex'])
  const claude = catalog.get('claude') ?? []
  assert.deepEqual(claude.map((model) => model.id), ['claude-opus-5-5', 'sonnet'])
  assert.deepEqual(claude[0].efforts.map((effort) => effort.value), ['high', 'max'])
  assert.equal(claude[0].isDefault, true)
  assert.equal(catalog.get('codex')?.[0].defaultEffort, 'low')
  assert.deepEqual(catalog.get('codex')?.[0].efforts, [{ value: 'low', label: 'low' }])
  assert.equal(parseCatalog(null).size, 0)
})

test('the user-data folder follows Orca: APPDATA on Windows, then the platform default', () => {
  assert.deepEqual(userDataCandidates({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'win32', 'C:\\Users\\me').length, 1)
  assert.ok(userDataCandidates({ ORCA_USER_DATA_PATH: '/custom' }, 'linux', '/home/me')[0] === '/custom')
})

type Writable = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void }

async function writable(file: string): Promise<Writable> {
  const { DatabaseSync } = (await import('node:sqlite')) as { DatabaseSync: new (path: string) => Writable }
  return new DatabaseSync(file)
}

/** A user-data folder for one test, removed afterwards. */
async function withUserData(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-catalog-'))
  return runWithCleanup(async () => {
    await run(dir)
  }, () => removeTempFolder(dir))
}

const entry = (agent: string, at: number, models: unknown[]) => JSON.stringify({ agent, fingerprint: `fp-${agent}-${at}`, discovered: { models, live: true, origin: 'live', at, complete: true } })
const EFFORTS = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' }
]

/** Orca 1.4.255's agent-model-catalog.db: WAL mode, meta(key, value), rows(key, seq, value) with several rows per agent. */
async function orcaCatalogDb(dir: string): Promise<Writable> {
  const db = await writable(join(dir, 'agent-model-catalog.db'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.exec('CREATE TABLE rows(key TEXT PRIMARY KEY, seq INTEGER NOT NULL, value TEXT NOT NULL)')
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', '3')
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('legacy_import_receipt', 'ec10f0e5')
  // Orca's file holds several rows per agent; the fixture's keys carry the seq to fit the primary key. The reader never looks rows up by key.
  const add = (seq: number, agent: string, value: string) => db.prepare('INSERT INTO rows(key, seq, value) VALUES (?, ?, ?)').run(`${agent}#${seq}`, seq, value)
  add(1, 'claude', entry('claude', 100, [{ id: 'claude-old', label: 'Old' }]))
  add(2, 'codex', entry('codex', 300, [{ id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', defaultEffort: 'low', efforts: [{ value: 'low', label: 'Low' }, { value: 'xhigh', label: 'Extra high' }] }]))
  add(3, 'codex', entry('codex', 200, [{ id: 'gpt-older', label: 'Older' }]))
  add(4, 'claude', entry('claude', 400, [{ id: 'claude-tie-loser', label: 'Tie loser' }]))
  add(
    5,
    'claude',
    entry('claude', 400, [
      { id: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', label: 'Claude Opus 5.5', isDefault: true, efforts: EFFORTS },
      { id: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: EFFORTS },
      { id: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'opus', resolvedModel: 'claude-opus-5-5', label: 'Opus alias', efforts: EFFORTS }
    ])
  )
  add(6, 'broken', 'not json')
  return db
}

test("Orca 1.4.255's SQLite catalog: newest row per agent by discovered.at, then seq; read-only while Orca keeps it open", async () => {
  await withUserData(async (dir) => {
    const orca = await orcaCatalogDb(dir)
    try {
      // A JSON file left from before the move is ignored while the database exists.
      writeFileSync(join(dir, 'agent-model-catalog.json'), JSON.stringify({ entries: [{ agent: 'claude', discovered: { at: 999, models: [{ id: 'stale-json' }] } }] }))
      const { catalog, error } = await readCatalog(dir)
      assert.equal(error, null)
      const claude = catalog.get('claude') ?? []
      assert.deepEqual(claude.map((model) => model.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'])
      assert.equal(claude[0].isDefault, true)
      assert.deepEqual(claude[0].efforts, EFFORTS)
      assert.deepEqual(claude[2].efforts, [])
      assert.deepEqual(catalog.get('codex')?.map((model) => model.id), ['gpt-6.1-sol'])
      assert.equal(catalog.get('codex')?.[0].defaultEffort, 'low')
      assert.equal(catalog.has('broken'), false)
      // The read closed the file: Orca can still write, and the next read sees it.
      orca.prepare('INSERT INTO rows(key, seq, value) VALUES (?, ?, ?)').run('omp#7', 7, entry('omp', 500, [{ id: 'omp-model' }]))
      assert.deepEqual((await readCatalog(dir)).catalog.get('omp')?.map((model) => model.id), ['omp-model'])
    } finally {
      orca.close()
    }
  })
})

test('catalog rows: a higher seq wins a tie on discovered.at, rows that are not JSON are skipped', () => {
  const catalog = catalogFromRows([
    { seq: 2, value: entry('claude', 5, [{ id: 'earlier' }]) },
    { seq: 9, value: entry('claude', 5, [{ id: 'later' }]) },
    { seq: 1, value: entry('claude', 4, [{ id: 'older' }]) },
    { seq: 3, value: '{' },
    { seq: 4, value: null }
  ])
  assert.deepEqual(catalog.get('claude')?.map((model) => model.id), ['later'])
  assert.equal(catalogFromRows([]).size, 0)
})

const compressed = (value: string | Buffer) => `z1:${zstdCompressSync(value).toString('base64')}`
const CLAUDE_ENTRY = entry('claude', 400, [{ id: 'opus', resolvedModel: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: EFFORTS }])

async function withCatalogRows(values: string[], run: (dir: string) => Promise<void>): Promise<void> {
  await withUserData(async (dir) => {
    const db = await writable(join(dir, 'agent-model-catalog.db'))
    try {
      db.exec('CREATE TABLE rows(key TEXT PRIMARY KEY, seq INTEGER NOT NULL, value TEXT NOT NULL)')
      const add = db.prepare('INSERT INTO rows(key, seq, value) VALUES (?, ?, ?)')
      values.forEach((value, seq) => add.run(String(seq), seq, value))
    } finally {
      db.close()
    }
    await run(dir)
  })
}

test('a z1 catalog row has the same model ids, labels and efforts as plain JSON', () => {
  const plain = catalogFromRows([{ seq: 1, value: CLAUDE_ENTRY }])
  assert.equal(plain.get('claude')?.[0].id, 'claude-opus-5-5')
  assert.equal(plain.get('claude')?.[0].label, 'Claude Opus 5.5')
  assert.deepEqual(plain.get('claude')?.[0].efforts, EFFORTS)
  assert.deepEqual(catalogFromRows([{ seq: 1, value: compressed(CLAUDE_ENTRY) }]), plain)
})

test('readCatalog reads mixed z1 and plain rows and skips damaged z1 rows', async () => {
  const codex = entry('codex', 500, [{ id: 'gpt-6.1-sol' }])
  const badBase64 = compressed(entry('claude', 999, [{ id: 'bad-base64' }])) + '!'
  const badZstd = `z1:${Buffer.from('not zstd').toString('base64')}`
  await withCatalogRows([compressed(CLAUDE_ENTRY), codex, badBase64, badZstd, compressed('not JSON')], async (dir) => {
    const { catalog, error } = await readCatalog(dir)
    assert.equal(error, null)
    assert.deepEqual(catalog, catalogFromRows([{ seq: 0, value: CLAUDE_ENTRY }, { seq: 1, value: codex }]))
  })
})

test('a z1 row over the 64 MiB output limit is skipped', () => {
  const oversized = Buffer.alloc(64 * 1024 * 1024 + 1, ' ')
  oversized.write(CLAUDE_ENTRY)
  assert.equal(catalogFromRows([{ seq: 1, value: compressed(oversized) }]).size, 0)
})

test('readCatalog names an unknown catalog row prefix', async () => {
  await withCatalogRows(['z9:example'], async (dir) => {
    const { catalog, error } = await readCatalog(dir)
    assert.equal(catalog.size, 0)
    assert.match(error ?? '', /none in the format this board knows.*z9:/)
  })
})

test("readCatalog identifies an Orca Node without zstd", async () => {
  await withCatalogRows([compressed(CLAUDE_ENTRY)], async (dir) => {
    const { catalog, error } = await readCatalog(dir, null)
    assert.equal(catalog.size, 0)
    assert.match(error ?? '', /this Orca's Node has no zstd/)
  })
})

test('an older Orca: agent-model-catalog.json is read when there is no database', async () => {
  await withUserData(async (dir) => {
    writeFileSync(join(dir, 'agent-model-catalog.json'), JSON.stringify({ version: 3, entries: [{ agent: 'claude', discovered: { at: 1, models: [{ id: 'opus', resolvedModel: 'claude-opus-5-5', efforts: [{ value: 'high' }] }] } }] }))
    const { catalog, error } = await readCatalog(dir)
    assert.equal(error, null)
    assert.deepEqual(catalog.get('claude')?.map((model) => model.id), ['claude-opus-5-5'])
  })
})

test('no readable catalog says why: no file, no user data, bad JSON, an unknown schema, unknown rows, not a database', async () => {
  await withUserData(async (dir) => {
    const none = await readCatalog(dir)
    assert.equal(none.catalog.size, 0)
    assert.match(none.error ?? '', /neither agent-model-catalog\.db nor agent-model-catalog\.json/)

    assert.match((await readCatalog(null)).error ?? '', /user-data folder/)

    writeFileSync(join(dir, 'agent-model-catalog.json'), '{ not json')
    assert.match((await readCatalog(dir)).error ?? '', /not valid JSON/)

    const db = await writable(join(dir, 'agent-model-catalog.db'))
    db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.exec("INSERT INTO meta(key, value) VALUES ('schema_version', '9')")
    db.exec('CREATE TABLE catalog(agent TEXT, payload TEXT)')
    db.close()
    const unknown = await readCatalog(dir)
    assert.equal(unknown.catalog.size, 0)
    assert.match(unknown.error ?? '', /schema this board does not know \(schema_version 9\)/)
  })
  await withUserData(async (dir) => {
    const db = await writable(join(dir, 'agent-model-catalog.db'))
    db.exec('CREATE TABLE rows(key TEXT, seq INTEGER, value TEXT)')
    db.exec(`INSERT INTO rows(key, seq, value) VALUES ('x', 1, '{"something":"else"}')`)
    db.close()
    assert.match((await readCatalog(dir)).error ?? '', /none in the format this board knows.*plain text that is not a catalog entry/)
  })
  await withUserData(async (dir) => {
    writeFileSync(join(dir, 'agent-model-catalog.db'), 'this is not a SQLite file, and it is long enough to have a wrong header')
    const garbage = await readCatalog(dir)
    assert.equal(garbage.catalog.size, 0)
    assert.match(garbage.error ?? '', /^agent-model-catalog\.db (did not open|could not be read): .*not a database/)
  })
})

type FixtureModel = { id: string; label?: string; efforts?: Array<{ value: string; label?: string }> }

/**
 * Detection with a fixture catalog, no agent binary on the PATH, and `orca agent installed` answered by `answer`.
 */
async function detectWith(answer: OrcaRunner, extraModels: Record<string, string | FixtureModel[]> = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'orchestra-userdata-'))
  const emptyPath = mkdtempSync(join(tmpdir(), 'orchestra-path-'))
  const catalogEntries: Record<string, string | FixtureModel[]> = { claude: 'opus', codex: 'gpt', gemini: 'pro', ...extraModels }
  const entries = Object.entries(catalogEntries).map(([agent, spec]) => ({
    agent,
    discovered: {
      at: 1,
      models: typeof spec === 'string' ? [{ id: spec, label: spec }] : spec.map((model) => ({ label: model.id, ...model }))
    }
  }))
  writeFileSync(join(userData, 'agent-model-catalog.json'), JSON.stringify({ entries }))
  const asked: Array<{ args: string[]; timeoutMs: number }> = []
  setOrcaRunner((args, env, timeoutMs) => {
    asked.push({ args, timeoutMs })
    return answer(args, env, timeoutMs)
  })
  return runWithCleanup(async () => {
    const result = await detectAgents({ ORCA_USER_DATA_PATH: userData, PATH: emptyPath }, process.platform, userData)
    return { ...result, asked }
  }, () => {
    setOrcaRunner(null)
  }, () => removeTempFolder(userData), () => removeTempFolder(emptyPath))
}

const listed =
  (agents: Array<{ id: string; name: string; default: boolean }>): OrcaRunner =>
  async () => ({ agents })
const usable = (agents: Array<{ id: string; installed: boolean; enabled: boolean }>) => agents.filter((agent) => agent.installed && agent.enabled).map((agent) => agent.id)

test("Orca's list decides: the agents it lists are available, its default marked, each with its catalog models", async () => {
  const result = await detectWith(
    listed([
      { id: 'codex', name: 'Codex CLI', default: false },
      { id: 'claude', name: 'Claude Code', default: true }
    ])
  )
  assert.deepEqual(result.asked, [{ args: ['agent', 'installed'], timeoutMs: ORCA_AGENTS_TIMEOUT_MS }], 'asked once, with no --worktree, waiting 10 s')
  assert.equal(ORCA_AGENTS_TIMEOUT_MS, 10_000)
  assert.equal(result.fallbackReason, null)
  assert.deepEqual(usable(result.agents), ['codex', 'claude'])
  assert.deepEqual(
    result.agents.slice(0, 2).map((agent) => agent.id),
    ['codex', 'claude'],
    "the available agents come first, in Orca's order"
  )
  const claude = result.agents.find((agent) => agent.id === 'claude')
  const codex = result.agents.find((agent) => agent.id === 'codex')
  assert.equal(claude?.isDefault, true)
  assert.equal(codex?.isDefault, false)
  assert.equal(claude?.label, 'Claude Code', "Orca's name is the label")
  assert.equal(claude?.takes, 'model+effort', 'takes still comes from the table')
  assert.deepEqual(claude?.models.map((model) => model.id), ['opus'])
  assert.deepEqual(codex?.models.map((model) => model.id), ['gpt'])
})

test('a known agent Orca does not list is not installed, even with catalog models, and stays in the result', async () => {
  const result = await detectWith(listed([{ id: 'claude', name: 'Claude', default: true }]))
  const codex = result.agents.find((agent) => agent.id === 'codex')
  assert.ok(codex, 'kept, so a saved CLI can still be named')
  assert.equal(codex?.installed, false)
  assert.equal(codex?.label, 'Codex')
  assert.deepEqual(usable(result.agents), ['claude'])
})

test('an agent Orca lists that the table does not hold is available under its name, takes none and has no models', async () => {
  const result = await detectWith(
    listed([
      { id: 'my-custom-agent', name: 'My Custom Agent', default: false },
      { id: 'claude', name: 'Claude', default: true }
    ]),
    { 'my-custom-agent': 'custom-model' }
  )
  const custom = result.agents[0]
  assert.deepEqual(
    { id: custom.id, label: custom.label, installed: custom.installed, enabled: custom.enabled, isDefault: custom.isDefault, takes: custom.takes, models: custom.models },
    { id: 'my-custom-agent', label: 'My Custom Agent', installed: true, enabled: true, isDefault: false, takes: 'none', models: [] }
  )
  assert.deepEqual(usable(result.agents), ['my-custom-agent', 'claude'])
})

test('an agent Orca lists that takes none has no models, even when the catalog holds some', async () => {
  const result = await detectWith(listed([{ id: 'gemini', name: 'Gemini', default: false }]))
  assert.deepEqual(result.agents[0].models, [])
})

test("Pi takes model+effort and holds Orca's catalog models in both Orca's list and the fallback", async () => {
  assert.deepEqual(
    KNOWN_AGENTS.find((agent) => agent.id === 'pi'),
    { id: 'pi', label: 'Pi', bins: ['pi'], takes: 'model+effort' }
  )
  const piEfforts = [
    { value: 'off', label: 'Off' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' }
  ]
  const piModels: FixtureModel[] = [
    { id: 'provider-a/model-1', label: 'Model 1', efforts: piEfforts },
    { id: 'provider-b/model-2', label: 'Model 2' }
  ]
  const fromOrca = await detectWith(listed([{ id: 'pi', name: 'Pi', default: false }]), { pi: piModels })
  const fromFiles = await detectWith(
    async () => {
      throw new OrcaError('Unknown command: agent installed', { code: 'invalid_argument' })
    },
    { pi: piModels }
  )
  assert.equal(fromOrca.fallbackReason, null)
  assert.equal(fromFiles.fallbackReason, 'this Orca has no "orca agent installed"')
  for (const { agents } of [fromOrca, fromFiles]) {
    const pi = agents.find((agent) => agent.id === 'pi')
    assert.ok(pi)
    assert.equal(pi.installed, true)
    assert.equal(pi.enabled, true)
    assert.equal(pi.takes, 'model+effort')
    assert.deepEqual(
      pi.models.map((model) => model.id),
      ['provider-a/model-1', 'provider-b/model-2']
    )
    assert.deepEqual(pi.models[0].efforts, piEfforts)
    assert.deepEqual(pi.models[1].efforts, [])
  }
})

test("Qwen Code uses Orca's id in its list and in the fallback", async () => {
  const id = 'qwen-code'
  const label = 'Qwen Code'
  const fromOrca = await detectWith(listed([{ id, name: label, default: false }]))
  const fromFiles = await detectWith(
    async () => {
      throw new OrcaError('Unknown command: agent installed', { code: 'invalid_argument' })
    },
    { [id]: 'qwen-model' }
  )
  assert.equal(fromOrca.fallbackReason, null)
  assert.equal(fromFiles.fallbackReason, 'this Orca has no "orca agent installed"')
  for (const { agents } of [fromOrca, fromFiles]) {
    const qwen = agents.filter((agent) => agent.label === label)
    assert.deepEqual(qwen.map((agent) => agent.id), [id])
    assert.equal(qwen[0].installed, true)
    assert.equal(qwen[0].enabled, true)
    assert.equal(agents.some((agent) => agent.id === 'qwen'), false)
  }
})

test("an Orca without the command: today's detection, and the reason says so", async () => {
  const result = await detectWith(async () => {
    throw new OrcaError('Unknown command: agent installed', { code: 'invalid_argument' })
  })
  assert.equal(result.fallbackReason, 'this Orca has no "orca agent installed"')
  const codex = result.agents.find((agent) => agent.id === 'codex')
  assert.equal(codex?.installed, true, 'catalog models count as installed in the fallback')
  assert.equal(codex?.label, 'Codex')
  assert.deepEqual(usable(result.agents).sort(), ['claude', 'codex', 'gemini'])
})

test("another failure, a timeout or an answer in another shape: today's detection, and the reason names it", async () => {
  const failed = await detectWith(async () => {
    throw new OrcaError('the runtime is not reachable', { code: 'runtime_unavailable' })
  })
  assert.equal(failed.fallbackReason, '"orca agent installed" failed: the runtime is not reachable')
  assert.equal(failed.agents.find((agent) => agent.id === 'claude')?.installed, true)

  const timedOut = await detectWith(async () => {
    throw new OrcaError('orca failed', { timedOut: true })
  })
  assert.equal(timedOut.fallbackReason, '"orca agent installed" did not answer within 10 s')
  assert.equal(timedOut.agents.find((agent) => agent.id === 'claude')?.installed, true)

  for (const answer of [null, { agents: 'claude' }, { agents: [{ id: 'claude' }] }, { agents: [{ id: '', name: 'X', default: false }] }]) {
    const odd = await detectWith(async () => answer)
    assert.equal(odd.fallbackReason, '"orca agent installed" gave an answer this board does not know', JSON.stringify(answer))
    assert.equal(odd.agents.find((agent) => agent.id === 'claude')?.installed, true)
  }
})
