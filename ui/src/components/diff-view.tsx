// View changes: a task's whole change against its base, as a pull request shows its files changed. The header
// has the totals and the controls; each file opens to its diff, split or unified, with folded unchanged lines.
import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Columns2, File, FileBraces, FileCode, FileImage, FileText, Rows2, Search, UnfoldVertical, X } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, DiffFile, TaskDiff } from '@protocol'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { fileParts, gapLines, markedPieces, splitRows, type Gap, type Line } from '@/lib/diff-rows'
import { messageOf, request } from '@/lib/orca'
import { languageOf } from '@/lib/syntax'
import { cn } from '@/lib/utils'
import { filterDiffFiles, relativeTime } from '@shared/model'

export type Mode = 'split' | 'unified'

/** Files open on first view up to this many; a larger change opens with every file collapsed. */
const OPEN_UP_TO = 10
const MODE_KEY = 'orchestra-board.diff-mode'
/** Browser storage can be missing or refuse (a private window, blocked site data): the choice then lasts this session. */
let sessionMode: Mode = 'split'

/** The layout the person picked last (Split or Unified), shared by View changes and View conflicts. */
export function readMode(): Mode {
  try {
    const saved = window.localStorage.getItem(MODE_KEY)
    if (saved === 'split' || saved === 'unified') return saved
  } catch {
    // Falls back to this session's choice.
  }
  return sessionMode
}

export function saveMode(mode: Mode): void {
  sessionMode = mode
  try {
    window.localStorage.setItem(MODE_KEY, mode)
  } catch {
    // Kept for this session only.
  }
}

const STATUS: Record<DiffFile['status'], { label: string; className: string }> = {
  M: { label: 'Modified', className: 'text-status-review' },
  A: { label: 'Added', className: 'text-status-done' },
  D: { label: 'Deleted', className: 'text-destructive' },
  R: { label: 'Renamed', className: 'text-status-progress' }
}

const fileKey = (file: DiffFile) => `${file.oldPath ?? ''}\u0000${file.path}`

export function FileIcon({ path }: { path: string }) {
  const extension = path.split('.').pop()?.toLowerCase() ?? ''
  const Icon = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'avif'].includes(extension)
    ? FileImage
    : ['json', 'jsonc', 'yml', 'yaml', 'toml'].includes(extension)
      ? FileBraces
      : ['md', 'markdown', 'txt', 'rst'].includes(extension)
        ? FileText
        : languageOf(path) || extension === 'svg'
          ? FileCode
          : File
  return <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
}

function Counts({ added, removed, className }: { added: number | null; removed: number | null; className?: string }) {
  if (added === null || removed === null) return <span className={cn('shrink-0 text-xs text-muted-foreground', className)}>binary</span>
  return (
    <span className={cn('shrink-0 font-mono text-xs tabular-nums', className)}>
      <span className="text-status-done">+{added}</span> <span className="text-destructive">−{removed}</span>
    </span>
  )
}

/** Five blocks, green and red in the share of added and removed lines. */
function Blocks({ added, removed }: { added: number; removed: number }) {
  const total = added + removed
  const green = total ? Math.round((added / total) * 5) : 0
  const red = total ? 5 - green : 0
  return (
    <span className="flex gap-px" aria-hidden="true">
      {Array.from({ length: 5 }, (_, n) => (
        <span key={n} className={cn('size-2 rounded-[1px]', n < green ? 'bg-status-done' : n < green + red ? 'bg-destructive' : 'bg-muted-foreground/30')} />
      ))}
    </span>
  )
}

/** A line's text: syntax colors, and the changed words in a stronger shade. */
export const Code = memo(function Code({ line }: { line: Line }) {
  const pieces = markedPieces(line)
  const word = line.kind === 'add' ? 'bg-status-done/35' : 'bg-destructive/35'
  return (
    <>
      {pieces.map((piece, index) => (
        <span key={index} className={cn(piece.type && piece.type.split(' ').map((type) => `tk-${type}`).join(' '), piece.marked && `${word} rounded-[2px]`)}>
          {piece.text}
        </span>
      ))}
    </>
  )
})

