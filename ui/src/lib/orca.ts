// The frame's `orca` global, typed by the plugin's protocol (declaration merging on 'orca').
import type {} from '@protocol'
import { toJson } from '@shared/json'

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message.replace(/^[\w.-]+ answered [\w.]+ with \w+: /, '') : String(error)
}

const TIMEOUT_MS = 110_000

/**
 * plugin.request with a long timeout: board reads and Jev calls can take a few seconds. The input goes as JSON, since Orca
 * refuses one with an undefined field (toJson).
 */
export const request: typeof orca.plugin.request = ((name: string, input?: unknown) =>
  orca.plugin.request(name as never, toJson(input) as never, { timeoutMs: TIMEOUT_MS } as never)) as typeof orca.plugin.request

export async function readStorage<T>(key: string, fallback: T): Promise<T> {
  try {
    const value = await orca.storage.get(key)
    return value === null || value === undefined ? fallback : (value as T)
  } catch {
    return fallback
  }
}

export function writeStorage(key: string, value: unknown): void {
  orca.storage.set(key, toJson(value) as never).catch(() => undefined)
}
