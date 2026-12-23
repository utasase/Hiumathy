import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";

import { EmailSendError, sendEmail } from "../src/registry/email_sender.ts";

const SETTINGS = { apiKey: "fake-brevo-key", senderAddress: "bot@example.org" };
const MESSAGE = {
  to: "student@example.edu",
  subject: "Your code",
  text: "Your code is 123456.",
};

describe("email sender", () => {
  let fetchSpy: Mock<typeof fetch>;
  let requests: { url: string; init: RequestInit | undefined }[];
  let reply: () => Response;

  beforeEach(() => {
    requests = [];
    reply = () => Response.json({ messageId: "<fake@brevo>" }, { status: 201 });
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push({ url: String(input), init });
      return reply();
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("sends one plain-text email through Brevo from the sender address", async () => {
    await sendEmail(SETTINGS, MESSAGE);

    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(request?.init?.method).toBe("POST");
    expect(request?.init?.headers).toEqual({
      "api-key": "fake-brevo-key",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(JSON.parse(String(request?.init?.body))).toEqual({
      sender: { email: "bot@example.org" },
      to: [{ email: "student@example.edu" }],
      subject: "Your code",
      textContent: "Your code is 123456.",
    });
  });

  test("a refused send names only the HTTP status", async () => {
    reply = () => Response.json({ message: "student@example.edu is invalid" }, { status: 400 });

    const error = await sendEmail(SETTINGS, MESSAGE).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).toBe("Brevo answered HTTP 400");
  });

  test("a network failure says only that Brevo could not be reached", async () => {
    fetchSpy.mockImplementation((async (_input: string | URL | Request): Promise<Response> => {
      throw new Error("connect failed for student@example.edu");
    }) as typeof fetch);

    const error = await sendEmail(SETTINGS, MESSAGE).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).toBe("Brevo could not be reached");
  });

  test("a send that takes over 10 seconds is given up as not reached", async () => {
    let timeout = 0;
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeout = ms;
      return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    });
    // Never answers; rejects only once its signal aborts.
    fetchSpy.mockImplementation(
      ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
          }
          signal?.addEventListener("abort", () => reject(signal.reason));
        })) as typeof fetch,
    );

    const error = await sendEmail(SETTINGS, MESSAGE).catch((err: unknown) => err);
    timeoutSpy.mockRestore();

    expect(timeout).toBe(10_000);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).toBe("Brevo could not be reached");
  });
});
