// View conflicts: what conflicts between a task's branch and its base as the two are now, in View changes' look.
// Each conflicting file opens to its conflicts, the base's side and the task's side (split or unified, the original
// on demand), with the unchanged lines around them folded. Read-only: the footer hands the conflict to the resolver.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Eye, EyeOff, Loader2, UnfoldVertical, Wand2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, ConflictFile, ConflictPart, MergePhase, MergeView, TaskConflicts } from '@protocol'
import { Code, codeCell, FilesToolbar, FileShell, Note, numberCell, readMode, saveMode, type Mode } from '@/components/diff-view'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import type { Line } from '@/lib/diff-rows'
import { messageOf, request } from '@/lib/orca'
import { highlightLines, languageOf, type Segment } from '@/lib/syntax'
import { cn } from '@/lib/utils'
import { CONFLICT_CONTEXT, filterDiffFiles, RESOLVE_NOTE_LIMIT } from '@shared/model'

/** Files open on first view up to this many, as in View changes. */
const OPEN_UP_TO = 10

type Side = 'base' | 'task' | 'original'

/** Each side's colors: the theme's own, told apart by the headings that name the branches, not by color alone. */
const SIDE_BG: Record<Side, string> = { base: 'bg-status-progress/10', task: 'bg-status-review/10', original: 'bg-muted/60' }
const SIDE_NUMBER_BG: Record<Side, string> = { base: 'bg-status-progress/20', task: 'bg-status-review/20', original: 'bg-muted' }
const SIDE_SWATCH: Record<Side, string> = { base: 'bg-status-progress', task: 'bg-status-review', original: 'bg-muted-foreground' }
/** The marker git writes before each side, shown where View changes shows + and −. */
const SIDE_SIGN: Record<Side, string> = { base: '<', task: '>', original: '|' }

const line = (text: string, segments: Segment[] | undefined): Line => ({ kind: 'ctx', old: null, new: null, text, segments: segments ?? [{ text, type: null }], marks: [] })

type PaintedSide = { lines: Line[]; numbers: (number | null)[] }
/**
 * `run` names a run of unchanged lines by how many conflicts come before it, the same whether the file came cut (a
 * run's kept lines and its gap) or whole, so a run opened from a gap stays open once the whole file replaces it.
 */
type PaintedContext = { kind: 'context'; run: number; lines: Line[]; base: (number | null)[]; task: (number | null)[] }
type PaintedConflict = { kind: 'conflict'; index: number; base: PaintedSide; task: PaintedSide; original: (PaintedSide & { label: string }) | null }
/** A part with its lines' syntax colors: each side is highlighted as the file reads with that side taken. */
type Painted = PaintedContext | PaintedConflict | { kind: 'gap'; run: number; count: number }

function paint(parts: ConflictPart[], language: string | null): Painted[] {
  const version = (side: Side) => parts.flatMap((part) => (part.kind === 'context' ? part.lines : part.kind === 'conflict' ? ((side === 'original' ? part.original?.lines : part[side].lines) ?? []) : []))
  const colors = { base: highlightLines(version('base'), language), task: highlightLines(version('task'), language), original: highlightLines(version('original'), language) }
  const at = { base: 0, task: 0, original: 0 }
  const take = (side: Side, texts: string[]) => texts.map((text) => line(text, colors[side][at[side]++]))
  let index = 0
  return parts.map((part): Painted => {
    if (part.kind === 'gap') return { ...part, run: index }
    if (part.kind === 'context') {
      const lines = take('base', part.lines)
      at.task += part.lines.length
      at.original += part.lines.length
      return { kind: 'context', run: index, lines, base: part.base, task: part.task }
    }
    const original = part.original ? { label: part.original.label, numbers: part.original.numbers, lines: take('original', part.original.lines) } : null
    return { kind: 'conflict', index: index++, base: { numbers: part.base.numbers, lines: take('base', part.base.lines) }, task: { numbers: part.task.numbers, lines: take('task', part.task.lines) }, original }
  })
}

/** Which lines of a context run show around the conflicts next to it: the rest is one fold, or none when it is short. */
function contextSplit(index: number, total: number, length: number): { head: number; tail: number } {
  const head = index > 0 ? CONFLICT_CONTEXT : 0
  const tail = index < total - 1 ? CONFLICT_CONTEXT : 0
  return head + tail >= length ? { head: length, tail: 0 } : { head, tail }
}

