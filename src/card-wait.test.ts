import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'
import { CheckoutWait, CleanupWait, PickWait, startable, StartQueue } from './card-wait'
import type { BoardItem } from './protocol'

/** The plugin's storage as Orca keeps it: what one worker writes, the next one (after a reload) reads. */
function memoryStorage(): { data: Record<string, unknown>; get(key: string): Promise<unknown>; set(key: string, value: never): Promise<void> } {
  const data: Record<string, unknown> = {}
  return {
    data,
    get: async (key) => (key in data ? JSON.parse(JSON.stringify(data[key])) : undefined),
    set: async (key, value) => {
      data[key] = JSON.parse(JSON.stringify(value))
    }
  }
}

function card(key: string, changes: Partial<BoardItem> = {}): BoardItem {
  const name = key.replace(/^spec:/, '')
  return { key, state: 'not-started', specFile: `tasks/${name}.md`, taskId: null, ...changes } as BoardItem
}

function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'orchestra-wait-'))
  mkdirSync(join(folder, 'tasks'))
  return runWithCleanup(() => run(folder), () => removeTempFolder(folder))
}

const spec = (folder: string, name: string) => writeFileSync(join(folder, 'tasks', `${name}.md`), '# Task: x\n')

test('a waiting card is read back after a reload, per team folder', async () => {
  const storage = memoryStorage()
  const before = new CheckoutWait(storage, () => undefined)
  await before.add('/team-a', 'spec:agent-a-write-docs')
  await before.add('/team-a', 'spec:agent-a-write-docs')
  await before.add('/team-b', 'spec:agent-archive-other')
  const after = new CheckoutWait(storage, () => undefined)
  assert.deepEqual(await after.keys('/team-a'), ['spec:agent-a-write-docs'])
  assert.deepEqual(await after.keys('/team-b'), ['spec:agent-archive-other'])
  await after.delete('/team-a', 'spec:agent-a-write-docs')
  assert.deepEqual(storage.data.checkoutWait, { '/team-b': ['spec:agent-archive-other'] })
})

test('an assign that renames a waiting card keeps it waiting under the new name, after a reload too', async () => {
  const storage = memoryStorage()
  const wait = new CheckoutWait(storage, () => undefined)
  await wait.add('/team', 'spec:unassigned-write-docs')
  await wait.rename('/team', 'spec:unassigned-write-docs', 'spec:agent-a-write-docs')
  await wait.rename('/team', 'spec:not-waiting', 'spec:agent-a-not-waiting')
  assert.deepEqual(await new CheckoutWait(storage, () => undefined).keys('/team'), ['spec:agent-a-write-docs'])
})

test('a board read taken before the rename does not drop the waiting card; a started card or a removed spec does', () =>
  withFolder(async (folder) => {
    const wait = new CheckoutWait(memoryStorage(), () => undefined)
    for (const name of ['agent-a-write-docs', 'agent-a-started', 'agent-a-removed']) await wait.add(folder, `spec:${name}`)
    spec(folder, 'agent-a-write-docs')
    spec(folder, 'agent-a-started')
    // The read lists the card under its name before the assign (unassigned-write-docs), and the started card as started.
    const stale = new Map([card('spec:unassigned-write-docs'), card('spec:agent-a-started', { taskId: 'task_1', state: 'working' })].map((item) => [item.key, item]))
    await wait.settle(folder, stale)
    assert.deepEqual(await wait.keys(folder), ['spec:agent-a-write-docs'])
    // Listed and still not started: it waits on.
    await wait.settle(folder, new Map([['spec:agent-a-write-docs', card('spec:agent-a-write-docs')]]))
    assert.deepEqual(await wait.keys(folder), ['spec:agent-a-write-docs'])
  }))

test('stored keys that are not spec keys are dropped, and unreadable storage starts empty', () =>
  withFolder(async (folder) => {
    const storage = memoryStorage()
    storage.data.checkoutWait = { [folder]: ['nonsense', 42, 'spec:agent-a-write-docs'] }
    spec(folder, 'agent-a-write-docs')
    const wait = new CheckoutWait(storage, () => undefined)
    await wait.settle(folder, new Map())
    assert.deepEqual(await wait.keys(folder), ['spec:agent-a-write-docs'])
    const logged: string[] = []
    const broken = new CheckoutWait({ get: async () => Promise.reject(new Error('storage is down')), set: async () => undefined }, (message) => logged.push(message))
    assert.deepEqual(await broken.keys(folder), [])
    assert.match(logged[0], /could not be read: storage is down/)
  }))

