import { useRef, useState } from 'react'
import { Download, Loader2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import type { TeamExport, TeamState } from '@protocol'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { messageOf, request } from '@/lib/orca'

type Preview = { data: unknown; agents: Array<{ id: string; name: string; exists: boolean }>; teams: Array<{ id: string; name: string; exists: boolean }> }

/**
 * Export the team (agents, teams, prompts and decision rules) as one JSON file, or import one: agents and teams
 * with a new ID are added, ones whose ID exists are updated, and nothing is deleted.
 */
export function TeamTransfer({ state, onState }: { state: TeamState; onState: (state: TeamState) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [copyText, setCopyText] = useState<string | null>(null)

  const exportTeam = async () => {
    setBusy('export')
    try {
      const data = JSON.stringify(await request('team.export'), null, 2)
      if (orca.files) {
        const result = await orca.files.saveAs({ suggestedName: 'orchestra-team.json', mimeType: 'application/json', data })
        if (result.status === 'saved') toast.success('Team exported.')
      } else {
        setCopyText(data)
      }
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  const readFile = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as Partial<TeamExport>
      const agents = (Array.isArray(data.agents) ? data.agents : []).map((agent) => ({ id: String(agent.id ?? ''), name: String(agent.name ?? agent.id ?? '?'), exists: state.config.agents.some((entry) => entry.id === agent.id) }))
      const teams = (Array.isArray(data.teams) ? data.teams : []).map((team) => ({ id: String(team.id ?? ''), name: String(team.name ?? team.id ?? '?'), exists: state.config.teams.some((entry) => entry.id === team.id) }))
      if (!agents.length && !teams.length) throw new Error('The file has no agents and no teams.')
      setPreview({ data, agents, teams })
    } catch (error) {
      toast.error(error instanceof SyntaxError ? 'That file is not valid JSON.' : messageOf(error))
    }
  }

  const importTeam = async () => {
    if (!preview) return
    setBusy('import')
    try {
      const result = await request('team.import', { data: preview.data as never })
      onState(result.state)
      toast.success(result.message)
      setPreview(null)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/json,.json"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void readFile(file)
        }}
      />
      <Button variant="outline" onClick={() => input.current?.click()} disabled={busy !== null}>
        <Upload aria-hidden="true" /> Import JSON
      </Button>
      <Button variant="outline" onClick={exportTeam} disabled={busy !== null || (!state.config.agents.length && !state.config.teams.length)}>
        {busy === 'export' ? <Loader2 className="animate-spin" /> : <Download aria-hidden="true" />} Export JSON
      </Button>

      <Dialog open={preview !== null} onOpenChange={(open) => !open && busy === null && setPreview(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Import this team?</DialogTitle>
            <DialogDescription>New IDs are added and existing IDs are updated, prompts included. Nothing on this team is deleted.</DialogDescription>
          </DialogHeader>
          {preview && (
            <div className="grid max-h-72 gap-3 overflow-y-auto text-[13px]">
              {preview.teams.length > 0 && <PreviewList title="Teams" rows={preview.teams} />}
              {preview.agents.length > 0 && <PreviewList title="Agents" rows={preview.agents} />}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreview(null)} disabled={busy !== null}>
              Cancel
            </Button>
            <Button onClick={importTeam} disabled={busy !== null}>
              {busy === 'import' && <Loader2 className="animate-spin" />}
              Import
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={copyText !== null} onOpenChange={(open) => !open && setCopyText(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Team JSON</DialogTitle>
            <DialogDescription>This Orca cannot open a save dialog here. Copy the JSON and save it as a .json file.</DialogDescription>
          </DialogHeader>
          <Textarea readOnly value={copyText ?? ''} className="min-h-[320px] font-mono text-xs" aria-label="Team JSON" onFocus={(event) => event.target.select()} />
          <DialogFooter>
            <Button onClick={() => setCopyText(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function PreviewList({ title, rows }: { title: string; rows: Array<{ id: string; name: string; exists: boolean }> }) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-muted-foreground">{title}</p>
      <ul className="divide-y rounded-md border">
        {rows.map((row) => (
          <li key={row.id || row.name} className="flex items-center justify-between gap-3 px-3 py-1.5">
            <span className="min-w-0 truncate">
              {row.name} <span className="font-mono text-[11px] text-muted-foreground">{row.id}</span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{row.exists ? 'updates the existing one' : 'new'}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