function SideHeading({ side, name, colSpan, children }: { side: Side; name: string; colSpan: number; children?: ReactNode }) {
  return (
    <td colSpan={colSpan} className={cn('border-y px-2 py-0.5 font-sans', SIDE_NUMBER_BG[side], side !== 'base' && 'border-l')}>
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={cn('size-2 shrink-0 rounded-[2px]', SIDE_SWATCH[side])} aria-hidden="true" />
        <span className="min-w-0 truncate font-mono text-[11px] font-medium text-foreground" title={name}>
          {name}
        </span>
        {children}
      </div>
    </td>
  )
}

function SideCode({ side, entry, mode, colSpan }: { side: Side; entry: Line | null; mode: Mode; colSpan?: number }) {
  return (
    <td colSpan={colSpan} className={cn(codeCell[mode], SIDE_BG[side])}>
      <span className="select-none pr-1.5 text-muted-foreground">{SIDE_SIGN[side]}</span>
      {entry ? <Code line={entry} /> : <span className="font-sans text-muted-foreground italic">no lines on this side</span>}
    </td>
  )
}

function OriginalToggle({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={shown}
      onClick={onToggle}
      className="ml-auto flex shrink-0 items-center gap-1 rounded-sm px-1 text-[11px] text-muted-foreground hover:bg-background/60 hover:text-foreground"
    >
      {shown ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
      {shown ? 'Hide original' : 'Show original'}
    </button>
  )
}

/** An expander row: unchanged lines folded here, opened with a click (`busy` while the whole file loads). */
function FoldRow({ count, columns, busy, onOpen }: { count: number; columns: number; busy?: boolean; onOpen: () => void }) {
  return (
    <tr className="bg-status-progress/8">
      <td colSpan={columns} className="p-0">
        <button
          type="button"
          disabled={busy}
          onClick={onOpen}
          className="flex w-full items-center gap-2 px-2 py-0.5 text-left text-muted-foreground hover:bg-status-progress/15 hover:text-foreground disabled:opacity-60"
        >
          <UnfoldVertical className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="font-sans">{busy ? 'Loading…' : `${count} unchanged ${count === 1 ? 'line' : 'lines'}`}</span>
        </button>
      </td>
    </tr>
  )
}

/** Line number columns as wide as the file's largest number. */
function numberWidth(painted: Painted[]): { width: string } {
  const all = painted.flatMap((part) => (part.kind === 'context' ? [...part.base, ...part.task] : part.kind === 'conflict' ? [...part.base.numbers, ...part.task.numbers, ...(part.original?.numbers ?? [])] : []))
  const largest = all.reduce<number>((most, n) => Math.max(most, n ?? 0), 1)
  return { width: `calc(${Math.max(4, String(largest).length)}ch + 1rem)` }
}

/**
 * Split: one conflict as its own table across the view's columns, the base's side on the left and the task's on the
 * right, each headed with its branch name; with Show original, the original sits between them as a third column.
 */
function SplitConflict({ part, base, branch, number, shown, onToggle }: { part: PaintedConflict; base: string; branch: string; number: { width: string }; shown: boolean; onToggle: () => void }) {
  const sides: Array<{ side: Side; name: string; data: PaintedSide }> = [
    { side: 'base', name: base, data: part.base },
    ...(shown && part.original ? [{ side: 'original' as const, name: `Original${part.original.label ? ` (${part.original.label})` : ''}`, data: part.original }] : []),
    { side: 'task', name: branch, data: part.task }
  ]
  const rows = Math.max(1, ...sides.map(({ data }) => data.lines.length))
  return (
    <tr>
      <td colSpan={4} className="p-0">
        <table className="w-full table-fixed border-collapse">
          <colgroup>
            {sides.map(({ side }) => (
              <Fragment key={side}>
                <col style={number} />
                <col />
              </Fragment>
            ))}
          </colgroup>
          <tbody>
            <tr>
              {sides.map(({ side, name }) => (
                <SideHeading key={side} side={side} name={name} colSpan={2}>
                  {side === 'task' && part.original && <OriginalToggle shown={shown} onToggle={onToggle} />}
                </SideHeading>
              ))}
            </tr>
            {Array.from({ length: rows }, (_, row) => (
              <tr key={row}>
                {sides.map(({ side, data }) => {
                  const entry = data.lines[row] ?? null
                  // An empty side says so on its first row; a shorter side leaves the rest blank.
                  if (!entry && !(row === 0 && !data.lines.length)) return <td key={side} colSpan={2} className={cn('bg-muted/40', side !== 'base' && 'border-l')} />
                  return (
                    <Fragment key={side}>
                      <td className={cn(numberCell, SIDE_NUMBER_BG[side], side !== 'base' && 'border-l')}>{entry ? data.numbers[row] : ''}</td>
                      <SideCode side={side} entry={entry} mode="split" />
                    </Fragment>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </td>
    </tr>
  )
}

/**
 * One file's conflicts and the unchanged lines around them. A gap (lines the answer left out) opens its run and loads
 * the whole file; once whole, runs longer than CONFLICT_CONTEXT lines on each side of a conflict fold and open with a
 * click. Which runs are open and which originals show is the file row's, so it outlasts the whole file's arrival.
 */
function ConflictBody({
  file,
  mode,
  base,
  branch,
  loading,
  unfolded,
  originals,
  onUnfold,
  onToggleOriginal,
  onLoadWhole
}: {
  file: ConflictFile
  mode: Mode
  base: string
  branch: string
  loading: boolean
  unfolded: Set<number>
  originals: Set<number>
  onUnfold: (run: number) => void
  onToggleOriginal: (index: number) => void
  onLoadWhole: () => void
}) {
  const language = languageOf(file.path)
  const painted = useMemo(() => paint(file.parts, language), [file.parts, language])
  const columns = mode === 'split' ? 4 : 3
  const number = numberWidth(painted)

  function contextRows(part: PaintedContext, from: number, to: number): ReactNode[] {
    return part.lines.slice(from, to).map((entry, offset) => {
      const at = from + offset
      return mode === 'split' ? (
        <tr key={`c${at}`}>
          <td className={numberCell}>{part.base[at]}</td>
          <td className={codeCell.split}>
            <span className="select-none pr-1.5"> </span>
            <Code line={entry} />
          </td>
          <td className={cn(numberCell, 'border-l')}>{part.task[at]}</td>
          <td className={codeCell.split}>
            <span className="select-none pr-1.5"> </span>
            <Code line={entry} />
          </td>
        </tr>
      ) : (
        <tr key={`c${at}`}>
          <td className={numberCell}>{part.base[at]}</td>
          <td className={numberCell}>{part.task[at]}</td>
          <td className={codeCell.unified}>
            <span className="select-none pr-1.5"> </span>
            <Code line={entry} />
          </td>
        </tr>
      )
    })
  }

  function renderContext(part: PaintedContext, index: number): ReactNode {
    const { head, tail } = unfolded.has(part.run) ? { head: part.lines.length, tail: 0 } : contextSplit(index, painted.length, part.lines.length)
    const hidden = part.lines.length - head - tail
    return (
      <Fragment key={index}>
        {contextRows(part, 0, head)}
        {hidden > 0 && <FoldRow count={hidden} columns={columns} onOpen={() => onUnfold(part.run)} />}
        {tail > 0 && contextRows(part, part.lines.length - tail, part.lines.length)}
      </Fragment>
    )
  }

  function renderUnified(part: PaintedConflict, index: number): ReactNode {
    const shown = originals.has(part.index)
    const sideRows = (side: Side, data: PaintedSide) =>
      (data.lines.length ? data.lines : [null]).map((entry, offset) => (
        <tr key={`${side}${offset}`}>
          {side === 'original' ? (
            <td colSpan={2} className={cn(numberCell, SIDE_NUMBER_BG[side])}>
              {entry ? data.numbers[offset] : ''}
            </td>
          ) : (
            <>
              <td className={cn(numberCell, SIDE_NUMBER_BG[side])}>{entry && side === 'base' ? data.numbers[offset] : ''}</td>
              <td className={cn(numberCell, SIDE_NUMBER_BG[side])}>{entry && side === 'task' ? data.numbers[offset] : ''}</td>
            </>
          )}
          <SideCode side={side} entry={entry} mode={mode} />
        </tr>
      ))
    return (
      <Fragment key={index}>
        <tr>
          <SideHeading side="base" name={base} colSpan={3}>
            {part.original && <OriginalToggle shown={shown} onToggle={() => onToggleOriginal(part.index)} />}
          </SideHeading>
        </tr>
        {sideRows('base', part.base)}
        {shown && part.original && (
          <>
            <tr>
              <SideHeading side="original" name={`Original${part.original.label ? ` (${part.original.label})` : ''}`} colSpan={3} />
            </tr>
            {sideRows('original', part.original)}
          </>
        )}
        <tr>
          <SideHeading side="task" name={branch} colSpan={3} />
        </tr>
        {sideRows('task', part.task)}
      </Fragment>
    )
  }

  return (
    <div className="overflow-x-auto">
      <table className={cn('border-collapse font-mono text-xs leading-5', mode === 'split' ? 'w-full min-w-[640px] table-fixed' : 'min-w-full')}>
        {mode === 'split' ? (
          <colgroup>
            <col style={number} />
            <col />
            <col style={number} />
            <col />
          </colgroup>
        ) : (
          <colgroup>
            <col style={number} />
            <col style={number} />
            <col />
          </colgroup>
        )}
        <tbody>
          {painted.map((part, index) => {
            if (part.kind === 'gap') {
              return (
                <FoldRow
                  key={index}
                  count={part.count}
                  columns={columns}
                  busy={loading}
                  onOpen={() => {
                    onUnfold(part.run)
                    onLoadWhole()
                  }}
                />
              )
            }
            if (part.kind === 'context') return renderContext(part, index)
            if (mode === 'unified') return renderUnified(part, index)
            return <SplitConflict key={index} part={part} base={base} branch={branch} number={number} shown={originals.has(part.index)} onToggle={() => onToggleOriginal(part.index)} />
          })}
        </tbody>
      </table>
    </div>
  )
}

function Messages({ messages }: { messages: string[] }) {
  return (
    <ul className="space-y-0.5">
      {messages.map((message, index) => (
        <li key={index} className="font-mono text-[11px] [overflow-wrap:anywhere]">
          {message}
        </li>
      ))}
    </ul>
  )
}

function ConflictBlock({ card, file, open, mode, base, branch, onToggle, onLoaded }: { card: BoardItem; file: ConflictFile; open: boolean; mode: Mode; base: string; branch: string; onToggle: () => void; onLoaded: (file: ConflictFile) => void }) {
  const [loading, setLoading] = useState(false)
  /** The runs of unchanged lines opened (by `run`), and the conflicts showing their original (by index). */
  const [unfolded, setUnfolded] = useState<Set<number>>(new Set())
  const [originals, setOriginals] = useState<Set<number>>(new Set())

  const toggleOriginal = (index: number) =>
    setOriginals((current) => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })

  /** The whole file alone: for a folded file (Load conflicts) and for a gap's unchanged lines. */
  async function load() {
    setLoading(true)
    try {
      const { conflicts } = await request('task.conflicts', { key: card.key, path: file.path })
      if (conflicts.state === 'conflicts' && conflicts.files[0]) onLoaded(conflicts.files[0])
      else toast.error(conflicts.state === 'failed' ? conflicts.message : `${branch} merges cleanly with ${base} now.`)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setLoading(false)
    }
  }

  let body: ReactNode
  if (file.binary) {
    body = (
      <Note>
        <div className="space-y-1">
          <p>Binary file: git cannot merge its two versions, so no lines are shown.</p>
          <Messages messages={file.messages} />
        </div>
      </Note>
    )
  } else if (file.folded) {
    body = (
      <Note>
        <span>{file.lines ? `These conflicts (${file.lines} lines) are too large to show with the others, so they are folded.` : 'This file is too large to show with the others, so it is folded.'}</span>
        <Button variant="outline" size="xs" disabled={loading} onClick={() => void load()}>
          {loading ? 'Loading…' : 'Load conflicts'}
        </Button>
      </Note>
    )
  } else if (!file.parts.length) {
    body = <Note>{file.messages.length ? <Messages messages={file.messages} /> : <span>git reports a conflict here with no lines to show.</span>}</Note>
  } else {
    body = (
      <ConflictBody
        file={file}
        mode={mode}
        base={base}
        branch={branch}
        loading={loading}
        unfolded={unfolded}
        originals={originals}
        onUnfold={(run) => setUnfolded((current) => new Set(current).add(run))}
        onToggleOriginal={toggleOriginal}
        onLoadWhole={() => void load()}
      />
    )
  }

  const summary = file.conflicts ? `${file.conflicts} ${file.conflicts === 1 ? 'conflict' : 'conflicts'}` : file.binary ? 'binary' : 'no lines'
  return (
    <FileShell
      path={file.path}
      open={open}
      onToggle={onToggle}
      badge={
        <span className="w-3 font-mono text-xs font-semibold text-destructive" title="Conflict">
          C
        </span>
      }
      end={<span className="shrink-0 text-xs text-muted-foreground">{summary}</span>}
    >
      {body}
    </FileShell>
  )
}

/** The footer: an optional note for the resolver and Resolve conflicts, or what the resolver is doing. */
function ResolveFooter({ card, phase, resolverName, onResolving }: { card: BoardItem; phase: MergePhase; resolverName: string; onResolving: (view: MergeView) => void }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (phase === 'resolving') {
    return (
      <footer className="flex items-center gap-1.5 border-t px-3 py-3 text-xs text-muted-foreground sm:px-4">
        <Loader2 className="size-3.5 animate-spin" /> {resolverName} is resolving the conflicts…
      </footer>
    )
  }
  if (phase !== 'conflict') return null
  const length = note.trim().length
  const tooLong = length > RESOLVE_NOTE_LIMIT

  async function resolve() {
    setBusy(true)
    setError(null)
    try {
      const answer = await request('task.resolve', { key: card.key, note })
      toast.success(answer.message)
      onResolving(answer.view)
    } catch (failure) {
      setError(messageOf(failure))
      setBusy(false)
    }
  }

  return (
    <footer className="space-y-2 border-t px-3 py-3 sm:px-4">
      <label className="block space-y-1">
        <span className="flex items-baseline gap-2 text-xs font-medium">
          Note for {resolverName} <span className="font-normal text-muted-foreground">optional</span>
          {length > RESOLVE_NOTE_LIMIT - 500 && (
            <span className={cn('ml-auto font-normal tabular-nums', tooLong ? 'text-destructive' : 'text-muted-foreground')}>
              {length.toLocaleString('en-US')} / {RESOLVE_NOTE_LIMIT.toLocaleString('en-US')}
            </span>
          )}
        </span>
        <Textarea
          value={note}
          onChange={(event) => setNote(event.target.value)}
          rows={3}
          aria-invalid={tooLong || undefined}
          placeholder="How to resolve a file, if you know: keep both sides in one file, take the base's version of another…"
          className="max-h-40 min-h-16 text-xs md:text-xs"
        />
      </label>
      {error && (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button size="xs" disabled={busy || tooLong} title={tooLong ? `Keep the note to ${RESOLVE_NOTE_LIMIT.toLocaleString('en-US')} characters or fewer` : undefined} onClick={() => void resolve()}>
          {busy ? <Loader2 className="animate-spin" /> : <Wand2 />} Resolve conflicts with {resolverName}
        </Button>
      </div>
    </footer>
  )
}

type Loaded = { conflicts: TaskConflicts } | { error: string }

/**
 * The dialog, opened from the Merge section's View conflicts or a conflicting path there (`initialPath`: that file
 * opens and scrolls into view). `phase` is the section's, live: the footer follows a resolver that starts or stops.
 */
export function ConflictDialog({
  card,
  base,
  branch,
  phase,
  resolverName,
  initialPath,
  onResolving,
  onClose
}: {
  card: BoardItem
  base: string
  branch: string
  phase: MergePhase
  resolverName: string
  initialPath: string | null
  onResolving: (view: MergeView) => void
  onClose: () => void
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [files, setFiles] = useState<ConflictFile[]>([])
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [mode, setModeState] = useState<Mode>(readMode)
  const filterInput = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let live = true
    request('task.conflicts', { key: card.key })
      .then(({ conflicts }) => {
        if (!live) return
        setLoaded({ conflicts })
        const all = conflicts.state === 'conflicts' ? conflicts.files : []
        setFiles(all)
        setOpen(new Set(all.length <= OPEN_UP_TO ? all.map((file) => file.path) : initialPath ? [initialPath] : []))
      })
      .catch((error) => live && setLoaded({ error: messageOf(error) }))
    return () => {
      live = false
    }
  }, [card.key, initialPath])

  // Opened at a file: scroll to it once the files are drawn.
  useEffect(() => {
    if (!initialPath || !files.length) return
    const row = Array.from(list.current?.querySelectorAll<HTMLElement>('section[data-path]') ?? []).find((element) => element.dataset.path === initialPath)
    row?.scrollIntoView({ block: 'start' })
  }, [files.length, initialPath])

  const setMode = (next: Mode) => {
    setModeState(next)
    saveMode(next)
  }

  const answer = loaded && 'conflicts' in loaded ? loaded.conflicts : null
  const shown = filterDiffFiles(
    files.map((file) => ({ ...file, oldPath: null })),
    filter
  )
  const allOpen = shown.length > 0 && shown.every((file) => open.has(file.path))
  const total = files.reduce((sum, file) => sum + file.conflicts, 0)
  const branchName = answer?.branch ?? branch
  const baseName = answer?.base ?? base

  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const setAll = (value: boolean) =>
    setOpen((current) => {
      const next = new Set(current)
      for (const file of shown) {
        if (value) next.add(file.path)
        else next.delete(file.path)
      }
      return next
    })

  let content: ReactNode
  if (!loaded) content = <p className="min-h-0 flex-1 px-4 py-6 text-sm text-muted-foreground">Reading the conflict…</p>
  else if ('error' in loaded) content = <p role="alert" className="min-h-0 flex-1 px-4 py-6 text-sm text-destructive [overflow-wrap:anywhere]">{loaded.error}</p>
  else if (loaded.conflicts.state === 'failed') content = <p role="alert" className="min-h-0 flex-1 px-4 py-6 text-sm text-destructive [overflow-wrap:anywhere]">{loaded.conflicts.message}</p>
  else if (loaded.conflicts.state === 'clean') {
    content = (
      <p className="min-h-0 flex-1 px-4 py-6 text-sm text-muted-foreground">
        <span className="font-mono text-foreground">{branchName}</span> merges cleanly with <span className="font-mono text-foreground">{baseName}</span> now. Approve & merge checks it again.
      </p>
    )
  } else {
    const notes = loaded.conflicts.notes
    content = (
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
        {notes.length > 0 && (
          <div className="mb-3 rounded-md border px-3 py-2 text-xs text-muted-foreground">
            <Messages messages={notes} />
          </div>
        )}
        {shown.length ? (
          <div className="space-y-3">
            {shown.map((file) => (
              <ConflictBlock
                key={file.path}
                card={card}
                file={file}
                open={open.has(file.path)}
                mode={mode}
                base={baseName}
                branch={branchName}
                onToggle={() => toggle(file.path)}
                onLoaded={(next) => setFiles((current) => current.map((entry) => (entry.path === file.path ? next : entry)))}
              />
            ))}
          </div>
        ) : (
          <p className="py-4 text-sm text-muted-foreground">No file path matches “{filter.trim()}”.</p>
        )}
      </div>
    )
  }

  return (
    <Dialog open onOpenChange={(value) => !value && onClose()}>
      <DialogContent
        showCloseButton={false}
        // Escape in the filter clears it (its own keydown); only an empty filter lets Escape close the view.
        onEscapeKeyDown={(event) => event.target === filterInput.current && filter && event.preventDefault()}
        className="flex h-[96vh] w-[min(1400px,98vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <header className="flex flex-col gap-2 border-b px-3 py-3 sm:px-4">
          <div className="flex min-w-0 items-start gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-[15px] leading-snug" title={`Conflicts with ${baseName}`}>
                Conflicts with {baseName}
              </DialogTitle>
              <DialogDescription asChild>
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                  <span>
                    <span className="font-mono">{branchName}</span> merged into <span className="font-mono">{baseName}</span>, as the two branches are now
                  </span>
                  {answer?.state === 'conflicts' && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        {files.length} {files.length === 1 ? 'file' : 'files'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {total} {total === 1 ? 'conflict' : 'conflicts'}
                      </span>
                    </>
                  )}
                </div>
              </DialogDescription>
            </div>
            <DialogClose asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Close">
                <X />
              </Button>
            </DialogClose>
          </div>
          {answer?.state === 'conflicts' && files.length > 0 && (
            <FilesToolbar filterInput={filterInput} filter={filter} onFilter={setFilter} total={files.length} shown={shown.length} allOpen={allOpen} onSetAll={setAll} mode={mode} onMode={setMode} />
          )}
        </header>
        {content}
        {(answer?.state !== 'clean' || phase === 'resolving') && (
          <ResolveFooter
            card={card}
            phase={phase}
            resolverName={resolverName}
            onResolving={(view) => {
              onResolving(view)
              onClose()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