const LINE_BG: Record<Line['kind'], string> = { ctx: '', add: 'bg-status-done/12', del: 'bg-destructive/12' }
const NUMBER_BG: Record<Line['kind'], string> = { ctx: '', add: 'bg-status-done/20', del: 'bg-destructive/20' }
const SIGN: Record<Line['kind'], string> = { ctx: ' ', add: '+', del: '−' }

export const numberCell = 'select-none px-2 text-right align-top text-muted-foreground tabular-nums'
/** Unified lines keep their length and scroll sideways; split halves wrap, so both sides stay in view. */
export const codeCell = { unified: 'whitespace-pre pr-4 align-top', split: 'whitespace-pre-wrap pr-2 align-top [overflow-wrap:anywhere]' }

function SplitSide({ line, side }: { line: Line | null; side: 'old' | 'new' }) {
  if (!line) return <td colSpan={2} className="bg-muted/40" />
  const kind = line.kind
  return (
    <>
      <td className={cn(numberCell, NUMBER_BG[kind], side === 'new' && 'border-l')}>{side === 'old' ? line.old : line.new}</td>
      <td className={cn(codeCell.split, LINE_BG[kind])}>
        <span className="select-none pr-1.5 text-muted-foreground">{SIGN[kind]}</span>
        <Code line={line} />
      </td>
    </>
  )
}

function UnifiedRow({ line }: { line: Line }) {
  return (
    <tr>
      <td className={cn(numberCell, NUMBER_BG[line.kind])}>{line.old}</td>
      <td className={cn(numberCell, NUMBER_BG[line.kind])}>{line.new}</td>
      <td className={cn(codeCell.unified, LINE_BG[line.kind])}>
        <span className="select-none pr-1.5 text-muted-foreground">{SIGN[line.kind]}</span>
        <Code line={line} />
      </td>
    </tr>
  )
}

function LineRows({ lines, mode }: { lines: Line[]; mode: Mode }) {
  if (mode === 'unified') return <>{lines.map((line, index) => <UnifiedRow key={index} line={line} />)}</>
  return (
    <>
      {splitRows(lines).map((row, index) => (
        <tr key={index}>
          <SplitSide line={row.left} side="old" />
          <SplitSide line={row.right} side="new" />
        </tr>
      ))}
    </>
  )
}

/** The open view's card and range: lines and Load diff read from that range, never from a branch that moved since. */
type Source = { key: string; base: string; head: string }

/** Loaded unchanged lines, and what is left of the gap when it held more than one request sends. */
type GapState = { lines: string[]; rest: Gap | null } | 'loading' | 'empty'

/** One request sends at most this many lines (the worker's MAX_LINES); a larger gap loads in steps. */
const LINES_AT_ONCE = 20_000

/** What remains of a gap after its first `loaded` lines, or null when they were all of it. */
function restOf(gap: Gap, loaded: number, total: number): Gap | null {
  const start = gap.start + loaded
  const last = gap.end ?? total
  return loaded && start <= last ? { ...gap, start, section: '' } : null
}

