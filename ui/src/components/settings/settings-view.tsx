import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Bot, Gauge, Loader2, Minus, Plus, Sparkles, Users } from 'lucide-react'
import { toast } from 'sonner'
import { NOTIFY_SETTINGS, type Agent, type BoardPolicy, type DetectedAgent, type JevStatus, type MergeCheckConfig, type NotifyKind, type Team, type TeamState, type WatchStatus } from '@protocol'
import { detectChange, MAX_CHECK_MINUTES, MAX_MAX_WORKERS, MAX_REVIEW_ROUNDS, mergeCheckRowsAfterSave, MIN_CHECK_MINUTES, MIN_MAX_WORKERS, MIN_REVIEW_ROUNDS, nameFromId, relativeTime, renamedFrom, reviewRoundsFlow, sameMergeChecks, triageLeadProblem, watchStatusLine } from '@shared/model'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { messageOf, request } from '@/lib/orca'
import { cn } from '@/lib/utils'
import { AgentAvatar } from '../icons'
import { TeamFolderPicker } from '../team-folder-picker'
import { AgentDialog } from './agent-dialog'
import { TeamTransfer } from './team-transfer'

export type SettingsTab = 'agents' | 'teams' | 'jev' | 'board'

const TABS: Array<{ id: SettingsTab; label: string; icon: typeof Bot }> = [
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'teams', label: 'Teams', icon: Users },
  { id: 'jev', label: 'Decisions', icon: Sparkles },
  { id: 'board', label: 'Board', icon: Gauge }
]

function flagsOf(agent: Agent): string {
  if (!agent.agent) return 'Lead · not a worker'
  return [agent.agent, agent.model, agent.model && agent.effort ? agent.effort : null].filter(Boolean).join(' · ')
}

function PanelHeader({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p>
      </div>
      {action && <div className="flex flex-wrap gap-2">{action}</div>}
    </div>
  )
}

/** One choice of a radio group, as a bordered row; `children` holds extra controls shown under it. */
function Choice({ name, value, checked, onPick, title, detail, disabled, children }: { name: string; value: string; checked: boolean; onPick: () => void; title: string; detail: string; disabled?: boolean; children?: ReactNode }) {
  return (
    <div className={cn('px-4 py-3', checked && 'bg-accent/40')}>
      <label className="flex cursor-pointer items-start gap-3">
        <input type="radio" name={name} value={value} checked={checked} onChange={onPick} disabled={disabled} className="mt-1 accent-status-progress" />
        <span className="min-w-0">
          <span className="block text-[13px] font-medium">{title}</span>
          <span className="block text-xs text-muted-foreground">{detail}</span>
        </span>
      </label>
      {children && <div className="mt-2 pl-7">{children}</div>}
    </div>
  )
}

/** Saves the team.json `board` fields a setting changed; the ones the patch leaves out keep their saved values. */
function useBoardPolicy(state: TeamState | null, onState: (state: TeamState) => void) {
  const [busy, setBusy] = useState(false)
  const save = async (patch: Partial<BoardPolicy>) => {
    if (!state) return
    setBusy(true)
    try {
      const next = await request('team.saveBoard', { board: patch })
      onState(next)
      toast.success('Saved.')
      return next
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(false)
    }
  }
  return { busy, save }
}

const COMMANDS = [
  { line: 'orchestra-board setup', what: 'checks the setup and says what is left to do' },
  { line: 'orchestra-board agent agent-a plan billing', what: 'this session becomes that agent' },
  { line: 'orchestra-board agent agent-a plan billing --new', what: 'the agent starts in a new Orca tab' },
  { line: 'orchestra-board help', what: 'every command: agents, board, task, …' }
]

/**
 * The orchestra-board command: typed into a CLI agent, which does it as ORCHESTRA.md says. Nothing is installed
 * on the machine; the board keeps a Claude Code skill and ORCHESTRA.md in the repository while this is on.
 */
function CommandsSection({ state, folder, policy }: { state: TeamState; folder: string | null; policy: ReturnType<typeof useBoardPolicy> }) {
  const team = folder?.split(/[\\/]/).filter(Boolean).pop() ?? '.orca-team'
  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-4 rounded-md border px-3 py-2.5">
        <div>
          <Label htmlFor="commands-on">The orchestra-board command</Label>
          <p className="text-[11px] text-muted-foreground">Keeps .claude/skills/orchestra-board and {team}/ORCHESTRA.md in this repository. Nothing is installed on the machine.</p>
        </div>
        <Switch id="commands-on" checked={state.config.board.commands} disabled={policy.busy} onCheckedChange={(commands) => void policy.save({ commands })} />
      </div>
      <ul className="grid gap-1 text-xs">
        {COMMANDS.map((command) => (
          <li key={command.line} className="grid gap-x-3 sm:grid-cols-[minmax(0,270px)_minmax(0,1fr)]">
            <code className="truncate font-mono text-[11px]" title={command.line}>
              {command.line}
            </code>
            <span className="text-muted-foreground">{command.what}</span>
          </li>
        ))}
      </ul>
      <p className="text-[11px] text-muted-foreground">
        Type these in Claude Code started in this repository. In another CLI, start with @{team}/ORCHESTRA.md (or ask it to read that file), then the command. Agents are found by name or ID.
      </p>
    </div>
  )
}

const WORKER = '__worker'

/**
 * Approve & merge: the checks a team adds to the ones the board finds (board.checks, run from the repository root in
 * order), the time limit for each check, and who resolves a conflict.
 */
