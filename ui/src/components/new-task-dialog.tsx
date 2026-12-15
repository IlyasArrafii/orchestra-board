import { useEffect, useState } from 'react'
import { CircleDashed, GitBranch, Loader2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import type { Agent, BoardItem, BoardPolicy, Bot } from '@protocol'
import { DEFAULT_BRIEF, templateBody } from '@shared/brief'
import { isTaskCard, slugify } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { messageOf, request } from '@/lib/orca'
import { AgentAvatar, PriorityIcon } from './icons'

type Priority = 'P1' | 'P2' | 'P3'

const DEFAULT_BRANCH = '__default'

/** A new spec in tasks/, which lands in Backlog. Jev can pick the agent now, or you pick when it starts. */
export function NewTaskDialog({
  open,
  agents,
  bots,
  items,
  board,
  jevReady,
  onClose,
  onCreated
}: {
  open: boolean
  agents: Agent[]
  bots: Bot[]
  items: BoardItem[]
  board: BoardPolicy | undefined
  jevReady: boolean
  onClose: () => void
  onCreated: (key: string) => void
}) {
  const [title, setTitle] = useState('')
  const [priority, setPriority] = useState<Priority>('P2')
  const [assignee, setAssignee] = useState('later')
  const [brief, setBrief] = useState('')
  const [branch, setBranch] = useState(DEFAULT_BRANCH)
  const [branches, setBranches] = useState<{ current: string | null; branches: string[] }>({ current: null, branches: [] })
  const [waitsFor, setWaitsFor] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const workers = agents.filter((agent) => agent.agent && agent.active)
  // Tasks it can wait for: cards with a spec that are not Done yet (review and consult cards excluded).
  const open_ = items.filter((item) => isTaskCard(item) && item.column !== 'Done')

  useEffect(() => {
    if (!open) return
    setTitle('')
    setPriority('P2')
    setAssignee(jevReady ? 'jev' : 'later')
    setBranch(DEFAULT_BRANCH)
    setWaitsFor([])
    setBusy(false)
    request('task.template')
      .then((result) => setBrief(result.brief))
      .catch(() => setBrief(templateBody(DEFAULT_BRIEF)))
    request('task.branches')
      .then(setBranches)
      .catch(() => setBranches({ current: null, branches: [] }))
  }, [open, jevReady])

  const slug = slugify(title)
  const prefix = assignee === 'jev' || assignee === 'later' ? 'unassigned' : assignee.startsWith('bot:') ? `bot-${slugify(assignee.slice(4))}` : assignee
  const defaultLabel = board?.branch === 'current' ? 'the current checkout' : 'a new branch'

  const create = async () => {
    setBusy(true)
    try {
      const result = await request('task.create', { title, priority, assignee, brief, branch: branch === DEFAULT_BRANCH ? undefined : branch, dependsOn: waitsFor })
      toast.success(result.message)
      onCreated(result.key)
    } catch (error) {
      toast.error(messageOf(error))
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>New task</DialogTitle>
          <DialogDescription>Writes a spec in tasks/. It waits in Backlog until you drag it to In Progress.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 overflow-y-auto pr-1">
          <div className="grid gap-1.5">
            <Label htmlFor="task-title">Title</Label>
            <Input id="task-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="e.g. Add the login endpoint" autoFocus />
            {slug && <p className="text-[11px] text-muted-foreground">File: tasks/{prefix}-{slug}.md</p>}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>Priority</Label>
              <Select value={priority} onValueChange={(value) => setPriority(value as Priority)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(['P1', 'P2', 'P3'] as const).map((value) => (
                    <SelectItem key={value} value={value}>
                      <PriorityIcon priority={value} /> {value} · {value === 'P1' ? 'Urgent' : value === 'P2' ? 'Normal' : 'Can wait'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>Assignee</Label>
              <Select value={assignee} onValueChange={setAssignee}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="jev" disabled={!jevReady}>
                    <Sparkles /> Jev picks now{!jevReady && ' (add a token in Settings)'}
                  </SelectItem>
                  <SelectItem value="later">
                    <CircleDashed /> Decide at start
                  </SelectItem>
                  <SelectSeparator />
                  {workers.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      <AgentAvatar persona={agent.id} agents={agents} className="size-4 text-[9px]" /> {agent.name}
                      <span className="text-muted-foreground">· {agent.role}</span>
                    </SelectItem>
                  ))}
                  {bots.length > 0 && <SelectSeparator />}
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={`bot:${bot.name}`}>
                      <AgentAvatar persona={`bot:${bot.name}`} agents={agents} className="size-4 text-[9px]" /> {bot.name}
                      <span className="text-muted-foreground">· bot</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="task-brief">Brief</Label>
            <Textarea id="task-brief" value={brief} onChange={(event) => setBrief(event.target.value)} className="min-h-[300px] font-mono text-xs leading-relaxed" spellCheck={false} />
            <p className="text-[11px] text-muted-foreground">The agent sees only this spec, so give it the context it needs. The agent's prompt is put above it.</p>
            {assignee === 'later' && <p className="text-[11px] text-muted-foreground">With no assignee, you pick one when you drag the card to In Progress, with a suggestion.</p>}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label id="task-branch-label">Branch</Label>
              <Select value={branch} onValueChange={setBranch}>
                <SelectTrigger className="w-full" aria-labelledby="task-branch-label">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_BRANCH}>Team default ({defaultLabel})</SelectItem>
                  <SelectItem value="new">A new branch for this task</SelectItem>
                  <SelectItem value="current">The current checkout{branches.current ? ` (${branches.current})` : ''}</SelectItem>
                  {branches.branches.filter((name) => name !== branches.current).length > 0 && <SelectSeparator />}
                  {branches.branches
                    .filter((name) => name !== branches.current)
                    .map((name) => (
                      <SelectItem key={name} value={name}>
                        <GitBranch aria-hidden="true" /> {name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">A new branch is made from {branches.current ?? 'the current branch'} when the task starts; review and rework run there too.</p>
            </div>
            <div className="grid gap-1.5">
              <Label id="task-waits-label">Waits for</Label>
              {open_.length ? (
                <div className="max-h-28 divide-y overflow-y-auto rounded-md border" role="group" aria-labelledby="task-waits-label">
                  {open_.map((item) => (
                    <label key={item.key} className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs hover:bg-accent/50">
                      <input
                        type="checkbox"
                        checked={waitsFor.includes(item.title)}
                        onChange={(event) => setWaitsFor((current) => (event.target.checked ? [...current, item.title] : current.filter((title) => title !== item.title)))}
                        className="accent-status-progress"
                      />
                      <span className="min-w-0 truncate">{item.title}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <p className="rounded-md border px-2.5 py-2 text-xs text-muted-foreground">No open tasks to wait for.</p>
              )}
              <p className="text-[11px] text-muted-foreground">Checked tasks must be Done first; then the board starts this one by itself.</p>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={create} disabled={busy || !slug}>
            {busy && <Loader2 className="animate-spin" />}
            Create task
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
