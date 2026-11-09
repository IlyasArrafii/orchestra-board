import type { Agent, Decision } from '@protocol'
import { personaName, resolveAgentRef, type RenameMap } from '@shared/model'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AgentAvatar } from './icons'

/** Where a suggested agent comes from, said under the picker so the choice stays yours. */
export function suggestionSource(proposed: string | null, agents: Agent[], suggested: string | null, decision: Decision | undefined, renamed: RenameMap = {}): string | null {
  if (!suggested) return null
  if (resolveAgentRef(proposed, agents, renamed)?.id === suggested) return 'named in the task'
  if (decision) return 'from Jev'
  return null
}

/** The active agents with a CLI (the ones the board can start), with the suggestion marked. */
export function AgentSelect({
  agents,
  value,
  onChange,
  suggested,
  source,
  exclude,
  labelledBy,
  disabled,
  size = 'default'
}: {
  agents: Agent[]
  value: string
  onChange: (id: string) => void
  suggested: string | null
  source: string | null
  exclude?: string
  labelledBy: string
  disabled?: boolean
  size?: 'sm' | 'default'
}) {
  const workers = agents.filter((agent) => agent.active && agent.agent && agent.id !== exclude)
  if (!workers.length) return <p className="text-xs text-muted-foreground">No active agent with a CLI to pick. Add or activate one in Settings → Agents.</p>
  return (
    <div className="grid min-w-0 gap-1">
      <Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger size={size} className="w-full min-w-0" aria-labelledby={labelledBy}>
          <SelectValue placeholder="Pick an agent" />
        </SelectTrigger>
        <SelectContent>
          {workers.map((agent) => (
            <SelectItem key={agent.id} value={agent.id}>
              <AgentAvatar persona={agent.id} agents={agents} className="size-4 text-[9px]" /> {agent.name}
              <span className="text-muted-foreground">
                · {agent.role}
                {agent.id === suggested ? ' · suggested' : ''}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-[11px] text-muted-foreground">
        {suggested && suggested !== exclude ? `Suggested: ${personaName(suggested, agents)}${source ? ` (${source})` : ''}.` : 'No suggestion yet: pick who fits.'}
      </p>
    </div>
  )
}