test("an inbox card stops waiting for its worker once it has one or is closed, or waits for a task with its assignee; the picker's assign whose start failed waits on", () =>
  withFolder(async (folder) => {
    const storage = memoryStorage()
    const wait = new PickWait(storage, () => undefined)
    const names = ['unassigned-new', 'unassigned-waits', 'agent-a-not-started', 'agent-a-waits', 'unassigned-started', 'unassigned-closed', 'unassigned-gone']
    for (const name of names) await wait.add(folder, `spec:${name}`)
    for (const name of names.slice(0, 6)) spec(folder, name)
    const listed = [
      card('spec:unassigned-new', { persona: '-' }),
      card('spec:unassigned-waits', { persona: '-', state: 'waiting' }),
      card('spec:agent-a-not-started', { persona: 'agent-a' }),
      card('spec:agent-a-waits', { persona: 'agent-a', state: 'waiting' }),
      card('spec:unassigned-started', { persona: '-', taskId: 'task_1', state: 'working' }),
      card('spec:unassigned-closed', { persona: '-', state: 'closed' })
    ]
    await wait.settle(folder, new Map(listed.map((item) => [item.key, item])))
    assert.deepEqual(await new PickWait(storage, () => undefined).keys(folder), ['spec:unassigned-new', 'spec:unassigned-waits', 'spec:agent-a-not-started'])
    // A list of its own in the storage, next to the cards waiting for a clean checkout.
    assert.deepEqual(Object.keys(storage.data), ['pickWait'])
  }))

test('a card the person queued keeps its worker (none for a card with an assignee) after a reload and an assign; it leaves once started, closed, waiting for a task or gone', () =>
  withFolder(async (folder) => {
    const storage = memoryStorage()
    const queue = new StartQueue(storage, () => undefined)
    const names = ['unassigned-manual', 'agent-a-started', 'agent-a-closed', 'agent-a-waits', 'agent-a-after-removed', 'agent-a-gone']
    for (const name of names) await queue.add(folder, `spec:${name}`, { agent: name.startsWith('unassigned-') ? 'agent-a' : null })
    await queue.rename(folder, 'spec:unassigned-manual', 'spec:agent-a-manual')
    for (const name of ['agent-a-manual', ...names.slice(1, 5)]) spec(folder, name)
    const backlog = { column: 'Backlog' } as Partial<BoardItem>
    const read = new Map(
      [
        // Not on this read yet (an assign renamed it since): it stays while its spec is there.
        card('spec:agent-a-started', { column: 'In Progress', taskId: 'task_1', state: 'working' }),
        card('spec:agent-a-closed', { column: 'Done', state: 'closed' }),
        card('spec:agent-a-waits', { ...backlog, state: 'waiting', waitingFor: ['Base'], waitingForRemoved: [] }),
        card('spec:agent-a-after-removed', { ...backlog, state: 'waiting', waitingFor: ['Gone'], waitingForRemoved: ['Gone'] })
      ].map((item) => [item.key, item])
    )
    await queue.settle(folder, read)
    const reloaded = new StartQueue(storage, () => undefined)
    assert.deepEqual(await reloaded.entries(folder), { 'spec:agent-a-manual': { agent: 'agent-a' }, 'spec:agent-a-after-removed': { agent: null } })
    assert.equal(await reloaded.delete(folder, 'spec:agent-a-manual'), true, 'taken out of the queue')
    assert.equal(await reloaded.delete(folder, 'spec:agent-a-manual'), false)
    assert.equal(startable(card('spec:x', { ...backlog, startManual: true } as Partial<BoardItem>)), true, 'a manual card is one Start starts')
  }))

test("a Done card whose cleanup waits for a lead's run keeps waiting across a reload and a board read that predates its verdict, and stops once its spec is gone", () =>
  withFolder(async (folder) => {
    const storage = memoryStorage()
    const wait = new CleanupWait(storage, () => undefined)
    for (const name of ['agent-a-closed', 'agent-a-merged', 'agent-a-gone']) await wait.add(folder, `spec:${name}`)
    await wait.add(folder, 'spec:agent-a-closed')
    spec(folder, 'agent-a-closed')
    spec(folder, 'agent-a-merged')
    assert.deepEqual(Object.keys(storage.data), ['cleanupWait'], 'a list of its own in the storage')
    const reloaded = new CleanupWait(storage, () => undefined)
    // A read that shows the card Under Review (taken just before its verdict) is not the end of the wait; a card the read does not list waits while its spec is there.
    await reloaded.settle(folder, new Map([['spec:agent-a-closed', card('spec:agent-a-closed', { column: 'Under Review' })]]))
    assert.deepEqual(await reloaded.keys(folder), ['spec:agent-a-closed', 'spec:agent-a-merged'])
    await reloaded.delete(folder, 'spec:agent-a-closed')
    assert.deepEqual(await new CleanupWait(storage, () => undefined).keys(folder), ['spec:agent-a-merged'])
    await reloaded.delete(folder, 'spec:agent-a-merged')
    assert.deepEqual(storage.data.cleanupWait, {}, 'a cleanup that ran leaves nothing behind')
  }))
