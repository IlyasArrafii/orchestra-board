import { useEffect, useState, type ReactNode } from 'react'
import { Loader2, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, RemovalPlan, ReplacementPlan } from '@protocol'
import { isTaskCard, offersNotNeeded, REMOVAL_WORK_LABEL } from '@shared/model'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { messageOf, request } from '@/lib/orca'
import { Combobox } from './combobox'

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="text-[13px] leading-snug [overflow-wrap:anywhere]">{children}</div>
    </section>
  )
}

/** What the removal loses on the worktree and branch: the commits not in its base and the uncommitted files. */
function WorktreeLoss({ worktree }: { worktree: NonNullable<RemovalPlan['worktree']> }) {
  const commits = worktree.commits === null ? 'commits git could not count' : count(worktree.commits, 'commit', 'commits')
  const base = worktree.base ?? 'the branch it was made from'
  const files = worktree.uncommitted
  return (
    <ul className="list-disc space-y-0.5 pl-4">
      {worktree.path && (
        <li>
          the worktree <code className="font-mono text-[12px]">{worktree.path}</code>
        </li>
      )}
      <li>
        the branch <code className="font-mono text-[12px]">{worktree.branch}</code>, with {commits} not in {base}
      </li>
      {worktree.path && (
        <li>
          {files === null ? 'uncommitted files git could not list' : files.length ? `${count(files.length, 'uncommitted file', 'uncommitted files')}: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}` : 'no uncommitted file'}
        </li>
      )}
      {worktree.activeShells.length > 0 && (
        <li>
          {count(worktree.activeShells.length, 'terminal', 'terminals')} there printed output in the last 10 minutes ({worktree.activeShells.join(', ')}): a command may be running, and it stops with the worktree
        </li>
      )}
    </ul>
  )
}

const NO_REPLACEMENT = ''

/** A list of titles, or a muted line when there is none. */
function Titles({ titles, none }: { titles: string[]; none: string }) {
  return titles.length ? (
    <ul className="list-disc space-y-0.5 pl-4">
      {titles.map((title) => (
        <li key={title}>{title}</li>
      ))}
    </ul>
  ) : (
    <span className="text-muted-foreground">{none}</span>
  )
}

/** How the links follow the replacement: the dependents that move and those that stay, and the waits it gains or cannot keep. */
function ReplacementMoves({ replacement, removed }: { replacement: ReplacementPlan; removed: string }) {
  return (
    <div className="space-y-2">
      <div>
        <p className="text-xs text-muted-foreground">Cards that will wait for "{replacement.title}" instead</p>
        <Titles titles={replacement.moved} none="None: no card that has not started waits for it." />
      </div>
      {replacement.kept.length > 0 && (
        <div>
          <p className="text-xs text-muted-foreground">Started or Done, so their Depends on line stays</p>
          <Titles titles={replacement.kept} none="" />
        </div>
      )}
      {replacement.started ? (
        <div>
          <p className="text-xs text-muted-foreground">"{replacement.title}" has started, so it does not keep these waits of "{removed}"</p>
          <Titles titles={replacement.lost} none="None: it lists every task the removed card waited for." />
        </div>
      ) : (
        <div>
          <p className="text-xs text-muted-foreground">Waits "{replacement.title}" gains</p>
          <Titles titles={replacement.gains} none="None: it lists every task the removed card waited for." />
        </div>
      )}
    </div>
  )
}

/**
 * Remove card's confirmation: what the removal stops, closes and deletes, read from the board, Orca and git when it
 * opens. The removal cannot be undone, so Remove stays off until that list is read, and while the board refuses.
 * Replaced by names the card that takes its place: the list is read again with how the links follow it. A follow-up
 * removed with no replacement can be recorded as not needed in out-of-scope/ (unticked by default).
 */
