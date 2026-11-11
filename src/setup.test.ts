import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import { BOARD_FILE, boardFileTarget, checkTeamFolder, comparable, defaultTeamFolder, focusedWorkspace, folderSuggestions, LEGACY_BOARD_FILE, ownerOf, PLUGIN_FOLDER_WARNING, pluginFolderWarning, TEAM_DIR, type WorkspaceEntry } from './setup'

const win = process.platform === 'win32'
const p = (unix: string) => (win ? `C:${unix.replace(/\//g, '\\')}` : unix)
const ws = (id: string, name: string, path: string, branch: string | null = 'main'): WorkspaceEntry => ({ id, kind: 'worktree', name, path: p(path), branch, hostId: null })

const app = ws('w1', 'app', '/code/app')
const appFix = ws('w2', 'app', '/code/app-fix', 'fix/login')
const docs = ws('w3', 'docs', '/code/docs')
const all = [app, appFix, docs]

test('paths compare without case on Windows and without trailing slashes', () => {
  assert.equal(comparable('C:\\Code\\App\\', 'win32'), 'c:/code/app')
  assert.equal(comparable('/Code/App/', 'linux'), '/Code/App')
})

test('the owner of a path is the deepest workspace that holds it', () => {
  const nested = ws('w4', 'inner', '/code/app/packages/inner')
  assert.equal(ownerOf(p('/code/app/.orca-team'), [app, nested])?.id, 'w1')
  assert.equal(ownerOf(p('/code/app/packages/inner/x'), [app, nested])?.id, 'w4')
  assert.equal(ownerOf(p('/code/app'), [app])?.id, 'w1')
  assert.equal(ownerOf(p('/code/application'), [app]), null)
})

test('the focused workspace is matched by name, then by branch', () => {
  assert.equal(focusedWorkspace({ displayName: 'app', branch: 'fix/login' }, all)?.id, 'w2')
  assert.equal(focusedWorkspace({ displayName: 'app', branch: 'other' }, all)?.id, 'w1')
  assert.equal(focusedWorkspace({ displayName: 'docs', branch: 'main' }, all)?.id, 'w3')
  assert.equal(focusedWorkspace({ displayName: 'nope', branch: 'main' }, all), null)
  assert.equal(focusedWorkspace(null, all), null)
})

test('without a team folder the team goes in the focused workspace .orca-team', () => {
  assert.equal(defaultTeamFolder(all, appFix), join(p('/code/app-fix'), TEAM_DIR))
  assert.equal(defaultTeamFolder([docs], null), join(p('/code/docs'), TEAM_DIR))
  assert.equal(defaultTeamFolder(all, null), null)
  assert.equal(defaultTeamFolder([], null), null)
})

test('the board file sits in the team folder when a workspace holds it, else in the focused workspace', () => {
  const inApp = boardFileTarget(p('/code/app/.orca-team'), all, docs)
  assert.equal(inApp?.workspace.id, 'w1')
  assert.equal(inApp?.file, join(p('/code/app/.orca-team'), BOARD_FILE))
  const noFolder = boardFileTarget(null, all, docs)
  assert.equal(noFolder?.workspace.id, 'w3')
  assert.equal(noFolder?.file, join(p('/code/docs'), TEAM_DIR, BOARD_FILE))
  const outside = boardFileTarget(p('/elsewhere/.orca-team'), all, appFix)
  assert.equal(outside?.workspace.id, 'w2')
  assert.equal(boardFileTarget(null, [docs], null)?.workspace.id, 'w3')
  assert.equal(boardFileTarget(null, all, null), null)
  assert.equal(boardFileTarget(null, [], null), null)
})

test('Setup offers existing teams first, then the focused workspace', () => {
  const hasTeam = (folder: string) => folder === join(p('/code/docs'), TEAM_DIR)
  const list = folderSuggestions(all, appFix, hasTeam)
  assert.deepEqual(
    list.map((entry) => [entry.workspace, entry.branch, entry.hasTeam, entry.focused]),
    [
      ['docs', 'main', true, false],
      ['app-fix', 'fix/login', false, true]
    ]
  )
  assert.equal(list[1].path, join(p('/code/app-fix'), TEAM_DIR))
  assert.deepEqual(folderSuggestions(all, null, () => false), [])
  assert.equal(folderSuggestions(all, docs, hasTeam).length, 1)
})

