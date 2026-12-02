// The sentence punctuation of the board's messages: a "." after a text that lacks a final stop, so the next sentence
// does not run into it. The worker uses it, and so does the shared model, whose texts the panel shows too. Pure, so it
// is tested in Node.

/**
 * Ends nonempty text with a period if it lacks a sentence stop. "…" ends a text where a reader sees it too, so a text
 * clipped with it counts as ended and gets no second stop.
 */
export function withSentenceStop(text: string): string {
  return text && !/[.!?…]$/.test(text) ? `${text}.` : text
}

/** Names in a sentence: "a", "a and b", "a, b and c". */
export const joinAnd = (parts: string[]): string => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? ''))
