// A file's hunks as the rows the diff view draws: split (old left, new right) or unified, with line numbers,
// the changed words of a changed line, syntax segments, and the runs of unchanged lines between hunks.
import type { DiffFile, DiffHunk } from '@protocol'
import { highlightLines, type Segment } from './syntax'

/** [start, end) character offsets of a line. */
export type Range = [number, number]

export type Line = { kind: 'ctx' | 'add' | 'del'; old: number | null; new: number | null; text: string; segments: Segment[]; marks: Range[] }

/**
 * Unchanged lines between hunks, in the new file's numbering: `start` to `end` (null: to the file's end, which is
 * not known yet). `offset` turns a new line number into the old one. `section` is the next hunk's `@@` context.
 */
export type Gap = { start: number; end: number | null; offset: number; section: string }

export type Part = { kind: 'gap'; gap: Gap } | { kind: 'lines'; lines: Line[] }

export type SplitRow = { left: Line | null; right: Line | null }

/** The first line a hunk covers on one side; a side with no lines names the line before it. */
const first = (start: number, count: number) => (count === 0 ? start + 1 : start)

const TOKEN = /\w+|\s+|[^\w\s]/g
const MAX_WORD_DIFF = 400

/**
 * The changed words of a removed line and the added line that replaces it, by a longest common subsequence of
 * their words. Null when the lines share too little for word marks to help, or are too long to compare.
 */
export function wordMarks(before: string, after: string): [Range[], Range[]] | null {
  const a = before.match(TOKEN) ?? []
  const b = after.match(TOKEN) ?? []
  if (!a.length || !b.length || a.length > MAX_WORD_DIFF || b.length > MAX_WORD_DIFF) return null
  const width = b.length + 1
  const table = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const keepA = new Array<boolean>(a.length).fill(false)
  const keepB = new Array<boolean>(b.length).fill(false)
  let shared = 0
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
      keepA[i] = keepB[j] = true
      shared += a[i].length
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1
    else j += 1
  }
  if (shared < Math.max(before.length, after.length) * 0.4) return null
  const ranges = (tokens: string[], keep: boolean[]) => {
    const out: Range[] = []
    let at = 0
    tokens.forEach((token, index) => {
      if (!keep[index]) {
        const last = out[out.length - 1]
        if (last && last[1] === at) last[1] = at + token.length
        else out.push([at, at + token.length])
      }
      at += token.length
    })
    return out
  }
  return [ranges(a, keepA), ranges(b, keepB)]
}

/** A hunk's lines with their numbers, syntax segments (each side tokenized as one block) and word marks. */
export function hunkLines(hunk: DiffHunk, language: string | null): Line[] {
  const oldSide: string[] = []
  const newSide: string[] = []
  for (const raw of hunk.lines) {
    if (raw[0] !== '+') oldSide.push(raw.slice(1))
    if (raw[0] !== '-') newSide.push(raw.slice(1))
  }
  const oldSegments = highlightLines(oldSide, language)
  const newSegments = highlightLines(newSide, language)
  const lines: Line[] = []
  let oldN = first(hunk.oldStart, hunk.oldLines)
  let newN = first(hunk.newStart, hunk.newLines)
  let oldIndex = 0
  let newIndex = 0
  for (const raw of hunk.lines) {
    const text = raw.slice(1)
    if (raw[0] === '-') lines.push({ kind: 'del', old: oldN++, new: null, text, segments: oldSegments[oldIndex++], marks: [] })
    else if (raw[0] === '+') lines.push({ kind: 'add', old: null, new: newN++, text, segments: newSegments[newIndex++], marks: [] })
    else {
      lines.push({ kind: 'ctx', old: oldN++, new: newN++, text, segments: newSegments[newIndex++], marks: [] })
      oldIndex += 1
    }
  }
  // Each run of removed lines and the added lines after it: the n-th removed line pairs with the n-th added one.
  for (let n = 0; n < lines.length; ) {
    if (lines[n].kind !== 'del') {
      n += 1
      continue
    }
    const dels: Line[] = []
    while (lines[n]?.kind === 'del') dels.push(lines[n++])
    const adds: Line[] = []
    while (lines[n]?.kind === 'add') adds.push(lines[n++])
    for (let pair = 0; pair < Math.min(dels.length, adds.length); pair += 1) {
      const marks = wordMarks(dels[pair].text, adds[pair].text)
      if (marks) [dels[pair].marks, adds[pair].marks] = marks
    }
  }
  return lines
}

/** Unchanged lines a gap loaded, numbered on both sides. */
export function gapLines(gap: Gap, texts: string[], language: string | null): Line[] {
  const segments = highlightLines(texts, language)
  return texts.map((text, index) => ({ kind: 'ctx', old: gap.start + index + gap.offset, new: gap.start + index, text, segments: segments[index], marks: [] }))
}

/** The gaps and hunks of a file, in order: a gap before each hunk that does not start at line 1, and one after the last unless it ends the file. */
export function fileParts(file: DiffFile, language: string | null): Part[] {
  const parts: Part[] = []
  let nextNew = 1
  let offset = 0
  for (const hunk of file.hunks) {
    const newFirst = first(hunk.newStart, hunk.newLines)
    const oldFirst = first(hunk.oldStart, hunk.oldLines)
    if (newFirst > nextNew) parts.push({ kind: 'gap', gap: { start: nextNew, end: newFirst - 1, offset: oldFirst - newFirst, section: hunk.section } })
    parts.push({ kind: 'lines', lines: hunkLines(hunk, language) })
    nextNew = newFirst + hunk.newLines
    offset = oldFirst + hunk.oldLines - nextNew
  }
  if (file.hunks.length && !file.endsAtEnd) parts.push({ kind: 'gap', gap: { start: nextNew, end: null, offset, section: '' } })
  return parts
}

/** Lines side by side: unchanged lines on both sides, each removed line next to the added line that replaces it. */
export function splitRows(lines: Line[]): SplitRow[] {
  const rows: SplitRow[] = []
  for (let n = 0; n < lines.length; ) {
    const line = lines[n]
    if (line.kind === 'ctx') {
      rows.push({ left: line, right: line })
      n += 1
      continue
    }
    const dels: Line[] = []
    while (lines[n]?.kind === 'del') dels.push(lines[n++])
    const adds: Line[] = []
    while (lines[n]?.kind === 'add') adds.push(lines[n++])
    for (let pair = 0; pair < Math.max(dels.length, adds.length); pair += 1) rows.push({ left: dels[pair] ?? null, right: adds[pair] ?? null })
  }
  return rows
}

/** A line's segments cut at its word marks, each piece with its token type and whether it is a changed word. */
export function markedPieces(line: Line): Array<{ text: string; type: string | null; marked: boolean }> {
  const pieces: Array<{ text: string; type: string | null; marked: boolean }> = []
  const marked = (at: number) => line.marks.some(([start, end]) => at >= start && at < end)
  let at = 0
  for (const segment of line.segments) {
    let piece = ''
    let state = marked(at)
    for (const char of segment.text) {
      const next = marked(at)
      if (next !== state && piece) {
        pieces.push({ text: piece, type: segment.type, marked: state })
        piece = ''
      }
      state = next
      piece += char
      at += char.length
    }
    if (piece) pieces.push({ text: piece, type: segment.type, marked: state })
  }
  return pieces
}
