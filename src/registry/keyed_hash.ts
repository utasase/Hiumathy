// HMAC-SHA-256 with the MEMBER_HASH_KEY, hex-encoded: how emails, MavIDs and one-time codes are
// stored. Callers prefix the value with its kind so two kinds never hash alike.

// Import once and reuse the key when hashing many values, e.g. a whole sheet.
export function importHashKey(hashKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(hashKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function keyedHash(key: CryptoKey, value: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Buffer.from(signature).toString("hex");
}
