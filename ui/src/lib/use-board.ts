import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoardItem, BoardSnapshot } from '@protocol'
import { messageOf, request } from './orca'

export type BoardState = {
  snapshot: BoardSnapshot | null
  error: string
  loading: boolean
  loadedAt: number
  load: (force?: boolean) => Promise<void>
}

/** The board from the worker; reloads when the worker posts board.changed. */
export function useBoard(): BoardState {
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadedAt, setLoadedAt] = useState(0)
  const announced = useRef(false)

  const load = useCallback(async (force = false) => {
    setLoading(true)
    try {
      const result = await request('board.load', { force })
      setLoadedAt(result.loadedAt)
      if (result.ok) {
        setSnapshot(result.snapshot)
        setError('')
      } else {
        setError(result.error)
      }
    } catch (failure) {
      setError(messageOf(failure))
      setLoadedAt(Date.now())
    } finally {
      setLoading(false)
      // The file's content is not used. Asking for it tells Orca the editor is up, so ask once the
      // board has drawn, and `orca plugin shot` captures the board rather than "Loading".
      if (!announced.current) {
        announced.current = true
        orca.document?.get().catch(() => undefined)
      }
    }
  }, [])

  useEffect(() => {
    void load(false)
    const subscription = orca.plugin.on('board.changed', () => void load(false))
    const fallback = setTimeout(() => {
      if (!announced.current) {
        announced.current = true
        orca.document?.get().catch(() => undefined)
      }
    }, 3000)
    return () => {
      subscription.dispose()
      clearTimeout(fallback)
    }
  }, [load])

  return { snapshot, error, loading, loadedAt, load }
}

/** What changes on a card when its work moves on; the details reload when it does. */
export function cardSignature(item: BoardItem | null): string {
  if (!item) return ''
  return [item.taskId, item.status, item.workerEnded, item.completedAt, item.specModified, item.review?.lines.length ?? 0, item.reviewer?.key, item.reviewer?.status, item.reviewer?.workerEnded].join('|')
}

export type CardDetail = {
  item: BoardItem | null
  /** The worker answered with no card for this key. */
  missingKey: string | null
  /** Why the details could not load (for example an answer too large for Orca), for the card `key`. */
  error: { key: string; message: string } | null
}

/** One card with its brief, reports, rounds and reviews (board.load leaves those out). */
export function useCardDetail(key: string | null, version: number | string): CardDetail {
  const [item, setItem] = useState<BoardItem | null>(null)
  const [missingKey, setMissingKey] = useState<string | null>(null)
  const [error, setError] = useState<CardDetail['error']>(null)
  useEffect(() => {
    let live = true
    setItem((current) => (current?.key === key ? current : null))
    setMissingKey(null)
    setError(null)
    if (!key) return
    let read = 0
    const load = () => {
      const current = ++read
      request('board.item', { key })
        .then((result) => {
          if (live && current === read) {
            setItem(result.item)
            setMissingKey(result.item ? null : key)
            setError(null)
          }
        })
        .catch((failure) => {
          if (live && current === read) setError({ key, message: messageOf(failure) })
        })
    }
    const subscription = orca.plugin.on('cleanup.finished', (event) => {
      if (event.key === key) load()
    })
    // The runs a recorded cleanup wait held changed: this card's details stop naming a run that ended.
    const runsSubscription = orca.plugin.on('cleanup.runsChanged', (event) => {
      if (event.key === key) load()
    })
    const questionSubscription = orca.plugin.on('question.attentionChanged', (event) => {
      if (event.key === key) load()
    })
    load()
    return () => {
      live = false
      subscription.dispose()
      runsSubscription.dispose()
      questionSubscription.dispose()
    }
  }, [key, version])
  return { item, missingKey, error }
}

/** "5m ago" labels that stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}
