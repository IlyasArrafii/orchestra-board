// Builds the Orchestra Board editor into the plugin: ../editor/{index.html, main.js, main.css}.
// The plugin loads no packages at runtime, so React, Radix, cmdk and dnd-kit are bundled in.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const ui = import.meta.dir
const out = join(ui, '..', 'editor')

// Find the Tailwind CLI the UI's installed dependencies hold. The lookup walks the folders above ui/ looking in
// node_modules, the way an import from ui/ is found, so this finds the workspace's node_modules or ui/node_modules,
// at the version the lockfile installed, without downloading anything. It does not use Bun.resolveSync because Bun's
// resolver falls back to its global install cache for a package that is not installed, which would hide a missing CLI.
function tailwindCli(): string {
  let dir = ui
  let packageJson: string | undefined
  for (;;) {
    const candidate = join(dir, 'node_modules', '@tailwindcss', 'cli', 'package.json')
    if (existsSync(candidate)) {
      packageJson = candidate
      break
    }
    if (dirname(dir) === dir) break
    dir = dirname(dir)
  }
  if (!packageJson) {
    console.error('Cannot find @tailwindcss/cli from ui/. Install the UI\'s dependencies as README.md describes.')
    process.exit(1)
  }
  const { bin } = JSON.parse(readFileSync(packageJson, 'utf8')) as { bin?: string | Record<string, string> }
  const entry = typeof bin === 'string' ? bin : Object.values(bin ?? {})[0]
  if (!entry) {
    console.error(`@tailwindcss/cli at ${packageJson} names no command to run. Install the UI's dependencies as README.md describes.`)
    process.exit(1)
  }
  return join(dirname(packageJson), entry)
}

const cli = tailwindCli()

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })

const result = await Bun.build({
  entrypoints: [join(ui, 'src', 'main.tsx')],
  outdir: out,
  naming: 'main.js',
  target: 'browser',
  format: 'esm',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' }
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

const tailwind = Bun.spawnSync({
  cmd: [process.execPath, cli, '-i', join(ui, 'src', 'styles.css'), '-o', join(out, 'main.css'), '--minify'],
  stdin: 'inherit',
  stdout: 'pipe',
  stderr: 'pipe'
})
if (tailwind.exitCode !== 0) {
  process.stderr.write(tailwind.stdout)
  process.stderr.write(tailwind.stderr)
  console.error(`Tailwind CSS failed with exit code ${tailwind.exitCode ?? 1}.`)
  process.exit(tailwind.exitCode ?? 1)
}

await writeFile(
  join(out, 'index.html'),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Orchestra Board</title>
    <link rel="stylesheet" href="./main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./main.js"></script>
  </body>
</html>
`
)
console.log(`Built ${out}`)
