/** Ends nonempty text with a period if it lacks a sentence stop. */
export function withSentenceStop(text: string): string {
  return text && !/[.!?]$/.test(text) ? `${text}.` : text
}
