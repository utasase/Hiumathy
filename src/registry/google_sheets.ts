// Reads a Google Sheet as a service account: signs a JWT, trades it for an access token, then
// calls `values.get`. Built on fetch and WebCrypto, so it needs no Google client library.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const TOKEN_LIFETIME_SECONDS = 3600;
// Every column of the first tab. The paid-member sheet ends at column S.
const RANGE = "A1:ZZ";

export interface ServiceAccount {
  readonly email: string;
  // PKCS#8 PEM, as in the service account's JSON key file.
  readonly privateKey: string;
}

// Carries only what failed and the HTTP status: Google's response bodies are never included.
export class SheetReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetReadError";
  }
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return crypto.subtle.importKey(
    "pkcs8",
    Buffer.from(body, "base64"),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signedAssertion(account: ServiceAccount, now: Date): Promise<string> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const encode = (value: object) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: account.email,
    scope: SHEETS_SCOPE,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
  })}`;
  let key: CryptoKey;
  try {
    key = await importPrivateKey(account.privateKey);
  } catch {
    throw new SheetReadError("the service account's private key could not be read");
  }
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

async function accessToken(account: ServiceAccount, signal: AbortSignal): Promise<string> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await signedAssertion(account, new Date()),
    }).toString(),
    signal,
  });
  if (!response.ok) {
    throw new SheetReadError(`Google sign-in answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== "string") {
    throw new SheetReadError("Google sign-in returned no access token");
  }
  return body.access_token;
}

// Rows of the sheet's first tab. Date cells come back as serial numbers, so their display
// format does not matter.
export async function readSheetRows(
  account: ServiceAccount,
  sheetId: string,
  signal: AbortSignal,
): Promise<unknown[][]> {
  const token = await accessToken(account, signal);
  const url = new URL(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${RANGE}`,
  );
  url.searchParams.set("valueRenderOption", "UNFORMATTED_VALUE");
  url.searchParams.set("dateTimeRenderOption", "SERIAL_NUMBER");
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal });
  if (!response.ok) {
    throw new SheetReadError(`the Sheets API answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as { values?: unknown };
  if (body.values === undefined) {
    return [];
  }
  if (!Array.isArray(body.values) || !body.values.every(Array.isArray)) {
    throw new SheetReadError("the Sheets API returned rows in an unexpected shape");
  }
  return body.values;
}
