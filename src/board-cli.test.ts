// The command line's files in board-cli.ts: one list names the modules scripts/orchestra-board.mjs imports from its own
// folder, and the board writes them before the command line.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { CLI_MODULES, ensureCli } from './board-cli'
import { removeTempFolder, runWithCleanup } from './test-temp-folder'

test('the list names the modules the command line imports from its folder, and no others', () => {
  const source = readFileSync(new URL('../scripts/orchestra-board.mjs', import.meta.url), 'utf8')
  // Every module the command line reads from its own folder: static, side-effect and dynamic imports, and re-exports.
  const imported = [...new Set([...source.matchAll(/(?:from\s+|import\s*\(?\s*)['"](\.\/[^'"]+)['"]/g)].map((match) => match[1].slice(2)))]
  assert.deepEqual(imported.sort(), CLI_MODULES.map((module) => module.name).sort(), 'the list and the command line imports name the same modules')
})

test('the board writes every module the command line imports, and rewrites one that is out of date', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchestra-cli-'))
  return runWithCleanup(async () => {
    await ensureCli(dir)
    for (const module of CLI_MODULES) {
      assert.equal(readFileSync(join(dir, module.name), 'utf8'), readFileSync(module.source, 'utf8'), `${module.name} holds the plugin's module`)
    }
    for (const module of CLI_MODULES) writeFileSync(join(dir, module.name), 'old')
    await ensureCli(dir)
    for (const module of CLI_MODULES) {
      assert.equal(readFileSync(join(dir, module.name), 'utf8'), readFileSync(module.source, 'utf8'), `${module.name} is rewritten when out of date`)
    }
  }, () => removeTempFolder(dir))
})
