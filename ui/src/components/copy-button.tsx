// A small button that copies a text: a card ID, a branch name, the command that answers a question.
import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { messageOf } from '@/lib/orca'

/** Copies text, through the async clipboard when the frame may use it, else a selected textarea beside `button`. */
async function copyText(text: string, button: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    // Orca's plugin frame denies clipboard-write; the selection copy below works on a click.
  }
  // The textarea sits next to the button, inside the modal: its focus trap would pull focus back from one
  // under document.body, and the copy would then find nothing selected.
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  area.tabIndex = -1
  Object.assign(area.style, { position: 'absolute', top: '0', left: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' })
  ;(button.parentElement ?? button).appendChild(area)
  let copied = false
  try {
    area.focus({ preventScroll: true })
    area.select()
    copied = document.execCommand('copy')
  } finally {
    area.remove()
    button.focus({ preventScroll: true })
  }
  if (!copied) throw new Error('The clipboard is not available here.')
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className="size-6 shrink-0 text-muted-foreground"
      aria-label={label}
      title={label}
      onClick={(event) =>
        copyText(text, event.currentTarget).then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          },
          (error) => toast.error(messageOf(error))
        )
      }
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </Button>
  )
}