export function RemoveDialog({ item, items, open, onOpenChange, onRemoved }: { item: BoardItem; items: BoardItem[]; open: boolean; onOpenChange: (open: boolean) => void; onRemoved: () => void }) {
  const [plan, setPlan] = useState<RemovalPlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [replacedBy, setReplacedBy] = useState(NO_REPLACEMENT)
  const [notNeeded, setNotNeeded] = useState(false)
  const offersBox = offersNotNeeded(item, replacedBy)
  const replacements = items.filter((other) => other.key !== item.key && other.column !== 'Done' && isTaskCard(other))
  const options = [{ value: NO_REPLACEMENT, label: 'No replacement' }, ...replacements.map((other) => ({ value: other.key, label: other.title, hint: other.column }))]

  useEffect(() => {
    if (open) return
    setReplacedBy(NO_REPLACEMENT)
    setNotNeeded(false)
  }, [open])

  useEffect(() => {
    if (!open) return
    let live = true
    setPlan(null)
    setError(null)
    request('task.removePlan', { key: item.key, replacedBy: replacedBy || null }).then(
      (result) => live && setPlan(result.plan),
      (failure) => live && setError(messageOf(failure))
    )
    return () => {
      live = false
    }
  }, [open, item.key, replacedBy])

  const remove = async () => {
    setBusy(true)
    try {
      const result = await request('task.remove', { key: item.key, replacedBy: replacedBy || null, ...(offersBox && notNeeded ? { outOfScope: true } : {}) })
      toast.success(result.message)
      onRemoved()
    } catch (failure) {
      // A step that failed says what was done: the card stays, and the list is read again.
      toast.error(messageOf(failure), { duration: 20_000 })
      request('task.removePlan', { key: item.key, replacedBy: replacedBy || null }).then(
        (result) => setPlan(result.plan),
        (again) => setError(messageOf(again))
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialogContent className="max-h-[85vh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">Remove "{item.title}"?</AlertDialogTitle>
          <AlertDialogDescription>The card leaves the board for good, in every column. This cannot be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        <Section title="Replaced by (optional)">
          <Combobox value={replacedBy} options={options} onChange={setReplacedBy} placeholder="No replacement" searchPlaceholder="Type a card's title…" emptyText="No card that is not Done." disabled={busy} />
        </Section>
        {offersBox && (
          <label className="flex items-start gap-2 text-[13px] leading-snug [overflow-wrap:anywhere]">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={notNeeded} disabled={busy} onChange={(event) => setNotNeeded(event.target.checked)} />
            <span>Not needed: record it in out-of-scope/, so a later triage reports it as rejected before</span>
          </label>
        )}
        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : !plan ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Reading what it would remove…
          </p>
        ) : (
          <div className="space-y-3">
            {plan.refused && <p className="text-sm text-destructive">{plan.refused}</p>}
            <Section title="Running work it stops">
              {plan.running.length ? (
                <ul className="list-disc space-y-0.5 pl-4">
                  {plan.running.map((work) => (
                    <li key={work.taskId}>
                      {work.agent}'s {REMOVAL_WORK_LABEL[work.kind]} <span className="font-mono text-[11px] text-muted-foreground">{work.taskId}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">Nothing runs.</span>
              )}
            </Section>
            <Section title="Sessions it closes">{plan.sessions ? count(plan.sessions, 'open session', 'open sessions') : <span className="text-muted-foreground">No session is open.</span>}</Section>
            <Section title="Worktree and branch it deletes">
              {plan.worktree ? (
                <WorktreeLoss worktree={plan.worktree} />
              ) : (
                <span className="text-muted-foreground">
                  {item.specFile ? 'It has no worktree or branch of its own left.' : 'None: a task with no spec file names no branch the board made for it, so any worktree it ran in stays.'}
                </span>
              )}
            </Section>
            <Section title="Files it deletes">
              {plan.files.length ? (
                <ul className="list-disc space-y-0.5 pl-4 font-mono text-[12px]">
                  {plan.files.map((file) => (
                    <li key={file}>{file}</li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">No file: an Orca task with no spec file.</span>
              )}
            </Section>
            {plan.replacement ? (
              <Section title={`Links that move to "${plan.replacement.title}"`}>
                <ReplacementMoves replacement={plan.replacement} removed={plan.title} />
              </Section>
            ) : (
              <Section title="Cards that depend on it">
                {plan.dependents.length ? (
                  <>
                    <ul className="list-disc space-y-0.5 pl-4">
                      {plan.dependents.map((title) => (
                        <li key={title}>{title}</li>
                      ))}
                    </ul>
                    <p className="mt-1 text-xs text-muted-foreground">They wait for a removed task until you start them or edit their Depends on line.</p>
                  </>
                ) : (
                  <span className="text-muted-foreground">None.</span>
                )}
              </Section>
            )}
            {plan.unread.length > 0 && <p className="text-xs text-muted-foreground">Not read, so the list may miss something: {plan.unread.join('; ')}.</p>}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={busy || !plan || Boolean(plan.refused)} onClick={remove}>
            {busy ? <Loader2 className="animate-spin" /> : <Trash2 />} Remove
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
