// Sends plain-text email through Brevo's API with fetch, for /register codes (#19).

import type { EmailConfig } from "../core/config.ts";

const SEND_URL = "https://api.brevo.com/v3/smtp/email";
const SEND_TIMEOUT_MS = 10_000;

export interface Email {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

// Carries only what failed and the HTTP status: the address and Brevo's reply are never included.
export class EmailSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailSendError";
  }
}

export async function sendEmail(settings: EmailConfig, email: Email): Promise<void> {
  let response: Response;
  try {
    response = await fetch(SEND_URL, {
      method: "POST",
      headers: {
        "api-key": settings.apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: { email: settings.senderAddress },
        to: [{ email: email.to }],
        subject: email.subject,
        textContent: email.text,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    // A timeout lands here too.
    throw new EmailSendError("Brevo could not be reached");
  }
  if (!response.ok) {
    throw new EmailSendError(`Brevo answered HTTP ${response.status}`);
  }
}
