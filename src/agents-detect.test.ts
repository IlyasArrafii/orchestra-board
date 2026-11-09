import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { catalogFromRows, parseCatalog, readCatalog, userDataCandidates } from './agents-detect'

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
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
    assert.match((await readCatalog(dir)).error ?? '', /none in the format this board knows/)
  })
  await withUserData(async (dir) => {
    writeFileSync(join(dir, 'agent-model-catalog.db'), 'this is not a SQLite file, and it is long enough to have a wrong header')
    const garbage = await readCatalog(dir)
    assert.equal(garbage.catalog.size, 0)
    assert.match(garbage.error ?? '', /^agent-model-catalog\.db (did not open|could not be read): .*not a database/)
  })
})
