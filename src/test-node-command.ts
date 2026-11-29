/**
 * Append only the runtime's arguments to this shell line. On macOS and Linux,
 * exec replaces the shell with the runtime so a timed-out check kills Node itself.
 */
export function testNodeCommand(execPath = process.execPath, platform = process.platform): string {
  if (platform === 'win32') return `set "ELECTRON_RUN_AS_NODE=1" && "${execPath}"`
  return `ELECTRON_RUN_AS_NODE=1 exec '${execPath.replace(/'/g, `'\\''`)}'`
}
