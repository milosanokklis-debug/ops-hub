export class HubError extends Error {
  constructor(readonly status: number, readonly error: string, readonly detail: string) { super(`${status} ${error}: ${detail}`); }
}
type Fetch = typeof fetch;
export interface DeviceClientOptions { baseUrl: string; deviceId: string; privateKey: CryptoKey | string; fetch?: Fetch }
export interface PersonClientOptions { baseUrl: string; headers?: Record<string, string>; fetch?: Fetch }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function deviceClient(_o: DeviceClientOptions): any { throw new Error("not implemented"); }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function personClient(_o: PersonClientOptions): any { throw new Error("not implemented"); }
export async function health(_baseUrl: string, _f?: Fetch): Promise<boolean> { throw new Error("not implemented"); }
