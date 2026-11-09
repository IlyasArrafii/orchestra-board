import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import type { FolderSuggestion } from '@protocol'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { messageOf, request } from '@/lib/orca'
import { cn } from '@/lib/utils'

const OTHER = '__other'

/**
 * Picks the team folder from the board itself: the .orca-team folders of Orca's workspaces (existing teams
 * first), or any full path. Saving writes the plugin's Team folder setting, so Orca's Settings page is optional.
 */
export function TeamFolderPicker({ current, onSaved, onCancel }: { current: string | null; onSaved: (folder: string) => void; onCancel?: () => void }) {
  const [suggestions, setSuggestions] = useState<FolderSuggestion[] | null>(null)
  const [choice, setChoice] = useState('')
  const [other, setOther] = useState(current ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    request('board.setup')
      .then((info) => {
        if (!live) return
        setSuggestions(info.suggestions)
        const known = info.suggestions.find((entry) => entry.path === current)
        setChoice(known ? known.path : current ? OTHER : info.suggestions[0]?.path ?? OTHER)
      })
      .catch(() => {
        if (!live) return
        setSuggestions([])
        setChoice(OTHER)
      })
    return () => {
      live = false
    }
  }, [current])

  const path = choice === OTHER ? other.trim() : choice
  const save = async () => {
    setBusy(true)
    setError('')
    try {
      const { teamFolder } = await request('board.setTeamFolder', { path })
      toast.success(`Team folder: ${teamFolder}`)
      onSaved(teamFolder)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (path && !busy) void save()
      }}
    >
      <fieldset className="divide-y overflow-hidden rounded-lg border" disabled={busy}>
        <legend className="sr-only">Team folder</legend>
        {suggestions === null && <p className="px-4 py-3 text-xs text-muted-foreground">Looking for team folders in your Orca workspaces…</p>}
        {suggestions?.map((entry) => (
          <label key={entry.path} className={cn('flex cursor-pointer items-start gap-3 px-4 py-3 hover:bg-accent/50', choice === entry.path && 'bg-accent/40')}>
            <input type="radio" name="team-folder" value={entry.path} checked={choice === entry.path} onChange={() => setChoice(entry.path)} className="mt-1 accent-status-progress" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium">
                {entry.workspace}
                {entry.branch && entry.branch !== entry.workspace && <span className="text-xs font-normal text-muted-foreground">{entry.branch}</span>}
              </span>
              <span className="block truncate font-mono text-[11px] text-muted-foreground" title={entry.path}>
                {entry.path}
              </span>
            </span>
            {entry.hasTeam ? (
              <Badge variant="secondary" className="rounded-full bg-status-done/15 font-normal text-status-done">
                Has a team
              </Badge>
            ) : (
              entry.focused && (
                <Badge variant="outline" className="rounded-full font-normal text-muted-foreground">
                  Current workspace
                </Badge>
              )
            )}
          </label>
        ))}
        <label className={cn('flex cursor-pointer items-start gap-3 px-4 py-3 hover:bg-accent/50', choice === OTHER && 'bg-accent/40')}>
          <input type="radio" name="team-folder" value={OTHER} checked={choice === OTHER} onChange={() => setChoice(OTHER)} className="mt-1 accent-status-progress" />
          <span className="grid min-w-0 flex-1 gap-1.5">
            <span className="text-[13px] font-medium">{suggestions?.length ? 'Another folder' : 'Folder'}</span>
            <Input
              value={other}
              onFocus={() => setChoice(OTHER)}
              onChange={(event) => {
                setOther(event.target.value)
                setChoice(OTHER)
              }}
              placeholder="C:\path\to\repo\.orca-team"
              aria-label="Team folder, full path"
              className="h-8 font-mono text-xs"
              spellCheck={false}
            />
          </span>
        </label>
      </fieldset>
      <p className="text-[11px] text-muted-foreground">A folder that does not exist yet is created. Agents work in the folder that contains it, so put it at the root of their repository.</p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !path || path === current}>
          {busy && <Loader2 className="animate-spin" />}
          Use this folder
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  )
}
