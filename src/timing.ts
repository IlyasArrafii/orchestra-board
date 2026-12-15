/** Times the steps of one request for its log line, for example "folder 2ms, launch 2310ms, total 2315ms". */
export type StepTimer = {
  step<T>(name: string, run: () => Promise<T>): Promise<T>
  summary(): string
}

export function stepTimer(now: () => number = () => performance.now()): StepTimer {
  const start = now()
  const steps: string[] = []
  return {
    async step(name, run) {
      const begun = now()
      try {
        return await run()
      } finally {
        steps.push(`${name} ${Math.round(now() - begun)}ms`)
      }
    },
    summary: () => [...steps, `total ${Math.round(now() - start)}ms`].join(', ')
  }
}
