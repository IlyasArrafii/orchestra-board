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

export function CleanupStop({ runs, size, disabled, stopping, onStop }: {
  runs: string[]
  size: 'xs' | 'sm'
  disabled: boolean
  stopping: boolean
  onStop: () => void
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size={size} disabled={disabled}>
          {stopping && <Loader2 className="animate-spin" />} Stop
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[85vh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>Stop the lead’s {runs.length === 1 ? 'run' : 'runs'}?</AlertDialogTitle>
          <AlertDialogDescription>Anything the lead has not written yet will be lost. Cleanup runs automatically once the runs have ended.</AlertDialogDescription>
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
