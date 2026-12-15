// Syntax colors for the diff view, from Prism's tokenizer (bundled; no network at run time). Prism only
// tokenizes here: the view draws the spans itself, so word highlights can cut across tokens.
import './prism-manual'
import 'prismjs/components/prism-core'
import 'prismjs/components/prism-clike'
import 'prismjs/components/prism-javascript'
import 'prismjs/components/prism-markup'
import 'prismjs/components/prism-css'
import 'prismjs/components/prism-typescript'
import 'prismjs/components/prism-jsx'
import 'prismjs/components/prism-tsx'
import 'prismjs/components/prism-json'
import 'prismjs/components/prism-markdown'
import 'prismjs/components/prism-bash'
import 'prismjs/components/prism-powershell'
import 'prismjs/components/prism-python'
import 'prismjs/components/prism-yaml'
import 'prismjs/components/prism-toml'
import 'prismjs/components/prism-ini'
import 'prismjs/components/prism-go'
import 'prismjs/components/prism-rust'
import 'prismjs/components/prism-java'
import 'prismjs/components/prism-c'
import 'prismjs/components/prism-cpp'
import 'prismjs/components/prism-csharp'
import 'prismjs/components/prism-ruby'
import 'prismjs/components/prism-sql'
import 'prismjs/components/prism-docker'
import type PrismApi from 'prismjs'

/** A run of text and its token type (Prism's, with aliases), or null for plain text. */
export type Segment = { text: string; type: string | null }

const BY_EXTENSION: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  json: 'json', jsonc: 'json', css: 'css', scss: 'css', less: 'css',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', svelte: 'markup',
  md: 'markdown', markdown: 'markdown',
  sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  py: 'python', yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini', conf: 'ini',
  go: 'go', rs: 'rust', java: 'java', kt: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', rb: 'ruby', sql: 'sql'
}

/** Prism's language for a path, from its extension (Dockerfile by name); null for a file it has none for. */
export function languageOf(path: string): string | null {
  const name = path.split('/').pop()?.toLowerCase() ?? ''
  if (name === 'dockerfile' || name.endsWith('.dockerfile')) return 'docker'
  const extension = name.includes('.') ? name.split('.').pop() ?? '' : ''
  return BY_EXTENSION[extension] ?? null
}

/** Above this the block is drawn plain: tokenizing a huge or minified block would stall the view. */
const MAX_TOKENIZE_CHARS = 200_000

const prism = () => (globalThis as unknown as { Prism?: typeof PrismApi }).Prism

function flatten(stream: Array<string | PrismApi.Token>, type: string | null, out: Segment[]): void {
  for (const token of stream) {
    if (typeof token === 'string') {
      out.push({ text: token, type })
      continue
    }
    const alias = Array.isArray(token.alias) ? token.alias.join(' ') : token.alias ?? ''
    const own = `${token.type} ${alias}`.trim()
    const content = token.content
    if (typeof content === 'string') out.push({ text: content, type: own })
    else flatten(Array.isArray(content) ? content : [content], own, out)
  }
}

/**
 * The lines of a block (consecutive lines of one side of a file) as segments per line. Tokenizing the block whole
 * keeps a comment or string that spans lines colored on each of them.
 */
export function highlightLines(lines: string[], language: string | null): Segment[][] {
  const plain = () => lines.map((line) => [{ text: line, type: null }])
  const grammar = language ? prism()?.languages[language] : undefined
  const text = lines.join('\n')
  if (!grammar || text.length > MAX_TOKENIZE_CHARS) return plain()
  try {
    const segments: Segment[] = []
    flatten(prism()!.tokenize(text, grammar), null, segments)
    const out: Segment[][] = [[]]
    for (const segment of segments) {
      const parts = segment.text.split('\n')
      parts.forEach((part, index) => {
        if (index > 0) out.push([])
        if (part) out[out.length - 1].push({ text: part, type: segment.type })
      })
    }
    return out.length === lines.length ? out : plain()
  } catch {
    return plain()
  }
}
