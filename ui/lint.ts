// The `lint` script: builds the editor, then fails when the files it writes differ from git's index. The index holds
// what a merge would land, so a rebuilt editor/ is up to date only once it is staged or committed. The failure names
// each file and the fix, but not the files themselves: they are minified.
const build = Bun.spawnSync([process.execPath, 'build.ts'], {
  cwd: import.meta.dir,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit'
})
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1)

const gitLines = (args: string[]): string[] => {
  const result = Bun.spawnSync(['git', ...args], { cwd: import.meta.dir })
  if (result.exitCode !== 0) {
    process.stderr.write(result.stderr.toString())
    process.exit(result.exitCode ?? 1)
  }
  return result.stdout
    .toString()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

// A path from the repository root, since diff.relative in a person's config would otherwise print none from ui/.
const changed = [
  ...new Set([
    ...gitLines(['diff', '--name-only', '--no-relative', '--', '../editor']),
    ...gitLines(['ls-files', '--others', '--exclude-standard', '--full-name', '--', '../editor'])
  ])
]

if (changed.length) {
  for (const file of changed) console.error(`${file} is not what the source builds to.`)
  console.error('Run `bun run build` in ui/ and commit editor/.')
  process.exit(1)
}
