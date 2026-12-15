import { Bot, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatusIcon } from './icons'

/**
 * The board before it has agents or cards: what to do first, and where the team is saved. The dashed
 * ring is the board's own "not started" mark.
 */
export function EmptyTeam({ folder, onAgents, onTeams }: { folder: string | null; onAgents: () => void; onTeams: () => void }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center px-4 py-10">
        <StatusIcon column="Backlog" className="size-6" />
        <h1 className="mt-4 text-lg font-semibold">This board has no agents yet</h1>
        <p className="mt-1.5 text-[13px] text-muted-foreground">
          A card starts the agent it is assigned to. Add your agents in Settings: a name and role, the CLI and model Orca runs it with, and its prompt. Teams are optional; they give several agents a shared prompt.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button onClick={onAgents}>
            <Bot aria-hidden="true" /> Add agents
          </Button>
          <Button variant="outline" onClick={onTeams}>
            <Users aria-hidden="true" /> Add a team
          </Button>
        </div>
        <p className="mt-6 border-t pt-4 text-[11px] text-muted-foreground">
          {folder ? (
            <>
              Saved in <code className="font-mono break-all">{folder}</code>. Settings → Board can move it.
            </>
          ) : (
            'Saved in .orca-team in the workspace you have open, created with the first agent. Settings → Board can pick another folder.'
          )}
        </p>
      </div>
    </div>
  )
}