/** One file's diff: its hunks, and the unchanged lines between them, which load from the head commit when clicked. */
function FileBody({ source, file, mode }: { source: Source; file: DiffFile; mode: Mode }) {
  const language = languageOf(file.path)
  const parts = useMemo(() => fileParts(file, language), [file, language])
  const [gaps, setGaps] = useState<Record<number, GapState>>({})
  const columns = mode === 'split' ? 4 : 3

  async function expand(gap: Gap) {
    setGaps((current) => ({ ...current, [gap.start]: 'loading' }))
    try {
      const end = Math.min(gap.end ?? Number.MAX_SAFE_INTEGER, gap.start + LINES_AT_ONCE - 1)
      const { lines, total } = await request('task.diffLines', { ...source, path: file.path, start: gap.start, end })
      setGaps((current) => ({ ...current, [gap.start]: lines.length ? { lines, rest: restOf(gap, lines.length, total) } : 'empty' }))
    } catch (error) {
      setGaps((current) => {
        const next = { ...current }
        delete next[gap.start]
        return next
      })
      toast.error(messageOf(error))
    }
  }

  /** A gap: its expander, or the lines it loaded followed by what is left of it. */
  function renderGap(gap: Gap, key: number | string): ReactNode {
    const state = gaps[gap.start]
    if (state === 'empty') return null
    if (state && state !== 'loading') {
      return (
        <Fragment key={key}>
          <LineRows lines={gapLines(gap, state.lines, language)} mode={mode} />
          {state.rest && renderGap(state.rest, 'rest')}
        </Fragment>
      )
    }
    const count = gap.end === null ? null : gap.end - gap.start + 1
    return (
      <tr key={key} className="bg-status-progress/8">
        <td colSpan={columns} className="p-0">
          <button
            type="button"
            disabled={state === 'loading'}
            onClick={() => void expand(gap)}
            className="flex w-full items-center gap-2 px-2 py-0.5 text-left text-muted-foreground hover:bg-status-progress/15 hover:text-foreground disabled:opacity-60"
          >
            <UnfoldVertical className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-sans">
              {state === 'loading' ? 'Loading…' : count === null ? 'Show the rest of the file' : `${count} unchanged ${count === 1 ? 'line' : 'lines'}`}
            </span>
            {gap.section && <span className="truncate">{gap.section}</span>}
          </button>
        </td>
      </tr>
    )
  }

  // Line number columns as wide as the file's largest number.
  const last = file.hunks.at(-1)
  const digits = Math.max(4, String(Math.max(last ? last.oldStart + last.oldLines : 1, last ? last.newStart + last.newLines : 1)).length)
  const number = { width: `calc(${digits}ch + 1rem)` }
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
          {parts.map((part, index) => (part.kind === 'lines' ? <LineRows key={index} lines={part.lines} mode={mode} /> : renderGap(part.gap, index)))}
        </tbody>
      </table>
    </div>
  )
}

export function Note({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 px-3 py-3 text-xs text-muted-foreground">{children}</div>
}

function FileBlock({
  source,
  file,
  open,
  mode,
  canOpen,
  onToggle,
  onLoaded
}: {
  source: Source
  file: DiffFile
  open: boolean
  mode: Mode
  canOpen: boolean
  onToggle: () => void
  onLoaded: (file: DiffFile) => void
}) {
  const [loading, setLoading] = useState(false)
  const status = STATUS[file.status]
  const openable = canOpen && file.status !== 'D'

  async function load() {
    setLoading(true)
    try {
      onLoaded((await request('task.diffFile', { ...source, path: file.path, oldPath: file.oldPath })).file)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setLoading(false)
    }
  }

  function openFile() {
    request('task.openChanged', { key: source.key, path: file.path }).catch((error) => toast.error(messageOf(error)))
  }

  let body: ReactNode
  if (file.binary) body = <Note>Binary file, not shown.</Note>
  else if (file.folded) {
    body = (
      <Note>
        <span>This diff is large ({(file.added ?? 0) + (file.removed ?? 0)} changed lines), so it is folded.</span>
        <Button variant="outline" size="xs" disabled={loading} onClick={() => void load()}>
          {loading ? 'Loading…' : 'Load diff'}
        </Button>
      </Note>
    )
  } else if (!file.hunks.length) body = <Note>{file.status === 'R' ? 'Renamed, with no changes to its lines.' : 'No line changes (only the file mode changed, or the file is empty).'}</Note>
  else body = <FileBody source={source} file={file} mode={mode} />

  return (
    <FileShell
      path={file.path}
      oldPath={file.oldPath}
      open={open}
      onToggle={onToggle}
      badge={
        <span className={cn('w-3 font-mono text-xs font-semibold', status.className)} title={status.label}>
          {file.status}
        </span>
      }
      onOpen={openable ? openFile : undefined}
      end={<Counts added={file.added} removed={file.removed} />}
    >
      {body}
    </FileShell>
  )
}

/**
 * A file's row: its header (the fold toggle with `badge`, the file's icon, name and folder, `end` on the right), and
 * `children` under it while open. `onOpen` makes the name a button that opens the file in the editor.
 */
export function FileShell({
  path,
  oldPath = null,
  open,
  onToggle,
  badge,
  onOpen,
  end,
  children
}: {
  path: string
  oldPath?: string | null
  open: boolean
  onToggle: () => void
  badge: ReactNode
  onOpen?: () => void
  end: ReactNode
  children: ReactNode
}) {
  const slash = path.lastIndexOf('/')
  const name = path.slice(slash + 1)
  const folder = slash >= 0 ? path.slice(0, slash) : ''
  return (
    <section className="rounded-md border bg-card" data-path={path}>
      <header className={cn('sticky top-0 z-10 flex min-w-0 items-center gap-2 rounded-t-md bg-card px-2 py-1.5', open ? 'border-b' : 'rounded-b-md')}>
        <button type="button" aria-expanded={open} aria-label={open ? `Collapse ${path}` : `Expand ${path}`} onClick={onToggle} className="flex shrink-0 items-center gap-1.5 rounded-sm p-0.5 text-muted-foreground hover:text-foreground">
          <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
          {badge}
        </button>
        <FileIcon path={path} />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5 text-[13px]" title={oldPath ? `${oldPath} → ${path}` : path}>
          {oldPath && <span className="min-w-0 shrink truncate text-muted-foreground line-through decoration-muted-foreground/50">{oldPath}</span>}
          {oldPath && <span className="shrink-0 text-muted-foreground">→</span>}
          {onOpen ? (
            <button type="button" onClick={onOpen} title={`Open ${path} in the editor`} className="min-w-0 max-w-full shrink truncate font-medium hover:underline">
              {name}
            </button>
          ) : (
            <span className="min-w-0 max-w-full shrink truncate font-medium">{name}</span>
          )}
          {folder && <span className="min-w-0 shrink-[1000] truncate text-xs text-muted-foreground">{folder}</span>}
        </div>
        {end}
      </header>
      {open && children}
    </section>
  )
}

export function ViewToggle({ mode, onMode }: { mode: Mode; onMode: (mode: Mode) => void }) {
  const option = (value: Mode, label: string, icon: ReactNode) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === value}
      onClick={() => onMode(value)}
      className={cn('flex h-7 items-center gap-1 rounded-[5px] px-2 text-xs', mode === value ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}
    >
      {icon}
      {label}
    </button>
  )
  return (
    <div role="radiogroup" aria-label="Diff layout" className="flex shrink-0 rounded-md bg-muted p-0.5">
      {option('split', 'Split', <Columns2 className="size-3.5" />)}
      {option('unified', 'Unified', <Rows2 className="size-3.5" />)}
    </div>
  )
}

