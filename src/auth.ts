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
  if (hasLowOrder(publicKey)) return null;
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

const FIELD_PRIME = 2n ** 255n - 19n;

/**
 * Tells whether a public key is one of the eight points of low order. For such
 * a key, signatures can be made up without a private key, so it must not open
 * a chain. A key derived from a sync code never is one.
 *
 * The points are told by their y coordinate: 1 and -1 (order 1 and 2), 0
 * (order 4), and the roots of 121665 y^4 - 243332 y^2 + 121666, which are the
 * points whose double has y = 0 (order 8).
 */
function hasLowOrder(publicKey: Uint8Array): boolean {
  let y = 0n;
  // Little-endian; the highest bit is the sign of x.
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(publicKey[i]! & (i === 31 ? 0x7f : 0xff));
  y %= FIELD_PRIME;
  const y2 = (y * y) % FIELD_PRIME;
  return y === 0n || y2 === 1n || (121665n * y2 * y2 - 243332n * y2 + 121666n) % FIELD_PRIME === 0n;
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
