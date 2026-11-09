import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { Agent, BoardPolicy } from '@protocol'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { messageOf, request } from '@/lib/orca'
import { AgentAvatar } from './icons'

/**
 * The same session from a CLI agent: the orchestra-board command (ORCHESTRA.md), either in a new tab or in the
 * session you are typing in. Agents are found by name or ID. Only the new-tab row carries the topic: in a session
 * that is already open the person types the topic after the command themselves.
 */
function CliCommands({ agent, topic }: { agent: Agent; topic: string }) {
  const handle = /^[a-z0-9-]+$/i.test(agent.name) ? agent.name.toLowerCase() : agent.id
  const words = topic.trim() ? ` ${topic.trim().replace(/\s+/g, ' ').replace(/["`$%]/g, '')}` : ''
  const rows = [
    { label: 'In a new tab, from any CLI agent in this repository', text: `orchestra-board agent ${handle}${words} --new` },
    { label: 'In the session you type it in', text: `orchestra-board agent ${handle}` }
  ]
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success('Copied.')
    } catch {
      toast.error('This page cannot copy. Select the text and copy it.')
    }
  }
  return (
    <div className="grid gap-2 border-t pt-3">
      <p className="text-xs font-medium">Or from the command line</p>
      {rows.map((row) => (
        <div key={row.label} className="grid gap-1">
          <span className="text-[11px] text-muted-foreground">{row.label}</span>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs select-all" title={row.text}>
              {row.text}
            </code>
            <Button variant="outline" size="xs" className="h-7" onClick={() => void copy(row.text)} aria-label={`Copy: ${row.text}`}>
              Copy
            </Button>
          </div>
        </div>
      ))}
      <p className="text-[11px] text-muted-foreground">Claude Code knows orchestra-board in this repository; other CLIs read .orca-team/ORCHESTRA.md first. Settings → Board turns the command on or off.</p>
    </div>
  )
}

/**
 * Starts a working session: the chosen agent's CLI in a new Orca terminal, with its prompt. What the
 * session agrees on comes back as tasks through inbox/, and the team's picker chooses a worker for each.
 */
export function SessionDialog({
  open,
  agents,
  teamFolder,
  board,
  jevReady,
  onClose,
  onAddAgent
}: {
  open: boolean
  agents: Agent[]
  teamFolder: string | null
  board: BoardPolicy | undefined
  jevReady: boolean
  onClose: () => void
  onAddAgent: () => void
}) {
  const runnable = agents.filter((agent) => agent.agent && agent.active)
  const [agentId, setAgentId] = useState('')
  const [topic, setTopic] = useState('')

  useEffect(() => {
    if (!open) return
    setAgentId((current) => (runnable.some((agent) => agent.id === current) ? current : runnable[0]?.id ?? ''))
    setTopic('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const chosen = runnable.find((agent) => agent.id === agentId)
  // The dialog closes at once; one toast follows the start, from "Opening" to its result or error.
  // It stays mounted and clickable through its close animation, so a second click must not start again.
  const start = () => {
    if (!open || !chosen) return
    const id = toast.loading(`Opening ${chosen.name}…`)
    onClose()
    request('session.start', { agent: chosen.id, topic }).then(
      (result) => toast.success(result.message, { id }),
      (error: unknown) => toast.error(messageOf(error), { id })
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Start a session</DialogTitle>
          <DialogDescription>Opens an agent in a new terminal to brainstorm and plan with you. The tasks you agree on come to the board, and the team's picker chooses the worker for each one.</DialogDescription>
        </DialogHeader>
        {runnable.length ? (
          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label id="session-agent-label">Agent</Label>
              <Select value={agentId} onValueChange={setAgentId}>
                <SelectTrigger className="w-full" aria-labelledby="session-agent-label">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {runnable.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      <AgentAvatar persona={agent.id} agents={agents} className="size-4 text-[9px]" /> {agent.name}
                      <span className="text-muted-foreground">
                        · {agent.role} · {agent.agent}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {chosen && (
                <p className="text-[11px] text-muted-foreground">
                  Runs {chosen.agent} on its default model{chosen.model ? ` (Orca starts sessions without --model, so ${chosen.model} applies only when ${chosen.name} works a task)` : ''}. {chosen.name} reads its prompt from the team folder.
                </p>
              )}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="session-topic">Topic</Label>
              <Textarea id="session-topic" value={topic} onChange={(event) => setTopic(event.target.value)} className="min-h-[96px]" placeholder="What to work out, for example: plan the billing page" />
              <p className="text-[11px] text-muted-foreground">Optional. Without a topic the agent asks what you are working on.</p>
            </div>
            {board?.picker === 'jev' && !jevReady && <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground">No Jev key yet: new tasks wait in Backlog for you to assign. Settings → Decisions takes the key or sets another picker.</p>}
            {chosen && teamFolder && <CliCommands agent={chosen} topic={topic} />}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">A session needs an active agent with an Agent CLI. Add one in Settings → Agents first.</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {runnable.length ? (
            <Button onClick={start} disabled={!chosen}>
              Start {chosen?.name ?? 'session'}
            </Button>
          ) : (
            <Button
              onClick={() => {
                onClose()
                onAddAgent()
              }}
            >
              Add an agent
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
