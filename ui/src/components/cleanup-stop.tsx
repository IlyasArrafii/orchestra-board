import { Loader2 } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'

/**
 * Stop, behind its confirmation: it ends each run the cleanup waits for, and lists them by name.
 */
export function CleanupStop({ runs, size, disabled, stopping, onStop }: {
  /** The runs Stop ends, as the card names them. */
  runs: string[]
  size: 'xs' | 'sm'
  disabled: boolean
  stopping: boolean
  onStop: () => void
}) {
  const one = runs.length === 1
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size={size} disabled={disabled}>
          {stopping && <Loader2 className="animate-spin" />} Stop
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[85vh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{one ? 'Stop this run?' : 'Stop these runs?'}</AlertDialogTitle>
          <AlertDialogDescription>
            Anything {one ? 'this run has' : 'these runs have'} not written yet is lost. Cleanup runs automatically once {one ? 'the run has' : 'the runs have'} ended.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="list-disc pl-5 text-sm [overflow-wrap:anywhere]">
          {runs.map((run, index) => <li key={index}>{run}</li>)}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onStop}>Stop</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
