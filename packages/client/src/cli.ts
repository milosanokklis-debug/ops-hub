export interface Io { env: Record<string, string | undefined>; stdout: (s: string) => void; stderr: (s: string) => void; fetch?: typeof fetch }
export async function run(_argv: string[], _io: Io): Promise<number> { return 99; }
