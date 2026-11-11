// The board's own task brief, shared by the worker (CREATING-TASKS.md, New task's template) and the editor
// (New task's fallback when the template request fails), so both offer the same brief. Pure.

/** The brief CREATING-TASKS.md gives agents, and New task's when the team has no templates/task-brief.md. */
export const DEFAULT_BRIEF = `# Task: <short title>

**Priority:** P1 | P2 | P3

## Goal
<One sentence: what must be true when this is done.>

## Context
<The current behaviour, and what the worker needs to know: contracts, files to read.>

Decisions taken:
- <A decision>: <its reason>

## Scope
<The desired behaviour: what the change does, and the interfaces it touches.>

## Out of scope
- <What this task leaves as it is>

## Acceptance criteria
- [ ] <A check anyone can run or see on its own>`

/** A brief as New task shows it: without its title, priority and instruction-comment lines. */
export function templateBody(text: string): string {
  return text
    .replace(/^# Task:.*\n?/m, '')
    .replace(/^\*\*Priority:\*\*.*\n?/m, '')
    .replace(/^<!--[\s\S]*?-->\n?/m, '')
    .replace(/^\n+/, '')
}
