// The team folder before one is set: the default (<focused workspace>/.orca-team), where the board's file
// goes so Orca can open it, and, for "Change folder" in Settings → Board, the folders it offers and the
// checks on a typed path. Node only: never imported by the editor.
import { existsSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isTeamFolder } from './board-source'
import type { FolderSuggestion } from './protocol'

/** Where a repository keeps its team (README, "The team folder"). */
export const TEAM_DIR = '.orca-team'
/** The board's file. Its editor tab shows the file name: Orca has no tab-title API for custom editors. */
export const BOARD_FILE = 'Orchestra Board.orchestraboard'
/** The board's file in earlier versions, still opened where it exists: a file that may be open is never renamed. */
export const LEGACY_BOARD_FILE = 'board.orchestraboard'

/** One row of Orca's `workspace.list`. */
export type WorkspaceEntry = { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }
/** What `workspace.readContext` says about the focused workspace. */
export type FocusContext = { branch: string; displayName: string } | null

export class SetupError extends Error {
  code = 'invalid_params'
}

export function comparable(path: string, platform: NodeJS.Platform = process.platform): string {
  const forward = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return platform === 'win32' ? forward.toLowerCase() : forward
}

/** The workspace that holds a path (the deepest one), or null. */
export function ownerOf(path: string, workspaces: WorkspaceEntry[], platform: NodeJS.Platform = process.platform): WorkspaceEntry | null {
  const target = comparable(path, platform)
  return (
    workspaces
      .filter((workspace) => {
        const root = comparable(workspace.path, platform)
        return target === root || target.startsWith(`${root}/`)
      })
      .sort((a, b) => b.path.length - a.path.length)[0] ?? null
  )
}

/** `workspace.readContext` names the focused workspace only by display name and branch. */
export function focusedWorkspace(context: FocusContext, workspaces: WorkspaceEntry[]): WorkspaceEntry | null {
  if (!context) return null
  const named = workspaces.filter((workspace) => workspace.name === context.displayName)
  return named.find((workspace) => (workspace.branch ?? '') === context.branch) ?? named[0] ?? null
}

/** The workspace a new team goes in: the focused one, or the only one when none is focused. */
function homeWorkspace(workspaces: WorkspaceEntry[], focused: WorkspaceEntry | null): WorkspaceEntry | null {
  return focused ?? (workspaces.length === 1 ? workspaces[0] : null)
}

/**
 * The team folder used when none is set: <focused workspace>/.orca-team. Agents start in the folder that
 * holds the team folder, so it belongs at the root of the workspace they work in. Null without a workspace.
 */
export function defaultTeamFolder(workspaces: WorkspaceEntry[], focused: WorkspaceEntry | null): string | null {
  const home = homeWorkspace(workspaces, focused)
  return home ? join(home.path, TEAM_DIR) : null
}

/** The board's file in a folder: the old board.orchestraboard while only that one exists, else BOARD_FILE. */
export function boardFileIn(folder: string, exists: (path: string) => boolean = existsSync): string {
  const legacy = join(folder, LEGACY_BOARD_FILE)
  const current = join(folder, BOARD_FILE)
  return !exists(current) && exists(legacy) ? legacy : current
}

/**
 * Where the board's file goes. Orca opens files of a workspace only, so it sits in the team folder when a
 * workspace holds that folder, else in <focused workspace>/.orca-team. Null when Orca has no workspace.
 */
export function boardFileTarget(
  teamFolder: string | null,
  workspaces: WorkspaceEntry[],
  focused: WorkspaceEntry | null,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync
): { workspace: WorkspaceEntry; file: string } | null {
  const owner = teamFolder ? ownerOf(teamFolder, workspaces, platform) : null
  if (teamFolder && owner) return { workspace: owner, file: boardFileIn(teamFolder, exists) }
  const home = homeWorkspace(workspaces, focused)
  return home ? { workspace: home, file: boardFileIn(join(home.path, TEAM_DIR), exists) } : null
}

/**
 * The folders "Change folder" offers: every workspace whose .orca-team already holds a team, then the
 * focused workspace's .orca-team. Other folders are typed in.
 */
export function folderSuggestions(
  workspaces: WorkspaceEntry[],
  focused: WorkspaceEntry | null,
  hasTeam: (folder: string) => boolean = isTeamFolder,
  platform: NodeJS.Platform = process.platform
): FolderSuggestion[] {
  const seen = new Set<string>()
  const list: FolderSuggestion[] = []
  for (const workspace of workspaces) {
    const path = join(workspace.path, TEAM_DIR)
    const isFocused = workspace.id === focused?.id
    const team = hasTeam(path)
    if (!team && !isFocused) continue
    const key = comparable(path, platform)
    if (seen.has(key)) continue
    seen.add(key)
    // Orca names a worktree workspace after its branch, so the folder name tells repositories apart.
    list.push({ path, workspace: basename(workspace.path) || workspace.name, branch: workspace.branch, hasTeam: team, focused: isFocused })
  }
  return list.sort((a, b) => Number(b.hasTeam) - Number(a.hasTeam) || Number(b.focused) - Number(a.focused) || a.workspace.localeCompare(b.workspace))
}

/** A typed team folder: a full path, to a folder or to a missing folder whose parent exists. */
export function checkTeamFolder(input: string, exists: (path: string) => boolean = existsSync, isDirectory: (path: string) => boolean = (path) => statSync(path).isDirectory()): string {
  const raw = input.trim().replace(/^(["'])(.*)\1$/, '$2').trim()
  if (!raw) throw new SetupError(`Enter the team folder, for example C:\\repo\\${TEAM_DIR}.`)
  if (!isAbsolute(raw)) throw new SetupError(`Use a full path, for example C:\\repo\\${TEAM_DIR}, not "${raw}".`)
  const folder = resolve(raw)
  if (exists(folder)) {
    if (!isDirectory(folder)) throw new SetupError(`${folder} is a file, not a folder.`)
    return folder
  }
  if (!exists(dirname(folder))) throw new SetupError(`${dirname(folder)} does not exist. Pick a folder inside an existing one.`)
  return folder
}

/** What Settings → Board says when the team folder lies inside the board's own plugin folder (README, "Developing the board"). */
export const PLUGIN_FOLDER_WARNING =
  "The team folder is inside the board's own plugin folder. In Orca's dev mode every write here reloads the board. Run node scripts/dev-runtime.mjs setup."

/**
 * The warning for a team folder inside `pluginRoot`, the folder the board runs from, else null. Orca's dev mode reloads
 * the plugin on every change in that folder; an installed board runs from a copy in Orca's plugins folder, which holds
 * no team folder, so it never warns.
 */
export function pluginFolderWarning(teamFolder: string | null, pluginRoot: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!teamFolder) return null
  const target = comparable(teamFolder, platform)
  const root = comparable(pluginRoot, platform)
  return target === root || target.startsWith(`${root}/`) ? PLUGIN_FOLDER_WARNING : null
}