type Loaded = { diff: TaskDiff | null; reason: string | null } | { error: string }

/** The view itself, opened from the Report tab's View changes. */
export function DiffDialog({ card, now, onClose }: { card: BoardItem; now: number; onClose: () => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [files, setFiles] = useState<DiffFile[]>([])
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [mode, setModeState] = useState<Mode>(readMode)
  const filterInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let live = true
    request('task.diff', { key: card.key })
      .then((result) => {
        if (!live) return
        setLoaded(result)
        const all = result.diff?.files ?? []
        setFiles(all)
        setOpen(new Set(all.length <= OPEN_UP_TO ? all.map(fileKey) : []))
      })
      .catch((error) => live && setLoaded({ error: messageOf(error) }))
    return () => {
      live = false
    }
  }, [card.key])

  const setMode = (next: Mode) => {
    setModeState(next)
    saveMode(next)
  }

  const shown = filterDiffFiles(files, filter)
  const allOpen = shown.length > 0 && shown.every((file) => open.has(fileKey(file)))
  const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0)
  const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0)
  const diff = loaded && 'diff' in loaded ? loaded.diff : null
  const latest = diff?.commits[0]
  const title = latest?.subject || card.title

  const toggle = (file: DiffFile) =>
    setOpen((current) => {
      const next = new Set(current)
      const key = fileKey(file)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const setAll = (value: boolean) =>
    setOpen((current) => {
      const next = new Set(current)
      for (const file of shown) {
        if (value) next.add(fileKey(file))
        else next.delete(fileKey(file))
      }
      return next
    })

  let content: ReactNode
  if (!loaded) content = <p className="px-4 py-6 text-sm text-muted-foreground">Reading the change…</p>
  else if ('error' in loaded) content = <p role="alert" className="px-4 py-6 text-sm text-destructive [overflow-wrap:anywhere]">{loaded.error}</p>
  else if (!diff) content = <p className="px-4 py-6 text-sm text-muted-foreground">{loaded.reason}</p>
  else if (!files.length) content = <p className="px-4 py-6 text-sm text-muted-foreground">The commits change no files.</p>
  else {
    content = (
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
        {shown.length ? (
          <div className="space-y-3">
            {shown.map((file) => (
              <FileBlock
                key={fileKey(file)}
                source={{ key: card.key, base: diff.base, head: diff.head }}
                file={file}
                open={open.has(fileKey(file))}
                mode={mode}
                canOpen={diff.canOpen}
                onToggle={() => toggle(file)}
                onLoaded={(next) => setFiles((current) => current.map((entry) => (fileKey(entry) === fileKey(file) ? next : entry)))}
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
        className="flex h-[96vh] w-[min(1400px,98vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <header className="flex flex-col gap-2 border-b px-3 py-3 sm:px-4">
          <div className="flex min-w-0 items-start gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-[15px] leading-snug" title={title}>
                {title}
              </DialogTitle>
              <DialogDescription asChild>
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                  {latest ? (
                    <>
                      <code className="font-mono text-[11px]" title={latest.hash}>
                        {latest.hash.slice(0, 7)}
                      </code>
                      <span aria-hidden="true">·</span>
                      <span>{latest.author}</span>
                      <span aria-hidden="true">·</span>
                      <time dateTime={latest.committedAt} title={new Date(latest.committedAt).toLocaleString()}>
                        {relativeTime(Date.parse(latest.committedAt), now)}
                      </time>
                      {diff && diff.commits.length > 1 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{diff.commits.length} commits</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>
                        {files.length} {files.length === 1 ? 'file' : 'files'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <Counts added={added} removed={removed} />
                      <Blocks added={added} removed={removed} />
                      {diff?.source === 'merge' && <span>· from its merge commit (the branch is gone)</span>}
                    </>
                  ) : (
                    <span>The task's whole change against its base</span>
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
          {diff && files.length > 0 && (
            <FilesToolbar
              filterInput={filterInput}
              filter={filter}
              onFilter={setFilter}
              total={files.length}
              shown={shown.length}
              allOpen={allOpen}
              onSetAll={setAll}
              mode={mode}
              onMode={setMode}
            />
          )}
        </header>
        {content}
      </DialogContent>
    </Dialog>
  )
}

/** The row under a view's title: the file filter (its × or Escape clears it), the count, Expand all / Collapse all, and Split / Unified. */
export function FilesToolbar({
  filterInput,
  filter,
  onFilter,
  total,
  shown,
  allOpen,
  onSetAll,
  mode,
  onMode
}: {
  filterInput: RefObject<HTMLInputElement | null>
  filter: string
  onFilter: (filter: string) => void
  total: number
  shown: number
  allOpen: boolean
  onSetAll: (open: boolean) => void
  mode: Mode
  onMode: (mode: Mode) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative w-full sm:w-72">
        <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          ref={filterInput}
          value={filter}
          onChange={(event) => onFilter(event.target.value)}
          onKeyDown={(event) => event.key === 'Escape' && filter && onFilter('')}
          placeholder="Filter files…"
          aria-label="Filter files"
          className="h-8 pr-8 pl-7 text-xs md:text-xs"
        />
        {filter && (
          <button
            type="button"
            aria-label="Clear the filter"
            title="Clear the filter"
            onClick={() => {
              onFilter('')
              filterInput.current?.focus()
            }}
            className="absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
      <span className="text-xs whitespace-nowrap text-muted-foreground">
        {shown === total ? `${total} ${total === 1 ? 'file' : 'files'}` : `${shown} of ${total} files`}
      </span>
      {shown > 0 && (
        <Button variant="ghost" size="xs" onClick={() => onSetAll(!allOpen)}>
          {allOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
          {allOpen ? 'Collapse all' : `Expand all ${shown} ${shown === 1 ? 'file' : 'files'}`}
        </Button>
      )}
      <div className="ml-auto">
        <ViewToggle mode={mode} onMode={onMode} />
      </div>
    </div>
  )
}
