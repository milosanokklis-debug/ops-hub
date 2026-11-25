export async function sha256Hex(_body: string | Uint8Array): Promise<string> { throw new Error("not implemented"); }
export async function canonicalString(_m: string, _p: string, _t: number | string, _b: string | Uint8Array): Promise<string> { throw new Error("not implemented"); }
export async function generateDeviceKeys(): Promise<{ publicKey: string; privateKey: string }> { throw new Error("not implemented"); }
export async function importPrivateKey(_b64: string): Promise<CryptoKey> { throw new Error("not implemented"); }
export interface SignOptions { deviceId: string; privateKey: CryptoKey; method: string; path: string; body?: string; timestamp?: number }
export async function signRequest(_o: SignOptions): Promise<Record<string, string>> { throw new Error("not implemented"); }
export async function verifySignature(_pub: string, _sig: string, _msg: string): Promise<boolean> { throw new Error("not implemented"); }
