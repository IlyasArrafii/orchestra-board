export function windowsCommand(command: string, env?: NodeJS.ProcessEnv): string | null
export function commandSpawn(command: string, args: string[], env?: NodeJS.ProcessEnv): { file: string; args: string[]; verbatim: boolean } | null
