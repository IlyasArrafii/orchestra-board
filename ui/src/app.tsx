import { useEffect, useMemo, useState } from 'react'
import { ListOrdered, MessagesSquare, Plus, RefreshCw, Search, Settings, SquareKanban } from 'lucide-react'
import { toast } from 'sonner'
import type { BoardItem, Bot, Column, JevStatus, Verdict } from '@protocol'
import { boardCards, isEmptyTeam, ownerOf, personaName, personasOf, planMove, relativeTime, taskItems, type Point } from '@shared/model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { BoardView } from '@/components/board-view'
import { DecisionsBar } from '@/components/decisions-bar'
import { DetailDialog } from '@/components/detail-dialog'
import { EmptyTeam } from '@/components/empty-team'
import { FlowView } from '@/components/flow-view'
import { AgentAvatar, PriorityIcon } from '@/components/icons'
import { MoveDialog, type PendingMove } from '@/components/move-dialog'
import { NewTaskDialog } from '@/components/new-task-dialog'
import { SessionDialog } from '@/components/session-dialog'
import { StartNextDialog } from '@/components/start-next-dialog'
import { SettingsView, type SettingsTab } from '@/components/settings/settings-view'
import { messageOf, readStorage, request, writeStorage } from '@/lib/orca'
import { cardSignature, useBoard, useCardDetail, useNow } from '@/lib/use-board'
import { cn } from '@/lib/utils'

type View = 'board' | 'flow' | 'settings'
type Prefs = { view: View; persona: string; priority: string; showAllDone: boolean; settingsTab: SettingsTab }
const DEFAULT_PREFS: Prefs = { view: 'board', persona: 'all', priority: 'all', showAllDone: false, settingsTab: 'agents' }

function usePrefs(): [Prefs, (patch: Partial<Prefs>) => void, boolean] {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    readStorage<Partial<Prefs>>('ui', {}).then((saved) => {
      setPrefs({ ...DEFAULT_PREFS, ...saved, view: saved.view === 'flow' || saved.view === 'settings' ? saved.view : 'board' })
      setReady(true)
    })
  }, [])
  const update = (patch: Partial<Prefs>) =>
    setPrefs((current) => {
      const next = { ...current, ...patch }
      writeStorage('ui', next)
      return next
    })
  return [prefs, update, ready]
}

