import { useEffect, useMemo, useState } from 'react'
import { Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { Agent, DetectedAgent, TeamState } from '@protocol'
import { effortChoices, idForm, keepsEffort, nextAgentId, renamedFrom } from '@shared/model'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { messageOf, request } from '@/lib/orca'
import { useNow } from '@/lib/use-board'
import { Time } from '../card-history'
import { Combobox } from '../combobox'

const LEAD = '__lead'
const DEFAULT = '__default'

/** A CLI's default model: the one Orca marks default, else its first, else none. */
function defaultModel(detected: DetectedAgent[], cli: string): string {
  const models = detected.find((entry) => entry.id === cli)?.models ?? []
  return models.find((entry) => entry.isDefault)?.id ?? models[0]?.id ?? ''
}

/** A new agent's CLI and model: Orca's default agent when it is installed and enabled, and that CLI's default model. */
function startChoice(detected: DetectedAgent[]): { cli: string; model: string } {
  const cli = detected.find((entry) => entry.installed && entry.enabled && entry.isDefault)?.id ?? 'claude'
  return { cli, model: defaultModel(detected, cli) }
}

/** Add or edit an agent. The ID comes from the name (it names the agent's files); the colour is random. */
export function AgentDialog({
  open,
  agent,
  state,
  detected,
  detectError,
  catalogError,
  fallbackReason,
  detectedAt,
  detecting,
  onRedetect,
  onClose,
  onSaved
}: {
  open: boolean
  agent: Agent | null
  state: TeamState
  detected: DetectedAgent[]
  detectError: string | null
  /** Why Orca's model list could not be read: Model is then typed and Effort offers the CLI's known levels. */
  catalogError: string | null
  /** Why the agents were read from Orca's files instead of `orca agent installed` (null when it answered). */
  fallbackReason: string | null
  /** When the agents were read (null before the first result, or when it failed). */
  detectedAt: number | null
  /** A detection is running: Detect again waits for it. */
  detecting: boolean
  onRedetect: () => void
  onClose: () => void
  onSaved: (state: TeamState) => void
}) {
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [team, setTeam] = useState<string>('')
  const [cli, setCli] = useState<string>(LEAD)
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState<string>(DEFAULT)
  const [active, setActive] = useState(true)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  // A new agent opened before a successful detection: it takes the default CLI and model when one arrives,
  // unless the person picks a CLI or model first.
  const [awaitingStart, setAwaitingStart] = useState(false)
  const now = useNow()
  const read = detectedAt !== null

  useEffect(() => {
    if (!open) return
    setName(agent?.name ?? '')
    setRole(agent?.role ?? '')
    setTeam(agent?.team ?? state.config.teams[0]?.id ?? '')
    // A new agent starts on the CLI's default model, so Effort has levels to offer.
    const start = agent ? { cli: agent.agent ?? LEAD, model: agent.model ?? '' } : startChoice(detected)
    setCli(start.cli)
    setModel(start.model)
    setAwaitingStart(!agent && !read)
    setEffort(agent?.effort ?? DEFAULT)
    setActive(agent?.active ?? true)
    setPrompt(agent ? state.prompts.agents[agent.id] ?? '' : '')
    setBusy(false)
    // Reset only when the dialog opens for another agent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agent?.id])

  useEffect(() => {
    // The dialog stays mounted: a flag left from an earlier Add agent must not touch an agent being edited.
    if (!open || agent || !awaitingStart || !read) return
    const start = startChoice(detected)
    setCli(start.cli)
    setModel(start.model)
    setAwaitingStart(false)
  }, [open, agent, awaitingStart, read, detected])

  const available = detected.filter((entry) => entry.installed && entry.enabled)
  const chosen = detected.find((entry) => entry.id === cli)
  const takes = cli === LEAD ? 'none' : chosen?.takes ?? 'model+effort'
  const models = chosen?.models ?? []
  const pickedModel = models.find((entry) => entry.id === model)
  const efforts = takes === 'model+effort' ? effortChoices(models, cli, model, effort === DEFAULT ? null : effort) : []

  // A new CLI brings its own models: keep the model only if the new CLI lists it, else use its default.
  const changeCli = (next: string) => {
    setAwaitingStart(false)
    setCli(next)
    const nextModels = detected.find((entry) => entry.id === next)?.models ?? []
    if (!nextModels.some((entry) => entry.id === model)) setModel(defaultModel(detected, next))
    setEffort(DEFAULT)
  }
  const changeModel = (next: string) => {
    setAwaitingStart(false)
    setModel(next)
    if (effort !== DEFAULT && !keepsEffort(models, next, effort)) setEffort(DEFAULT)
  }

  const roleOptions = useMemo(() => [...new Set([...state.config.roles, ...(role ? [role] : [])])].map((value) => ({ value, label: value })), [state.config.roles, role])
  const modelOptions = models.map((entry) => ({ value: entry.id, label: entry.label, hint: entry.isDefault ? 'default' : entry.id !== entry.label ? entry.id : undefined }))
  // The ID follows the name and names the agent's files, so a rename moves them (team-store saveAgent).
  const id = nextAgentId(
    state.config.agents.map((entry) => entry.id),
    agent?.id ?? null,
    name,
    state.config.renamed
  )
  const renaming = Boolean(agent && id && id !== agent.id)
  const specs = agent ? state.specCounts[agent.id] ?? 0 : 0
  // Cards whose Assignee or Reviewer line names this agent: a rename rewrites the ones not started, a delete leaves them all.
  const naming = agent ? state.namedOnCards?.[agent.id] : undefined
  const namingTotal = naming ? naming.notStarted + naming.started : 0
  const cards = (count: number) => `${count} card${count === 1 ? '' : 's'}`
  const nameChanges = Boolean(agent && name.trim() && name.trim() !== agent.name)
  // A started line keeps the old ID or name. The ID always leads here (kept, or in team.json `renamed`); the old name
  // does while its ID form is one of this agent's IDs (resolveAgentRef tries a name's ID form).
  const oldNameReaches = Boolean(agent && [agent.id, id, ...renamedFrom(agent.id, state.config.renamed)].includes(idForm(agent.name)))

  const save = async () => {
    setBusy(true)
    try {
      const payload: Agent = {
        id: agent?.id ?? '',
        name: name.trim(),
        role: role.trim(),
        team: team || null,
        agent: cli === LEAD ? null : cli,
        model: takes === 'none' ? null : model.trim() || null,
        effort: takes === 'model+effort' && effort !== DEFAULT && model.trim() ? effort : null,
        active,
        color: agent?.color ?? '',
        note: agent?.note ?? ''
      }
      const next = await request('team.saveAgent', { agent: payload, prompt, create: !agent })
      toast.success(agent ? `Saved ${payload.name}.` : `Added ${payload.name}.`)
      onSaved(next)
    } catch (error) {
      toast.error(messageOf(error))
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!agent) return
    setBusy(true)
    try {
      const next = await request('team.deleteAgent', { id: agent.id })
      toast.success(`Removed ${agent.name}. The prompt is kept in agents/.trash/.`)
      onSaved(next)
    } catch (error) {
      toast.error(messageOf(error))
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{agent ? `Edit ${agent.name}` : 'Add agent'}</DialogTitle>
          <DialogDescription>Configure an AI agent for this team.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 overflow-y-auto pr-1">
          <div className="grid gap-1.5">
            <Label htmlFor="agent-name">Agent name</Label>
            <Input id="agent-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Code Reviewer Bot" autoFocus />
            {id && (
              <p className={renaming ? 'text-[11px] text-status-review' : 'text-[11px] text-muted-foreground'} aria-live="polite">
                {renaming
                  ? `New ID "${id}" (was "${agent?.id}"): agents/${agent?.id}.md becomes agents/${id}.md${specs ? `, and its ${specs} spec file${specs === 1 ? '' : 's'} in tasks/ are renamed` : ''}. The old ID is removed.`
                  : `ID "${id}": it names agents/${id}.md and this agent's specs, tasks/${id}-<task>.md.`}
              </p>
            )}
            {agent && nameChanges && naming && namingTotal > 0 && (
              <p className="text-[11px] text-status-review" role="status">
                {cards(namingTotal)} {namingTotal === 1 ? 'names' : 'name'} {agent.name} on an Assignee or Reviewer line.
                {naming.notStarted ? ` ${naming.notStarted} not started will name ${name.trim()}.` : ''}
                {naming.started
                  ? oldNameReaches
                    ? ` ${naming.started} started keep${naming.started === 1 ? 's' : ''} the old name, which still reaches this agent.`
                    : ` ${naming.started} started keep${naming.started === 1 ? 's' : ''} the old line: "${agent.id}" still reaches this agent, "${agent.name}" no longer does.`
                  : ''}
              </p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>Role</Label>
              <Combobox value={role} options={roleOptions} onChange={setRole} placeholder="Select a role…" searchPlaceholder="Type to search or create…" creatable />
            </div>
            <div className="grid gap-1.5">
              <Label>Team</Label>
              <Select value={team || '__none'} onValueChange={(value) => setTeam(value === '__none' ? '' : value)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">No team</SelectItem>
                  {state.config.teams.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between">
              <Label>Agent CLI</Label>
              <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onRedetect} disabled={detecting}>
                {detecting ? <Loader2 className="animate-spin" /> : <RefreshCw />} {detecting ? 'Detecting…' : 'Detect again'}
              </Button>
            </div>
            <Select value={cli} onValueChange={changeCli}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {available.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.label}
                    <span className="text-muted-foreground">
                      {entry.isDefault ? '· Orca default' : ''} {entry.models.length ? `· ${entry.models.length} models` : ''}
                    </span>
                  </SelectItem>
                ))}
                {cli !== LEAD && !available.some((entry) => entry.id === cli) && (
                  <SelectItem value={cli}>
                    {chosen?.label ?? cli} <span className="text-muted-foreground">· not detected in Orca</span>
                  </SelectItem>
                )}
                <SelectSeparator />
                <SelectItem value={LEAD}>Lead · never started as a worker</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground" aria-live="polite">
              {detectError ? (
                `Could not read Orca's agents: ${detectError}`
              ) : detectedAt === null ? (
                "Detecting Orca's agents…"
              ) : (
                <>
                  {available.length} agent{available.length === 1 ? '' : 's'} detected in Orca (installed and enabled) · <Time ms={detectedAt} now={Math.max(now, detectedAt)} />
                  {fallbackReason && ` · read from Orca's files: ${fallbackReason}`}
                </>
              )}
            </p>
          </div>
          {cli !== LEAD && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label>Model</Label>
                {takes === 'none' ? (
                  <p className="flex h-9 items-center rounded-md border border-dashed px-3 text-xs text-muted-foreground">Uses {chosen?.label ?? cli}'s own config</p>
                ) : models.length ? (
                  <Combobox value={model} options={modelOptions} onChange={changeModel} placeholder="Select a model…" searchPlaceholder="Search models…" />
                ) : (
                  <Input value={model} onChange={(event) => changeModel(event.target.value)} placeholder="Model id" />
                )}
              </div>
              <div className="grid gap-1.5">
                <Label>Effort</Label>
                {efforts.length ? (
                  <Select value={effort} onValueChange={setEffort}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT}>Default{pickedModel?.defaultEffort ? ` (${pickedModel.defaultEffort})` : ''}</SelectItem>
                      {efforts.map((entry) => (
                        <SelectItem key={entry.value} value={entry.value}>
                          {entry.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <p className="flex h-9 items-center rounded-md border border-dashed px-3 text-xs text-muted-foreground">
                    {takes !== 'model+effort' ? `${chosen?.label ?? cli} takes no effort level` : !model.trim() ? (models.length ? 'Pick a model first' : 'Type a model first') : 'No effort levels known for this model'}
                  </p>
                )}
              </div>
              {catalogError && takes !== 'none' && <p className="text-[11px] text-status-review sm:col-span-2" role="status">Could not read Orca's model list: {catalogError}</p>}
            </div>
          )}
          <div className="flex items-center justify-between rounded-md border px-3 py-2">
            <div>
              <Label htmlFor="agent-active">Active</Label>
              <p className="text-[11px] text-muted-foreground">Inactive agents are never suggested by Jev or offered as assignees.</p>
            </div>
            <Switch id="agent-active" checked={active} onCheckedChange={setActive} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="agent-prompt">Prompt</Label>
            <Textarea
              id="agent-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={'# Name — Role\n\nYou are …'}
              className="min-h-[260px] font-mono text-xs leading-relaxed"
              spellCheck={false}
            />
            <p className="text-[11px] text-muted-foreground">{id ? `Saved to agents/${id}.md and put above every brief for this agent.` : 'Saved to agents/<name>.md and put above every brief for this agent.'}</p>
          </div>
        </div>
        <DialogFooter className="sm:justify-between">
          {agent ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" className="text-destructive hover:text-destructive" disabled={busy || specs > 0} title={specs ? `${agent.name} has ${specs} specs in tasks/. Deactivate instead.` : undefined}>
                  <Trash2 /> {specs ? `Has ${specs} specs` : 'Delete'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete {agent.name}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    The agent leaves team.json and its prompt moves to agents/.trash/.
                    {namingTotal > 0 && ` ${cards(namingTotal)} ${namingTotal === 1 ? 'names' : 'name'} ${agent.name} on an Assignee or Reviewer line; they show in the decisions bar until you pick another agent.`}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={remove}>Delete</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={save} disabled={busy || !name.trim() || !role.trim()}>
              {busy && <Loader2 className="animate-spin" />}
              {agent ? 'Save changes' : 'Create agent'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