function MergeSettings({ state, policy }: { state: TeamState; policy: ReturnType<typeof useBoardPolicy> }) {
  const savedMinutes = state.config.board.checkMinutes
  const [minutesDraft, setMinutesDraft] = useState<string | null>(null)
  const minutes = minutesDraft ?? String(savedMinutes)
  const checkMinutes = Number(minutes)
  const canSaveMinutes = Number.isInteger(checkMinutes) && checkMinutes >= MIN_CHECK_MINUTES && checkMinutes <= MAX_CHECK_MINUTES && checkMinutes !== savedMinutes
  useEffect(() => {
    setMinutesDraft((draft) => Number(draft) === savedMinutes ? null : draft)
  }, [savedMinutes])
  const saveMinutes = async () => {
    if (canSaveMinutes && await policy.save({ checkMinutes })) setMinutesDraft(null)
  }
  const saved = state.config.board.checks
  const [rows, setRows] = useState<MergeCheckConfig[]>(saved)
  const previousSaved = useRef(saved)
  useEffect(() => {
    const previous = previousSaved.current
    previousSaved.current = saved
    if (!sameMergeChecks(previous, saved)) {
      setRows((current) => mergeCheckRowsAfterSave(current, previous, saved))
    }
  }, [saved])
  const changed = !sameMergeChecks(rows, saved)
  const saveChecks = async () => {
    const next = await policy.save({ checks: rows.filter((row) => row.command.trim()) })
    if (next) setRows(next.config.board.checks)
  }
  const set = (index: number, patch: Partial<MergeCheckConfig>) => setRows(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)))
  const resolvers = state.config.agents.filter((agent) => agent.agent && (agent.active || agent.id === state.config.board.resolver))
  return (
    <div className="grid gap-5">
      <div className="grid gap-2">
        <Label id="checks-label">Merge checks</Label>
        <p className="text-[11px] text-muted-foreground">
          Approve & merge always runs the typecheck, lint, build and test scripts of each package.json (with the package manager its lockfile names) and orca plugin test for a plugin, on the
          merge with the base in a temporary worktree. Add the checks this repository needs as well: each runs from the repository root, in this order, after those. ORCHESTRA_CHECKOUT names
          the team's checkout, for files git does not track.
        </p>
        <ul className="grid gap-2" aria-labelledby="checks-label">
          {rows.map((row, index) => (
            <li key={index} className="grid gap-2 sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)_auto]">
              <Input aria-label="Check name" placeholder="Name" value={row.name} disabled={policy.busy} onChange={(event) => set(index, { name: event.target.value })} />
              <Input
                aria-label="Command"
                placeholder="Command, run from the repository root"
                className="font-mono text-xs"
                value={row.command}
                disabled={policy.busy}
                onChange={(event) => set(index, { command: event.target.value })}
              />
              <Button variant="ghost" size="sm" disabled={policy.busy} onClick={() => setRows(rows.filter((_, at) => at !== index))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={policy.busy} onClick={() => setRows([...rows, { name: '', command: '' }])}>
            <Plus /> Add a check
          </Button>
          {changed && (
            <>
              <Button size="sm" disabled={policy.busy} onClick={() => void saveChecks()}>
                Save checks
              </Button>
              <Button variant="ghost" size="sm" disabled={policy.busy} onClick={() => setRows(saved)}>
                Cancel
              </Button>
            </>
          )}
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="check-minutes">Check time limit (minutes)</Label>
        <div className="flex gap-2">
          <Input
            id="check-minutes"
            type="number"
            min={MIN_CHECK_MINUTES}
            max={MAX_CHECK_MINUTES}
            step={1}
            value={minutes}
            onChange={(event) => setMinutesDraft(Number(event.target.value) === savedMinutes ? null : event.target.value)}
            disabled={policy.busy}
            aria-describedby="check-minutes-help"
            className="w-32"
          />
          <Button variant="outline" disabled={policy.busy || !canSaveMinutes} onClick={() => void saveMinutes()}>
            Save
          </Button>
        </div>
        <p id="check-minutes-help" className="text-[11px] text-muted-foreground">
          Applies to each Approve &amp; merge check the board finds or the team adds. A check still running at the limit is stopped and fails.
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label id="resolver-label">Merge conflicts are resolved by</Label>
        <Select
          value={state.config.board.resolver ?? WORKER}
          disabled={policy.busy}
          onValueChange={(value) => void policy.save({ resolver: value === WORKER ? null : value })}
        >
          <SelectTrigger className="w-full sm:w-80" aria-labelledby="resolver-label">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={WORKER}>The task's worker</SelectItem>
            {resolvers.map((agent) => (
              <SelectItem key={agent.id} value={agent.id}>
                <AgentAvatar persona={agent.id} agents={state.config.agents} className="size-4 text-[9px]" /> {agent.name}
                <span className="text-muted-foreground">· {flagsOf(agent)}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[11px] text-muted-foreground">When Approve & merge finds a conflict, Resolve conflicts starts this agent in the task's worktree to rebase it onto the base and resolve it.</p>
      </div>
    </div>
  )
}

/** Settings → Decisions → Review rounds: a − / + stepper from MIN_REVIEW_ROUNDS to MAX_REVIEW_ROUNDS, with what the number runs. */
function ReviewRoundsRow({ rounds, busy, onChange }: { rounds: number; busy: boolean; onChange: (rounds: number) => void }) {
  return (
    <div className="mt-2 rounded-md border px-3 py-2.5">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label id="review-rounds-label">Review rounds</Label>
          <p className="text-[11px] text-muted-foreground">
            Max review ↔ rework rounds: the reviewer reviews the work, then the worker reworks what the review asks for. It stops earlier once the reviewer approves.
            Higher means more polish but slower. After the last round's rework, the card waits for you without another review. The lead's send-back for an item that blocks the merge is not counted.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-labelledby="review-rounds-label">
          <Button variant="outline" size="icon-xs" aria-label="Fewer rounds" disabled={busy || rounds <= MIN_REVIEW_ROUNDS} onClick={() => onChange(rounds - 1)}>
            <Minus />
          </Button>
          <output className="w-6 text-center text-sm tabular-nums" aria-live="polite">
            {rounds}
          </output>
          <Button variant="outline" size="icon-xs" aria-label="More rounds" disabled={busy || rounds >= MAX_REVIEW_ROUNDS} onClick={() => onChange(rounds + 1)}>
            <Plus />
          </Button>
        </div>
      </div>
      <p className="mt-1.5 text-xs">{reviewRoundsFlow(rounds)}</p>
    </div>
  )
}

/** Settings → Decisions → Max concurrent workers: a − / + stepper from MIN_MAX_WORKERS to MAX_MAX_WORKERS, like ReviewRoundsRow. */
function MaxWorkersRow({ workers, busy, onChange }: { workers: number; busy: boolean; onChange: (workers: number) => void }) {
  return (
    <div className="mt-2 rounded-md border px-3 py-2.5">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label id="max-workers-label">Max concurrent workers</Label>
          <p className="text-[11px] text-muted-foreground">
            How many cards the board's agents may work on at the same time. New cards wait in Backlog and start as slots free up. Higher is faster but heavier on CPU, usage and
            provider rate limits. Your own Start never waits.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-labelledby="max-workers-label">
          <Button variant="outline" size="icon-xs" aria-label="Fewer workers" disabled={busy || workers <= MIN_MAX_WORKERS} onClick={() => onChange(workers - 1)}>
            <Minus />
          </Button>
          <output className="w-6 text-center text-sm tabular-nums" aria-live="polite">
            {workers}
          </output>
          <Button variant="outline" size="icon-xs" aria-label="More workers" disabled={busy || workers >= MAX_MAX_WORKERS} onClick={() => onChange(workers + 1)}>
            <Plus />
          </Button>
        </div>
      </div>
    </div>
  )
}

const NO_LEAD = '__none'

/**
 * The team's lead, whatever the picker: an active agent, or none. With a lead and the switch on, the lead triages what
 * an approved task leaves over. The lead picker ("A lead agent") uses the same lead, so it cannot go to none then.
 */
function LeadRow({ board, agents, busy, onSave }: { board: BoardPolicy; agents: Agent[]; busy: boolean; onSave: (input: Partial<BoardPolicy>) => void }) {
  const active = agents.filter((agent) => agent.active || agent.id === board.lead)
  const problem = triageLeadProblem(board, agents)
  return (
    <div className="mt-2 grid gap-2.5 rounded-md border px-3 py-2.5">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label id="lead-label">Lead agent</Label>
          <p className="text-[11px] text-muted-foreground">The agent who plans with you and writes tasks to inbox/. It never writes code.</p>
        </div>
        <Select value={board.lead ?? NO_LEAD} onValueChange={(lead) => onSave({ lead: lead === NO_LEAD ? null : lead })} disabled={busy}>
          <SelectTrigger size="sm" className="w-56 max-w-full shrink-0" aria-labelledby="lead-label">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_LEAD} disabled={board.picker === 'lead'}>
              No lead
            </SelectItem>
            {active.map((agent) => (
              <SelectItem key={agent.id} value={agent.id}>
                <AgentAvatar persona={agent.id} agents={agents} className="size-4 text-[9px]" /> {agent.name}
                <span className="text-muted-foreground">· {agent.role}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label htmlFor="lead-triage">The lead triages what a task leaves over</Label>
          <p className="text-[11px] text-muted-foreground">
            When a review approves and the worker's or the reviewer's report lists follow-ups or advisory findings, the lead reads them, read-only, and turns each into a task that waits for your Start, a recorded wontfix, a question for you, or an item that blocks the merge. A blocking item goes back to the worker by itself once per task, using no review round, and its fix is reviewed; a later one waits for you. It never reviews the code again. The verdict stays yours.
          </p>
        </div>
        <Switch id="lead-triage" checked={board.leadTriage} disabled={busy || !board.lead} onCheckedChange={(leadTriage) => onSave({ leadTriage })} />
      </div>
      {!board.lead && <p className="text-[11px] text-muted-foreground">Choose a lead to turn the triage on.</p>}
      {problem && <p className="text-[11px] text-status-review">{problem}</p>}
    </div>
  )
}

/** Who picks the worker of a new task and its reviewer, and whether the board starts reviews by itself. */
function PickerSection({ state, onState, jevReady }: { state: TeamState; onState: (state: TeamState) => void; jevReady: boolean }) {
  const { busy, save } = useBoardPolicy(state, onState)
  const board = state.config.board
  const picker = board.picker
  const lead = board.lead ? state.config.agents.find((agent) => agent.id === board.lead) : undefined
  return (
    <div className="mb-8 grid gap-2">
      <Label id="picker-label">Who picks the agents</Label>
      <div className="divide-y overflow-hidden rounded-lg border" role="radiogroup" aria-labelledby="picker-label">
        <Choice
          name="picker"
          value="jev"
          checked={picker === 'jev'}
          disabled={busy}
          onPick={() => void save({ picker: 'jev' })}
          title="Jev (TypeSafe)"
          detail={`Jev picks the worker of each new task and suggests reviewers. When Jev is not sure, the board asks you.${jevReady ? '' : ' Needs a TypeSafe key, below; none is saved yet.'}`}
        />
        <Choice
          name="picker"
          value="lead"
          checked={picker === 'lead'}
          disabled={busy || !lead}
          onPick={() => void save({ picker: 'lead' })}
          title="A lead agent"
          detail={`The lead${lead ? ` (${lead.name})` : ''} names the worker and the reviewer of each task it writes (**Assignee:** and **Reviewer:** lines), for example in a session you start with it. Tasks without them wait for you.`}
        >
          {!lead && <p className="text-[11px] text-muted-foreground">Choose the Lead agent below first.</p>}
        </Choice>
        <Choice
          name="picker"
          value="me"
          checked={picker === 'me'}
          disabled={busy}
          onPick={() => void save({ picker: 'me' })}
          title="Me"
          detail="The board asks you who does each task. Jev's suggestion is shown when a key is saved."
        />
      </div>
      <p className="text-[11px] text-muted-foreground">CREATING-TASKS.md tells session agents which lines to write.</p>
      <MaxWorkersRow workers={board.maxWorkers} busy={busy} onChange={(maxWorkers) => void save({ maxWorkers })} />
      <Label id="reviews-label" className="mt-4">
        Start reviews
      </Label>
      <div className="divide-y overflow-hidden rounded-lg border" role="radiogroup" aria-labelledby="reviews-label">
        <Choice
          name="reviews"
          value="auto"
          checked={board.reviews === 'auto'}
          disabled={busy}
          onPick={() => void save({ reviews: 'auto' })}
          title="Automatically"
          detail="When the worker reports, the board starts the review with the picker's reviewer: the task's **Reviewer:** line, else (with Jev) Jev's pick or a good fit. Without a clear reviewer, or when you pick the agents, the board asks you."
        />
        <Choice
          name="reviews"
          value="ask"
          checked={board.reviews === 'ask'}
          disabled={busy}
          onPick={() => void save({ reviews: 'ask' })}
          title="Ask me"
          detail="When the worker reports, the board shows its suggestion and asks you who reviews."
        />
      </div>
      <p className="text-[11px] text-muted-foreground">The implementer never reviews their own work. The verdict stays yours: Approve, Send back or Merged, with the reviewer's verdict as the suggestion.</p>
      <ReviewRoundsRow rounds={board.reviewRounds} busy={busy} onChange={(reviewRounds) => void save({ reviewRounds })} />
      <LeadRow board={board} agents={state.config.agents} busy={busy} onSave={(input) => void save(input)} />
      <Label id="consults-label" className="mt-4">
        Consults run
      </Label>
      <div className="divide-y overflow-hidden rounded-lg border" role="radiogroup" aria-labelledby="consults-label">
        <Choice
          name="consults"
          value="board"
          checked={board.consults !== 'in-session'}
          disabled={busy}
          onPick={() => void save({ consults: 'board' })}
          title="Through the board"
          detail="Every worker asks the board. Jev picks the teammate who fits the question, as it picks reviewers, and the board starts them read-only in the asking task's worktree with the task's spec, history and code. The answer comes back to the worker, and the review sees every consult."
        />
        <Choice
          name="consults"
          value="in-session"
          checked={board.consults === 'in-session'}
          disabled={busy}
          onPick={() => void save({ consults: 'in-session' })}
          title="Inside the session when the CLI supports it"
          detail="A Claude Code worker picks a teammate from a list and asks a read-only subagent in its own session; any other CLI still asks the board. This gives up Jev's pick and the full context, and the teammate runs on the worker's model."
        />
      </div>
      <p className="text-[11px] text-muted-foreground">
        Never the worker itself or an inactive agent, and as many consults as a decision needs. A consult advises: the worker makes every change, and nobody commits for one. The setting applies to tasks started from now on.
      </p>
    </div>
  )
}

function AgentsPanel({ state, onState }: { state: TeamState; onState: (state: TeamState) => void }) {
  const [editing, setEditing] = useState<{ agent: Agent | null } | null>(null)
  const [detected, setDetected] = useState<DetectedAgent[]>([])
  const [detectError, setDetectError] = useState<string | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [fallbackReason, setFallbackReason] = useState<string | null>(null)
  const [detectedAt, setDetectedAt] = useState<number | null>(null)
  const [detecting, setDetecting] = useState(false)
  // Read inside the callback: the list a Detect again compares with, and whether a run is still out.
  const detectedRef = useRef<DetectedAgent[] | null>(null)
  const runningRef = useRef(false)
  const detect = useCallback((refresh: boolean) => {
    if (runningRef.current) return
    runningRef.current = true
    setDetecting(true)
    const failed = (reason: string) => {
      setDetectError(reason)
      if (refresh) toast.error(`Could not detect Orca's agents: ${reason}`)
    }
    request('agents.detect', { refresh })
      .then((result) => {
        setDetected(result.agents)
        setCatalogError(result.catalogError ?? null)
        setFallbackReason(result.fallbackReason ?? null)
        setDetectedAt(result.detectedAt ?? null)
        if (result.error) return failed(result.error)
        setDetectError(null)
        if (refresh) {
          const showToast = result.catalogError ? toast.warning : toast.success
          showToast(detectChange(detectedRef.current, result.agents, result.catalogError ?? null))
        }
        detectedRef.current = result.agents
      })
      .catch((error) => failed(messageOf(error)))
      .finally(() => {
        runningRef.current = false
        setDetecting(false)
      })
  }, [])
  useEffect(() => detect(false), [detect])
  const teams = new Map(state.config.teams.map((team) => [team.id, team.name]))
  const label = (id: string | null) => detected.find((entry) => entry.id === id)?.label ?? id

  return (
    <div>
      <PanelHeader
        title="Agents"
        description="Who works on this team, how Orca starts them, and the prompt each one gets."
        action={
          <>
            <TeamTransfer state={state} onState={onState} />
            <Button onClick={() => setEditing({ agent: null })}>
              <Plus /> Add agent
            </Button>
          </>
        }
      />
      <div className="divide-y overflow-hidden rounded-lg border">
        {state.config.agents.map((agent) => (
          <button key={agent.id} type="button" onClick={() => setEditing({ agent })} className="grid w-full grid-cols-[32px_minmax(0,1.3fr)_minmax(0,0.8fr)_minmax(0,1.5fr)_auto] items-center gap-3 px-4 py-3 text-left hover:bg-accent/50">
            <AgentAvatar persona={agent.id} agents={state.config.agents} className="size-8 text-xs" />
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium">{agent.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{agent.role}</span>
              {renamedFrom(agent.id, state.config.renamed).length > 0 && (
                <span className="block truncate text-[11px] text-muted-foreground" title="Specs and briefs that still name the old ID reach this agent.">
                  Renamed from {renamedFrom(agent.id, state.config.renamed).map(nameFromId).join(', ')}
                </span>
              )}
            </span>
            <span className="truncate text-xs text-muted-foreground">{agent.team ? teams.get(agent.team) ?? agent.team : 'No team'}</span>
            <span className="truncate font-mono text-[11px] text-muted-foreground" title={flagsOf(agent)}>
              {agent.agent ? `${label(agent.agent)} · ${[agent.model, agent.model && agent.effort].filter(Boolean).join(' · ') || 'own config'}` : 'Lead · not a worker'}
            </span>
            <Badge variant={agent.active ? 'secondary' : 'outline'} className={cn('rounded-full text-[11px] font-normal', agent.active && 'bg-status-done/15 text-status-done')}>
              {agent.active ? 'Active' : 'Inactive'}
            </Badge>
          </button>
        ))}
        {!state.config.agents.length && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">No agents yet. Add one to give cards someone to start: a name, a role, the CLI Orca runs it with, and its prompt.</p>
        )}
      </div>
      <AgentDialog
        open={editing !== null}
        agent={editing?.agent ?? null}
        state={state}
        detected={detected}
        detectError={detectError}
        catalogError={catalogError}
        fallbackReason={fallbackReason}
        detectedAt={detectedAt}
        detecting={detecting}
        onRedetect={() => detect(true)}
        onClose={() => setEditing(null)}
        onSaved={(next) => {
          onState(next)
          setEditing(null)
        }}
      />
    </div>
  )
}

function TeamDialog({ open, team, state, onClose, onSaved }: { open: boolean; team: Team | null; state: TeamState; onClose: () => void; onSaved: (state: TeamState) => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setName(team?.name ?? '')
    setDescription(team?.description ?? '')
    setPrompt(team ? state.prompts.teams[team.id] ?? '' : '')
    setBusy(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, team?.id])
  const members = team ? state.config.agents.filter((agent) => agent.team === team.id) : []
  const call = async (run: () => Promise<TeamState>, done: string) => {
    setBusy(true)
    try {
      onSaved(await run())
      toast.success(done)
    } catch (error) {
      toast.error(messageOf(error))
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{team ? `Edit ${team.name}` : 'Add team'}</DialogTitle>
          <DialogDescription>A group of agents with a shared prompt, put above each member's own prompt.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="team-name">Team name</Label>
            <Input id="team-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Web team" autoFocus />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="team-description">Description</Label>
            <Input id="team-description" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What this team owns" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="team-prompt">Team prompt</Label>
            <Textarea id="team-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} className="min-h-[160px] font-mono text-xs" placeholder="Rules every member follows…" spellCheck={false} />
          </div>
          {team && <p className="text-xs text-muted-foreground">{members.length ? `Members: ${members.map((agent) => agent.name).join(', ')}` : 'No members yet.'}</p>}
        </div>
        <DialogFooter className="sm:justify-between">
          {team ? (
            <Button variant="ghost" className="text-destructive hover:text-destructive" disabled={busy || members.length > 0} onClick={() => call(() => request('team.deleteTeam', { id: team.id }), `Removed ${team.name}.`)}>
              {members.length ? 'Has members' : 'Delete'}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              disabled={busy || !name.trim()}
              onClick={() => call(() => request('team.saveTeam', { team: { id: team?.id ?? '', name: name.trim(), description: description.trim() }, prompt, create: !team }), team ? `Saved ${name}.` : `Added ${name}.`)}
            >
              {busy && <Loader2 className="animate-spin" />}
              {team ? 'Save changes' : 'Create team'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function TeamsPanel({ state, onState }: { state: TeamState; onState: (state: TeamState) => void }) {
  const [editing, setEditing] = useState<{ team: Team | null } | null>(null)
  return (
    <div>
      <PanelHeader
        title="Teams"
        description="Groups of agents that share a prompt."
        action={
          <Button onClick={() => setEditing({ team: null })}>
            <Plus /> Add team
          </Button>
        }
      />
      <div className="divide-y overflow-hidden rounded-lg border">
        {state.config.teams.map((team) => {
          const members = state.config.agents.filter((agent) => agent.team === team.id)
          return (
            <button key={team.id} type="button" onClick={() => setEditing({ team })} className="grid w-full grid-cols-[minmax(0,2fr)_auto_auto] items-center gap-4 px-4 py-3 text-left hover:bg-accent/50">
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium">{team.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{team.description || 'No description'}</span>
              </span>
              <span className="flex -space-x-1.5">
                {members.map((agent) => (
                  <AgentAvatar key={agent.id} persona={agent.id} agents={state.config.agents} className="ring-2 ring-background" />
                ))}
              </span>
              <Badge variant="outline" className="rounded-full text-[11px] font-normal text-muted-foreground">
                {state.prompts.teams[team.id] ? 'Has prompt' : 'No prompt'}
              </Badge>
            </button>
          )
        })}
        {!state.config.teams.length && <p className="px-4 py-6 text-center text-sm text-muted-foreground">No teams yet.</p>}
      </div>
      <TeamDialog
        open={editing !== null}
        team={editing?.team ?? null}
        state={state}
        onClose={() => setEditing(null)}
        onSaved={(next) => {
          onState(next)
          setEditing(null)
        }}
      />
    </div>
  )
}

function JevPanel({ status, onStatus, picker }: { status: JevStatus | null; onStatus: (status: JevStatus) => void; picker: ReactNode }) {
  const [token, setToken] = useState('')
  const [model, setModel] = useState(status?.model ?? 'jev-latest')
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => setModel(status?.model ?? 'jev-latest'), [status?.model])
  const run = async (label: string, call: () => Promise<unknown>) => {
    setBusy(label)
    try {
      const result = await call()
      if (result && typeof result === 'object' && 'configured' in result) onStatus(result as JevStatus)
      if (result && typeof result === 'object' && 'message' in result) {
        const { ok, message } = result as { ok: boolean; message: string }
        if (ok) toast.success(message)
        else toast.error(message)
      } else toast.success(`${label}: done.`)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className="max-w-2xl">
      <PanelHeader title="Decisions" description="Who picks the agent for each task, and the Jev (TypeSafe) key that one of the pickers needs." />
      {picker}
      <h3 className="mb-1 text-sm font-semibold">Jev (TypeSafe)</h3>
      <p className="mb-3 text-[13px] text-muted-foreground">Jev judges each card: the best agent for it, how well the assigned agent fits, a reviewer, and how urgent it is.</p>
      <div className="mb-6 flex flex-wrap items-center gap-2 rounded-lg border px-4 py-3 text-xs">
        <Badge variant={status?.configured ? 'secondary' : 'outline'} className={cn('rounded-full font-normal', status?.configured && 'bg-status-done/15 text-status-done')}>
          {status?.configured ? 'Key saved' : 'No key'}
        </Badge>
        {status?.configured && <span className="text-muted-foreground">ends in {status.last4} · {status.protection === 'os-keyring' ? 'encrypted with the OS keyring' : status.protection}</span>}
        {status && <span className="text-muted-foreground">{status.pending ? `${status.pending} waiting` : status.lastAssessedAt ? `last assessed ${relativeTime(status.lastAssessedAt, Date.now())}` : 'nothing assessed yet'}</span>}
        {status?.lastError && <p className="basis-full text-destructive">{status.lastError}</p>}
        {status?.saveError && <p className="basis-full text-destructive">{status.saveError}</p>}
      </div>
      <div className="grid gap-5">
        <div className="grid gap-1.5">
          <Label htmlFor="jev-key">TypeSafe API key</Label>
          <div className="flex gap-2">
            <Input id="jev-key" type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder={status?.configured ? `Saved key ends in ${status.last4}` : 'Paste your TypeSafe API key'} autoComplete="off" />
            <Button disabled={!token.trim() || busy !== null} onClick={() => run('Saving key', async () => { const next = await request('jev.setToken', { token }); setToken(''); return next })}>
              Save key
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">Kept in the plugin's encrypted secrets; this page never sees it. Only the worker uses it, to call api.typesafe.ai.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={!status?.configured || busy !== null} onClick={() => run('Testing', () => request('jev.test'))}>
            {busy === 'Testing' && <Loader2 className="animate-spin" />} Test connection
          </Button>
          <Button variant="outline" disabled={!status?.configured || busy !== null} onClick={() => run('Queueing', () => request('jev.assessAll', {}))}>
            Assess missing cards
          </Button>
          <Button variant="outline" disabled={!status?.configured || busy !== null} onClick={() => run('Queueing', () => request('jev.assessAll', { all: true }))}>
            Re-assess every card
          </Button>
          {status?.configured && (
            <Button variant="ghost" className="ml-auto text-destructive hover:text-destructive" disabled={busy !== null} onClick={() => run('Removing key', () => request('jev.clearToken'))}>
              Remove key
            </Button>
          )}
        </div>
        <div className="flex items-center justify-between rounded-md border px-3 py-2.5">
          <div>
            <Label htmlFor="jev-auto">Assess automatically</Label>
            <p className="text-[11px] text-muted-foreground">When a card's brief, the agents or the prompts change.</p>
          </div>
          <Switch id="jev-auto" checked={status?.auto ?? true} onCheckedChange={(value) => orca.settings.set('jevAuto', value).then(() => status && onStatus({ ...status, auto: value }))} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="jev-model">Model</Label>
          <div className="flex gap-2">
            <Input id="jev-model" value={model} onChange={(event) => setModel(event.target.value)} />
            <Button variant="outline" onClick={() => run('Saving model', () => orca.settings.set('jevModel', model.trim() || 'jev-latest'))}>
              Save
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">jev-latest follows the newest stable Jev.</p>
        </div>
        <div className="space-y-3 border-t pt-4 text-[13px] text-muted-foreground">
          <p>
            <span className="font-medium text-foreground">What is sent.</span> One request per card, with all its questions: its title and brief (up to 12,000 characters), and each active worker's name, role and the first 900 characters of its prompt.
          </p>
          <p>
            <span className="font-medium text-foreground">What comes back.</span> The best agent with a probability for each, and whether any agent fits at all; how well every active agent fits (Poor / Partial / Good / Strong); the best reviewer other than the implementer, and whether anyone can review; and a P1–P3 suggestion. Cached until the card or the agents change.
          </p>
          <p>
            <span className="font-medium text-foreground">Cost.</span> TypeSafe charges per input token ($0.042 per million for Jev 1.14, per its docs on 2026-11-08); a card is a few thousand tokens.
          </p>
        </div>
      </div>
    </div>
  )
}

/** The board's watch on its Run's mail: the time of the last message, or the last error. */
function WatchLine() {
  const [status, setStatus] = useState<WatchStatus | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    request('watch.status').then(setStatus).catch(() => undefined)
    const subscription = orca.plugin.on('watch.changed', (next) => setStatus(next))
    // The relative times move on while Settings stays open.
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      subscription.dispose()
      clearInterval(timer)
    }
  }, [])
  const at = (ms: number | null) => (ms === null ? '' : relativeTime(ms, Math.max(now, ms)))
  const { text, error } = watchStatusLine(status, at)
  const tone = error ? 'text-destructive' : 'text-muted-foreground'
  return (
    <div className="grid gap-1.5">
      <Label>Worker messages</Label>
      <p className={cn('text-xs', tone)} role="status">
        {text}
      </p>
      <p className="text-[11px] text-muted-foreground">Reports, questions and escalations reach the board as they arrive: a report moves its card and starts its review, a question is answered and shown as a notice.</p>
    </div>
  )
}

const NOTIFY_KINDS: Array<{ kind: NotifyKind; title: string; detail: string }> = [
  { kind: 'results', title: 'Finished work and reviews', detail: 'A worker reported, or a review finished with its verdict.' },
  { kind: 'waits', title: 'Waits for you', detail: 'A card waits for you to pick a reviewer or an assignee, or to start it.' },
  { kind: 'done', title: 'Done', detail: 'A card is Done (merged outside the board, or a verdict), with what the cleanup did.' },
  { kind: 'problems', title: 'Problems', detail: 'A worker stopped, failed, asked a question, escalated, or hit a usage limit.' }
]

/**
 * Orca's desktop notifications, which reach you with the board closed: on by default, one switch for all and one per
 * kind. The worker reads the same plugin settings before each one.
 */
function NotificationsSection() {
  const [values, setValues] = useState<Record<string, boolean>>({})
  useEffect(() => {
    let live = true
    const keys = [NOTIFY_SETTINGS.all, ...NOTIFY_KINDS.map(({ kind }) => NOTIFY_SETTINGS[kind])]
    Promise.all(keys.map(async (key) => [key, (await orca.settings.get(key).catch(() => undefined)) !== false] as const)).then((pairs) => live && setValues(Object.fromEntries(pairs)))
    return () => {
      live = false
    }
  }, [])
  const on = (key: string) => values[key] ?? true
  const save = (key: string, value: boolean) => {
    setValues((current) => ({ ...current, [key]: value }))
    orca.settings.set(key, value).catch((error) => {
      setValues((current) => ({ ...current, [key]: !value }))
      toast.error(messageOf(error))
    })
  }
  const all = on(NOTIFY_SETTINGS.all)
  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between rounded-md border px-3 py-2.5">
        <div>
          <Label htmlFor="notify-all">Desktop notifications</Label>
          <p className="text-[11px] text-muted-foreground">Orca tells you, with the board closed, once per card and event. The board's toasts stay as they are.</p>
        </div>
        <Switch id="notify-all" checked={all} onCheckedChange={(value) => save(NOTIFY_SETTINGS.all, value)} />
      </div>
      <div className="divide-y overflow-hidden rounded-lg border">
        {NOTIFY_KINDS.map(({ kind, title, detail }) => (
          <div key={kind} className="flex items-center justify-between gap-3 px-3 py-2">
            <div>
              <Label htmlFor={`notify-${kind}`} className={cn(!all && 'text-muted-foreground')}>
                {title}
              </Label>
              <p className="text-[11px] text-muted-foreground">{detail}</p>
            </div>
            <Switch id={`notify-${kind}`} checked={all && on(NOTIFY_SETTINGS[kind])} disabled={!all} onCheckedChange={(value) => save(NOTIFY_SETTINGS[kind], value)} />
          </div>
        ))}
      </div>
    </div>
  )
}

/** The warning for a team folder inside the board's own plugin folder (board.setup), read again when the folder changes. */
function usePluginFolderWarning(folder: string | null): string | null {
  const [warning, setWarning] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    request('board.setup')
      .then((info) => live && setWarning(info.pluginFolderWarning))
      .catch(() => live && setWarning(null))
    return () => {
      live = false
    }
  }, [folder])
  return warning
}

function BoardPanel({ folder, state, onState, onFolderChanged, onResetLayout }: { folder: string | null; state: TeamState | null; onState: (state: TeamState) => void; onFolderChanged: () => void; onResetLayout: () => void }) {
  const [changing, setChanging] = useState(false)
  const [seconds, setSeconds] = useState('60')
  const policy = useBoardPolicy(state, onState)
  const warning = usePluginFolderWarning(folder)
  useEffect(() => {
    orca.settings.get('refreshSeconds').then((value) => typeof value === 'number' && setSeconds(String(value)))
  }, [])
  return (
    <div className="max-w-2xl">
      <PanelHeader title="Board" description="Where the board reads from, how often it refreshes, and what it tells you." />
      <div className="grid gap-5">
        <div className="grid gap-1.5">
          <Label id="team-folder-label">Team folder</Label>
          {changing ? (
            <TeamFolderPicker
              current={folder}
              onSaved={() => {
                setChanging(false)
                onFolderChanged()
              }}
              onCancel={() => setChanging(false)}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <code aria-labelledby="team-folder-label" className={cn('min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs', !folder && 'text-muted-foreground')} title={folder ?? undefined}>
                {folder ?? 'Not set yet: the first agent you add creates .orca-team in the open workspace.'}
              </code>
              <Button variant="outline" onClick={() => setChanging(true)}>
                {folder ? 'Change folder' : 'Choose a folder'}
              </Button>
            </div>
          )}
          {warning && (
            <p role="alert" className="flex items-start gap-1.5 rounded-md border border-status-review/40 bg-status-review/10 px-3 py-2 text-xs">
              <AlertTriangle className="mt-px size-3.5 shrink-0 text-status-review" aria-hidden />
              <span>{warning}</span>
            </p>
          )}
          <p className="text-[11px] text-muted-foreground">
            Where the board saves the team: team.json, the prompts in agents/ and teams/, and one spec per card in tasks/. Optional: by default it is .orca-team in the workspace you open the board from. Agents work in the folder that contains it.
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="refresh">Auto refresh (seconds)</Label>
          <div className="flex gap-2">
            <Input id="refresh" type="number" min={15} max={3600} value={seconds} onChange={(event) => setSeconds(event.target.value)} className="w-32" />
            <Button
              variant="outline"
              onClick={() =>
                orca.settings
                  .set('refreshSeconds', Math.max(15, Math.min(3600, Number(seconds) || 60)))
                  .then(() => toast.success('Saved.'))
                  .catch((error) => toast.error(messageOf(error)))
              }
            >
              Save
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">The board also refreshes when tasks/, agents/, teams/ or inbox/ change, and when an agent changes status.</p>
        </div>
        <WatchLine />
        <NotificationsSection />
        {state && (
          <div className="grid gap-2">
            <Label id="branch-label">Where tasks run</Label>
            <div className="divide-y overflow-hidden rounded-lg border" role="radiogroup" aria-labelledby="branch-label">
              <Choice
                name="branch"
                value="new"
                checked={state.config.board.branch === 'new'}
                disabled={policy.busy}
                onPick={() => void policy.save({ branch: 'new' })}
                title="A new branch for each task"
                detail="Each task gets its own worktree and branch, made from the team's current branch, so tasks that run at once never share files. Review and rework run in that same worktree."
              />
              <Choice
                name="branch"
                value="current"
                checked={state.config.board.branch === 'current'}
                disabled={policy.busy}
                onPick={() => void policy.save({ branch: 'current' })}
                title="The current checkout"
                detail="Every task works in the folder that holds the team folder, on whatever branch is checked out there."
              />
            </div>
            <p className="text-[11px] text-muted-foreground">A task can still pick its own with a **Branch:** line (current, or a branch name).</p>
          </div>
        )}
        {state && <MergeSettings state={state} policy={policy} />}
        {state && <CommandsSection state={state} folder={folder} policy={policy} />}
        <div className="grid gap-1.5">
          <Label>How cards move</Label>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>Tasks from agents: a session (Start session, or any CLI that follows CREATING-TASKS.md) writes one file per task to inbox/. Each becomes a card; the picker in Decisions chooses its worker and the board starts it. Without a clear choice, the board asks you.</li>
            <li>Backlog → In Progress starts the assignee in Orca. With no assignee, you pick one, with a suggestion.</li>
            <li>A task with **Depends on:** waits in Backlog and starts by itself once what it waits for is Done.</li>
            <li>The board's own starts wait for a free worker slot (Decisions → Max concurrent workers): a new card waits in Backlog, queued by priority, and starts as a slot frees up. Your Start never waits.</li>
            <li>When the agent reports, the card goes to Under Review and its review starts with the picker's reviewer (or the board asks you who reviews it: Decisions → Start reviews), never the implementer.</li>
            <li>Once the review approves, Approve &amp; merge at the end of the Report tab runs the checks on the merge with the base and merges it (or Done → Approved or Closed); or send it back to In Progress with changes or with the review.</li>
          </ul>
        </div>
        <div>
          <Button variant="outline" onClick={onResetLayout}>
            Reset Flow layout
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Keyed by the team folder in App, so a new folder loads its own team. */
export function SettingsView({
  tab,
  onTab,
  folder,
  onTeamChanged,
  onFolderChanged,
  onResetLayout
}: {
  tab: SettingsTab
  onTab: (tab: SettingsTab) => void
  folder: string | null
  onTeamChanged: () => void
  onFolderChanged: () => void
  onResetLayout: () => void
}) {
  const [state, setState] = useState<TeamState | null>(null)
  const [error, setError] = useState('')
  const [jev, setJev] = useState<JevStatus | null>(null)
  useEffect(() => {
    // Without a team folder this is an empty team; saving the first agent or team sets the folder.
    request('team.load')
      .then(setState)
      .catch((failure) => setError(messageOf(failure)))
    request('jev.status').then(setJev).catch(() => undefined)
    const subscription = orca.plugin.on('jev.changed', (status) => setJev(status))
    return () => subscription.dispose()
  }, [folder])
  const update = (next: TeamState) => {
    setState(next)
    onTeamChanged()
  }
  return (
    <div className="grid h-full grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)]">
      <nav className="flex gap-1 border-b p-3 md:flex-col md:border-r md:border-b-0 md:p-4" aria-label="Settings sections">
        <h2 className="hidden px-2 pb-2 text-sm font-semibold md:block">Settings</h2>
        {TABS.map((entry) => (
          <Button key={entry.id} variant={tab === entry.id ? 'secondary' : 'ghost'} size="sm" className="justify-start" onClick={() => onTab(entry.id)}>
            <entry.icon /> {entry.label}
          </Button>
        ))}
      </nav>
      <div className="min-h-0 overflow-y-auto px-6 py-6 md:px-8">
        {tab === 'jev' ? (
          <JevPanel status={jev} onStatus={setJev} picker={state ? <PickerSection state={state} onState={update} jevReady={Boolean(jev?.configured)} /> : null} />
        ) : tab === 'board' ? (
          <BoardPanel folder={folder} state={state} onState={update} onFolderChanged={onFolderChanged} onResetLayout={onResetLayout} />
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : !state ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : tab === 'teams' ? (
          <TeamsPanel state={state} onState={update} />
        ) : (
          <AgentsPanel state={state} onState={update} />
        )}
      </div>
    </div>
  )
}
