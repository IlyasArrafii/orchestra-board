// The `lint` script: builds the editor, then fails when the files it writes differ from git's index. The index holds
// what a merge would land, so a rebuilt editor/ is up to date only once it is staged or committed. The failure names
// each file and the fix, but not the files themselves: they are minified.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

const build = Bun.spawnSync([process.execPath, 'build.ts'], {
  cwd: import.meta.dir,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit'
})
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1)

const root = join(import.meta.dir, '..')
const git = (args: string[]): string => {
  const result = Bun.spawnSync(['git', ...args], { cwd: root })
  if (result.exitCode !== 0) {
    process.stderr.write(result.stderr.toString())
    process.exit(result.exitCode ?? 1)
  }
  return result.stdout.toString()
}

// Read the staged blobs directly so cached stats and index flags cannot hide or invent changes.
const changed = new Set<string>()
for (const entry of git(['ls-files', '--stage', '-z', '--', 'editor/']).split('\0').filter(Boolean)) {
  const separator = entry.indexOf('\t')
  const [, blob, stage] = entry.slice(0, separator).split(' ')
  const file = entry.slice(separator + 1)
  // Hash by path so Git applies the same attributes (including line endings) as git add.
  if (
    stage !== '0' ||
    !lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() ||
    git(['hash-object', '--', file]).trim() !== blob
  ) {
    changed.add(file)
  }
}
for (const file of git(['ls-files', '--others', '--exclude-standard', '-z', '--', 'editor/']).split('\0').filter(Boolean)) {
  changed.add(file)
}

if (changed.size) {
  for (const file of changed) console.error(`${file} is not what the source builds to.`)
  console.error('Run `bun run build` in ui/ and commit editor/.')
  process.exit(1)
}
