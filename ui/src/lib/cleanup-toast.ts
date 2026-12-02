// A cleanup's toast, from its result: Clean up's is always good, and Stop's is a warning when Orca did not stop every
// run the cleanup waited for. One helper for the Merge section and the card's details, so both read a result the same
// way and neither has to know which action asked for it.
import { toast } from 'sonner'

/** The result of `task.cleanup`, as the cleaner's toast reads it. */
export type CleanupAnswer = { message: string; notStopped?: string[] }

/** Shows a cleanup's message, as a warning while a run it had to stop still runs. */
export function toastCleanupAnswer(answer: CleanupAnswer): void {
  ;(answer.notStopped?.length ? toast.warning : toast.success)(answer.message)
}