test('a typed team folder must be a full path to a folder, or to a new folder in an existing one', () => {
  const dirs = new Set([p('/code'), p('/code/app'), p('/code/app/.orca-team')].map((path) => resolve(path)))
  const files = new Set([resolve(p('/code/app/readme.md'))])
  const exists = (path: string) => dirs.has(path) || files.has(path)
  const isDirectory = (path: string) => dirs.has(path)
  assert.equal(checkTeamFolder(p('/code/app/.orca-team'), exists, isDirectory), resolve(p('/code/app/.orca-team')))
  assert.equal(checkTeamFolder(`  "${p('/code/app/.orca-team')}"  `, exists, isDirectory), resolve(p('/code/app/.orca-team')))
  assert.equal(checkTeamFolder(p('/code/new-team'), exists, isDirectory), resolve(p('/code/new-team')))
  assert.throws(() => checkTeamFolder('', exists, isDirectory), /Enter the team folder/)
  assert.throws(() => checkTeamFolder('.orca-team', exists, isDirectory), /full path/)
  assert.throws(() => checkTeamFolder(p('/code/app/readme.md'), exists, isDirectory), /is a file/)
  assert.throws(() => checkTeamFolder(p('/missing/deep/.orca-team'), exists, isDirectory), /does not exist/)
})

test('a new board file is named Orchestra Board; a folder that has only the old board.orchestraboard keeps opening it', () => {
  const team = p('/code/app/.orca-team')
  const legacy = join(team, LEGACY_BOARD_FILE)
  assert.equal(BOARD_FILE, 'Orchestra Board.orchestraboard')
  assert.equal(boardFileTarget(team, all, null, process.platform, () => false)?.file, join(team, BOARD_FILE))
  assert.equal(boardFileTarget(team, all, null, process.platform, (path) => path === legacy)?.file, legacy)
  assert.equal(boardFileTarget(team, all, null, process.platform, () => true)?.file, join(team, BOARD_FILE), 'with both, the new one opens')
  const inDocs = join(p('/code/docs'), TEAM_DIR)
  assert.equal(boardFileTarget(null, all, docs, process.platform, (path) => path === join(inDocs, LEGACY_BOARD_FILE))?.file, join(inDocs, LEGACY_BOARD_FILE))
})

test('Settings → Board warns when the team folder is inside the plugin folder, and not when it is outside or the board is installed', () => {
  const checkout = String.raw`C:\code\orchestra-board`
  const runtime = String.raw`C:\code\orchestra-board-runtime`
  assert.equal(pluginFolderWarning(String.raw`C:\code\orchestra-board\.orca-team`, checkout, 'win32'), PLUGIN_FOLDER_WARNING, 'dev-loaded checkout')
  assert.equal(pluginFolderWarning('c:/Code/Orchestra-Board/.orca-team/', checkout, 'win32'), PLUGIN_FOLDER_WARNING, 'case and slashes do not hide it')
  assert.equal(pluginFolderWarning(checkout, checkout, 'win32'), PLUGIN_FOLDER_WARNING, 'the plugin folder itself')
  assert.equal(pluginFolderWarning(String.raw`C:\code\orchestra-board\.orca-team`, runtime, 'win32'), null, 'runtime folder next to the checkout')
  assert.equal(pluginFolderWarning(String.raw`C:\code\orchestra-board-runtime-team\.orca-team`, runtime, 'win32'), null, 'a sibling that shares the name prefix')
  const installed = String.raw`C:\Users\me\AppData\Roaming\orca\plugins\orchestra-board`
  assert.equal(pluginFolderWarning(String.raw`C:\code\app\.orca-team`, installed, 'win32'), null, 'installed board')
  assert.equal(pluginFolderWarning('/home/me/app/.orca-team', '/home/me/.config/orca/plugins/orchestra-board', 'linux'), null, 'installed board on Linux')
  assert.equal(pluginFolderWarning('/home/me/Board/.orca-team', '/home/me/board', 'linux'), null, 'case counts outside Windows')
  assert.equal(pluginFolderWarning(null, checkout, 'win32'), null, 'no team folder yet')
})