export function App() {
  const board = useBoard()
  const now = useNow()
  const [prefs, setPrefs] = usePrefs()
  const [query, setQuery] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  /** The review that opens inside the selected task's details, when a review was asked for. */
  const [reviewKey, setReviewKey] = useState<string | null>(null)
  /** Shows a card's details, or none; the review to open goes with the card, so it never outlives it. */
  const showCard = (key: string | null, review: string | null = null) => {
    setSelectedKey(key)
    setReviewKey(review)
  }
  const [detailVersion, setDetailVersion] = useState(0)
  const [pending, setPending] = useState<PendingMove | null>(null)
  const [creating, setCreating] = useState(false)
  const [sessionOpen, setSessionOpen] = useState(false)
  const [startingNext, setStartingNext] = useState(false)
  const [positions, setPositions] = useState<Record<string, Point>>({})
  const [jev, setJev] = useState<JevStatus | null>(null)
  const [bots, setBots] = useState<Bot[]>([])
  const snapshot = board.snapshot
  const folder = snapshot?.teamFolder ?? null
  /** No agents and no cards yet: the board and Flow point to Settings instead of empty columns. */
  const emptyTeam = snapshot ? isEmptyTeam(snapshot) : false
  const openSettings = (settingsTab: SettingsTab) => setPrefs({ view: 'settings', settingsTab })

  useEffect(() => {
    readStorage<Record<string, Point>>('flowPositions', {}).then(setPositions)
    request('jev.status').then(setJev).catch(() => undefined)
    request('bots.detect', {}).then((result) => setBots(result.bots)).catch(() => undefined)
    const subscription = orca.plugin.on('jev.changed', (status) => setJev(status))
    // What the board did on its own: tasks from inbox/, a task whose dependencies are Done.
    const notices = orca.plugin.on('board.notice', (event) => (event.tone === 'warning' ? toast.warning : toast.success)(event.message, { duration: 12_000 }))
    return () => {
      subscription.dispose()
      notices.dispose()
    }
  }, [])

  const savePositions = (next: Record<string, Point>) => {
    setPositions(next)
    writeStorage('flowPositions', next)
  }

  // One card per task: a review opens inside its task, so the views, the counts and the filters see tasks only.
  const personas = useMemo(() => (snapshot ? personasOf(taskItems(snapshot.items, snapshot.renamed), snapshot.agents) : []), [snapshot])
  // A saved assignee who owns no task card (say, one who only reviewed) would blank the board: show everyone.
  const persona = snapshot && prefs.persona !== 'all' && !personas.includes(prefs.persona) ? 'all' : prefs.persona
  const { cards: items, foundBy } = useMemo(
    () => (snapshot ? boardCards(snapshot.items, { persona, priority: prefs.priority, query }, snapshot.renamed) : { cards: [], foundBy: {} }),
    [snapshot, persona, prefs.priority, query]
  )
  const snapshotItem = snapshot?.items.find((item) => item.key === selectedKey) ?? null
  // For a card outside the load, only board.item can tell whether a refreshed board still has it.
  const detailRevision = snapshotItem ? cardSignature(snapshotItem) : board.loadedAt
  const { item: loadedDetail, missingKey, error } = useCardDetail(selectedKey, `${detailVersion}|${detailRevision}`)
  const detail = loadedDetail?.key === selectedKey ? loadedDetail : null
  const detailError = error?.key === selectedKey ? error.message : null
  const selected = snapshotItem ?? detail

  useEffect(() => {
    if (selectedKey && missingKey === selectedKey) showCard(null)
  }, [selectedKey, missingKey])

  /** Opens a card; a review whose task is on the board opens inside that task's details. */
  const openCard = (key: string) => {
    const target = snapshot?.items.find((item) => item.key === key)
    const owner = target && snapshot ? ownerOf(target, snapshot.items, snapshot.renamed) : null
    showCard(owner ? owner.key : key, owner ? key : null)
  }
  /** A card the search found by one of its reviews opens on that review. */
  const openFound = (key: string) => openCard(foundBy[key] ?? key)
  const closeCard = () => showCard(null)

  const requestMove = (item: BoardItem, to: Column, note?: string, verdict?: Verdict) => {
    const plan = planMove(item, to)
    if (plan.action === 'refuse') {
      toast.error(plan.reason)
      return
    }
    setPending({ item, to, plan, note, verdict })
  }

  const confirmMove = async ({ verdict, note, agent }: { verdict?: 'Merged' | 'Approved' | 'Closed'; note: string; agent?: string }) => {
    if (!pending) return
    try {
      const result = await request('task.move', { key: pending.item.key, to: pending.to, verdict, note, agent })
      toast.success(result.message)
      setPending(null)
      setDetailVersion((value) => value + 1)
      await board.load(false)
    } catch (error) {
      toast.error(messageOf(error))
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <div className="mr-1 flex items-center gap-2">
          <SquareKanban className="size-4 text-status-progress" />
          <span className="text-[13px] font-semibold">Orchestra Board</span>
          {folder && (
            <span className="hidden text-xs text-muted-foreground 2xl:inline" title={folder}>
              {folder.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}
            </span>
          )}
        </div>
        <div className="flex rounded-md border p-0.5" role="tablist" aria-label="View">
          {(['board', 'flow'] as const).map((view) => (
            <Button key={view} role="tab" aria-selected={prefs.view === view} variant={prefs.view === view ? 'secondary' : 'ghost'} size="xs" className="h-7 px-3 capitalize" onClick={() => setPrefs({ view })}>
              {view}
            </Button>
          ))}
        </div>
        {prefs.view !== 'settings' && !emptyTeam && (
          <>
            <Select value={persona} onValueChange={(persona) => setPrefs({ persona })}>
              <SelectTrigger size="sm" className="w-40" aria-label="Filter by assignee">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All assignees</SelectItem>
                {personas.map((persona) => (
                  <SelectItem key={persona} value={persona}>
                    <AgentAvatar persona={persona} agents={snapshot?.agents ?? []} className="size-4 text-[9px]" />
                    {personaName(persona, snapshot?.agents ?? [])}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={prefs.priority} onValueChange={(priority) => setPrefs({ priority })}>
              <SelectTrigger size="sm" className="w-36" aria-label="Filter by priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All priorities</SelectItem>
                {(['P1', 'P2', 'P3', '-'] as const).map((priority) => (
                  <SelectItem key={priority} value={priority}>
                    <PriorityIcon priority={priority} /> {priority === '-' ? 'No priority' : priority}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search title, task ID, run…" className="h-8 w-56 pl-8 text-xs" aria-label="Search cards" />
            </div>
          </>
        )}
        <span className="flex-1" />
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {board.loading ? 'Refreshing…' : board.loadedAt ? `Updated ${relativeTime(board.loadedAt, now)}` : ''}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="outline" onClick={() => setSessionOpen(true)} disabled={!snapshot} aria-label="Start session">
              <MessagesSquare aria-hidden="true" />
              <span className="hidden xl:inline">Start session</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Brainstorm with an agent; the tasks you agree on come to the board</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="outline" onClick={() => setStartingNext(true)} disabled={!snapshot || emptyTeam} aria-label="Start next">
              <ListOrdered aria-hidden="true" />
              <span className="hidden lg:inline">Start next…</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>The cards that can start now, in queue order: tick several and start them together</TooltipContent>
        </Tooltip>
        <Button size="sm" onClick={() => setCreating(true)} disabled={!snapshot}>
          <Plus /> New task
        </Button>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" size="icon-sm" aria-label="Refresh" onClick={() => board.load(true)} disabled={board.loading}>
              <RefreshCw className={cn(board.loading && 'animate-spin')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Refresh now</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant={prefs.view === 'settings' ? 'secondary' : 'outline'} size="icon-sm" aria-label="Settings" onClick={() => setPrefs({ view: prefs.view === 'settings' ? 'board' : 'settings' })}>
              <Settings />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Settings</TooltipContent>
        </Tooltip>
      </header>
      {board.error && (
        <div role="alert" className="mx-4 mt-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm whitespace-pre-wrap">
          The board failed to load: {board.error}
          {snapshot ? '\nShowing the last board that loaded.' : ''}
        </div>
      )}
      {snapshot && prefs.view !== 'settings' && <DecisionsBar snapshot={snapshot} onChanged={() => board.load(true)} onOpen={openCard} />}
      <main className="relative min-h-0 flex-1">
        {prefs.view === 'settings' ? (
          <SettingsView
            key={folder ?? 'no-folder'}
            tab={prefs.settingsTab}
            onTab={(settingsTab) => setPrefs({ settingsTab })}
            folder={folder}
            onTeamChanged={() => board.load(true)}
            onFolderChanged={() => board.load(true)}
            onResetLayout={() => savePositions({})}
          />
        ) : emptyTeam ? (
          <EmptyTeam folder={folder} onAgents={() => openSettings('agents')} onTeams={() => openSettings('teams')} />
        ) : !snapshot ? (
          <div className="grid h-full place-items-center text-sm text-muted-foreground">{board.error ? 'No board yet.' : 'Loading the board…'}</div>
        ) : prefs.view === 'flow' ? (
          <FlowView items={items} snapshot={snapshot} now={now} selectedKey={selectedKey} positions={positions} onPositions={savePositions} onOpen={openFound} />
        ) : (
          <BoardView items={items} snapshot={snapshot} now={now} selectedKey={selectedKey} filtered={persona !== 'all' || prefs.priority !== 'all' || Boolean(query.trim())} showAllDone={prefs.showAllDone} onShowAllDone={(showAllDone) => setPrefs({ showAllDone })} onOpen={openFound} onMove={requestMove} />
        )}
      </main>
      {snapshot && selected && (
        <DetailDialog
          key={`${selected.key}|${reviewKey ?? ''}`}
          item={selected}
          reviewKey={reviewKey}
          detail={detail}
          detailError={detailError}
          snapshot={snapshot}
          jevConfigured={Boolean(jev?.configured)}
          bots={bots}
          now={now}
          onClose={closeCard}
          onOpen={openCard}
          onMove={requestMove}
          onChanged={async (nextKey) => {
            await board.load(true)
            if (nextKey) showCard(nextKey)
            setDetailVersion((value) => value + 1)
          }}
        />
      )}
      {selectedKey && !selected && missingKey !== selectedKey && (
        <Dialog open onOpenChange={(open) => !open && closeCard()}>
          <DialogContent>
            <DialogTitle>{snapshot?.omittedDoneLinks?.titles[selectedKey] ?? 'Card details'}</DialogTitle>
            <DialogDescription role={detailError ? 'alert' : 'status'}>{detailError ?? 'Loading card details…'}</DialogDescription>
          </DialogContent>
        </Dialog>
      )}
      <MoveDialog pending={pending} agents={snapshot?.agents ?? []} renamed={snapshot?.renamed ?? {}} decision={pending ? snapshot?.decisions[pending.item.key] : undefined} board={snapshot?.board} onCancel={() => setPending(null)} onConfirm={confirmMove} />
      <StartNextDialog
        open={startingNext}
        snapshot={snapshot}
        onClose={() => setStartingNext(false)}
        onOpen={(key) => {
          setStartingNext(false)
          openCard(key)
        }}
        onChanged={() => {
          setDetailVersion((value) => value + 1)
          void board.load(false)
        }}
      />
      <SessionDialog open={sessionOpen} agents={snapshot?.agents ?? []} teamFolder={folder} board={snapshot?.board} jevReady={Boolean(jev?.configured)} onClose={() => setSessionOpen(false)} onAddAgent={() => openSettings('agents')} />
      <NewTaskDialog
        open={creating}
        agents={snapshot?.agents ?? []}
        bots={bots}
        items={snapshot?.items ?? []}
        board={snapshot?.board}
        jevReady={Boolean(jev?.configured)}
        onClose={() => setCreating(false)}
        onCreated={async (key) => {
          setCreating(false)
          await board.load(true)
          showCard(key)
        }}
      />
    </div>
  )
}
