const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const BEARER = "Bearer ";
const TOKEN = /^((?:[0-9a-f]{2})+)\|([0-9a-f]{128})\|([0-9a-f]{64})$/i;
const ED25519 = { name: "Ed25519" };

/**
 * Verifies the access token of a request and returns the sync chain ID, which
 * is the chain's Ed25519 public key in hex. The token is
 * base64url("timestamp|signature|publicKey") with every part in hex, where the
 * signature covers the decimal timestamp in milliseconds.
 */
export async function authenticate(request: Request): Promise<string | null> {
  const header = request.headers.get("Authorization");
  if (!header?.startsWith(BEARER)) return null;
  let token: string;
  try {
    token = atob(header.slice(BEARER.length).replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  const match = TOKEN.exec(token);
  if (!match) return null;

  const timestamp = fromHex(match[1]!);
  const signature = fromHex(match[2]!);
  const publicKey = fromHex(match[3]!);
  // A low-order public key accepts a signature whose scalar is zero for any
  // message, so nobody needs its private key. An honest signature never has one.
  if (signature.subarray(32).every((byte) => byte === 0)) return null;
  const time = new TextDecoder().decode(timestamp);
  if (!/^\d+$/.test(time) || Math.abs(Date.now() - Number(time)) > TOKEN_LIFETIME_MS) return null;
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, ED25519, false, ["verify"]);
    if (!(await crypto.subtle.verify(ED25519, key, signature, timestamp))) return null;
  } catch {
    return null; // Not a valid public key.
  }
  return match[3]!.toLowerCase();
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
