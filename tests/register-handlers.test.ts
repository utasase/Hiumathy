import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
} from "discord.js";

import { type Database, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import {
  actionLog,
  codeEmailsToAddress,
  paidMembers,
  registrationDays,
  registryLinks,
  verificationCodes,
} from "../src/core/schema.ts";

import {
  CODE_BUTTON_PREFIX,
  HELP_BUTTON_PREFIX,
  START_BUTTON_PREFIX,
} from "../src/registry/interactions.ts";
import { importHashKey } from "../src/registry/keyed_hash.ts";
import { linkAccount } from "../src/registry/links.ts";
import { hashMemberId } from "../src/registry/paid_members.ts";
import {
  handleCodeForm,
  handleEmailForm,
  handleEnterCodeButton,
  handleRegisterCommand,
  handleStartButton,
  type RegisterContext,
  registerCommand,
} from "../src/registry/register_handlers.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const HASH_KEY = "test-hash-key-that-is-at-least-32-characters";
const MEMBER = "200000000000000001";
const OTHER_ACCOUNT = "200000000000000002";
const PAID_ROLE = "100000000000000030";
const MEMBERS_ROLE = "100000000000000002";
const LOG_CHANNEL = "100000000000000003";
const PAID_EMAIL = "alex.example@mavs.uta.edu";
const UNPAID_EMAIL = "blair.example@mavs.uta.edu";
const SOMETHING_WENT_WRONG = "Something went wrong. Try again, or press Get help.";

interface Payload {
  readonly content?: string;
  readonly components?: readonly {
    toJSON(): { components: { custom_id: string; label: string }[] };
  }[];
}

// The buttons on a reply, as customId and label.
function buttonsOf(payload: unknown): { customId: string; label: string }[] {
  return ((payload as Payload).components ?? []).flatMap((row) =>
    row.toJSON().components.map((button) => ({ customId: button.custom_id, label: button.label })),
  );
}

describe("the /register command", () => {
  test("explains who should register", () => {
    expect(registerCommand.toJSON().description).toBe(
      "SASE paid members: register to get the paid-member role and count for houses and points.",
    );
  });
});

describe.skipIf(!hasTestDatabase)("/register in Discord (real Postgres)", () => {
  let database: TestDatabase;
  let fetchSpy: Mock<typeof fetch>;
  let emails: string[];
  let posted: unknown[];
  let logs: string[];
  let member: {
    roles: {
      add: Mock<(id: string) => Promise<void>>;
      remove: Mock<(id: string) => Promise<void>>;
    };
    setNickname: Mock<(name: string) => Promise<void>>;
  };

  function context(db: Database = database.db): RegisterContext {
    return {
      db,
      logger: createLogger("register.test", (_level, line) => logs.push(line)),
      settings: {
        hashKey: HASH_KEY,
        schoolYear: "2026-27",
        email: { apiKey: "fake-brevo-key", senderAddress: "bot@example.org" },
        contact: "Email: sase@example.org",
      },
      paidMemberRoleId: PAID_ROLE,
      actionLogChannelId: LOG_CHANNEL,
    };
  }

  // A fake interaction from `userId` with `roles`, recording what the bot answers.
  function interaction(
    userId: string,
    customId = "",
    fields: Record<string, string> = {},
    roles: string[] = [MEMBERS_ROLE],
  ) {
    const logChannel = {
      id: LOG_CHANNEL,
      isSendable: () => true,
      send: async (payload: unknown) => {
        posted.push(payload);
        return {};
      },
    };
    const fake = {
      user: { id: userId },
      member: { roles },
      customId,
      commandName: "register",
      deferred: false,
      replied: false,
      client: {
        channels: { fetch: async (id: string) => (id === LOG_CHANNEL ? logChannel : null) },
      },
      guild: { members: { fetch: async () => member } },
      fields: { getTextInputValue: (name: string) => fields[name] ?? "" },
      reply: mock(async (_payload: unknown) => {
        fake.replied = true;
      }),
      deferReply: mock(async (_payload: unknown) => {
        fake.deferred = true;
      }),
      editReply: mock(async (_payload: unknown) => {}),
      showModal: mock(async (_modal: unknown) => {}),
    };
    return fake;
  }

  type Fake = ReturnType<typeof interaction>;

  function lastReply(fake: Fake): Payload {
    return (fake.editReply.mock.calls.at(-1)?.[0] ?? fake.reply.mock.calls.at(-1)?.[0]) as Payload;
  }

  function shownModal(fake: Fake): unknown {
    const modal = fake.showModal.mock.calls[0]?.[0] as { toJSON(): unknown } | undefined;
    if (!modal) {
      throw new Error("no form was shown");
    }
    return modal.toJSON();
  }

  async function runCommand(userId = MEMBER, roles?: string[], db?: Database): Promise<Fake> {
    const fake = interaction(userId, "", {}, roles);
    await handleRegisterCommand(fake as unknown as ChatInputCommandInteraction, context(db));
    return fake;
  }

  async function submitEmail(email: string, userId = MEMBER): Promise<Fake> {
    const fake = interaction(userId, `registry:email-form:${userId}`, { email });
    await handleEmailForm(fake as unknown as ModalSubmitInteraction, context());
    return fake;
  }

  async function submitCode(code: string, userId = MEMBER): Promise<Fake> {
    const fake = interaction(userId, `registry:code-form:${userId}`, { code });
    await handleCodeForm(fake as unknown as ModalSubmitInteraction, context());
    return fake;
  }

  async function paidHash(): Promise<string> {
    return hashMemberId(await importHashKey(HASH_KEY), { email: PAID_EMAIL });
  }

  async function linkLapsed(): Promise<void> {
    await linkAccount(
      database.db,
      MEMBER,
      "fake-lapsed-email-hash",
      new Date("2025-10-19T14:00:00.000Z"),
    );
  }

  function sentCode(): string {
    const code = /\b(\d{6})\b/.exec(emails.at(-1) ?? "")?.[1];
    if (!code) {
      throw new Error("no code in the latest email");
    }
    return code;
  }

  function wrongCode(): string {
    return sentCode() === "000000" ? "111111" : "000000";
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    for (const table of [
      verificationCodes,
      registrationDays,
      codeEmailsToAddress,
      registryLinks,
      actionLog,
      paidMembers,
    ]) {
      await database.db.delete(table);
    }
    await database.db.insert(paidMembers).values({
      schoolYear: "2026-27",
      emailHash: await paidHash(),
      mavIdHash: null,
      name: "Alex Example",
      membership: "year",
      paidOn: "2026-09-15",
      // Covers any day these tests run on.
      coversFrom: "2000-01-01",
      coversUntil: "2999-12-31",
    });
    emails = [];
    posted = [];
    logs = [];
    member = {
      roles: { add: mock(async () => {}), remove: mock(async () => {}) },
      setNickname: mock(async () => {}),
    };
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      emails.push(JSON.parse(String(init?.body)).textContent);
      return Response.json({}, { status: 201 });
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("/register explains itself and offers Register and Get help", async () => {
    const reply = lastReply(await runCommand());

    expect(reply.content).toContain(
      "SASE paid members: register to get the paid-member role and count for houses and points.",
    );
    expect(buttonsOf(reply)).toEqual([
      { customId: `${START_BUTTON_PREFIX}${MEMBER}`, label: "Register" },
      { customId: `${HELP_BUTTON_PREFIX}${MEMBER}`, label: "Get help" },
    ]);
  });

  test("/register from a registered member with the role shows that they are registered", async () => {
    await linkAccount(database.db, MEMBER, await paidHash(), new Date("2026-10-19T14:00:00.000Z"));
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE, PAID_ROLE]);

    expect(lastReply(fake).content).toBe(
      "You're registered as a SASE paid member (since 2026-10-19).",
    );
    expect(buttonsOf(lastReply(fake))).toEqual([]);
    expect(member.roles.add).not.toHaveBeenCalled();
  });

  test("/register gives the paid-member role back to a registered member without it", async () => {
    await linkAccount(database.db, MEMBER, await paidHash(), new Date("2026-10-19T14:00:00.000Z"));
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE]);

    expect(member.roles.add).toHaveBeenCalledWith(PAID_ROLE);
    expect(lastReply(fake).content).toBe(
      "You're registered as a SASE paid member (since 2026-10-19). I gave you the paid-member role again.",
    );
  });

  test("a role that can't be given back sends the member to Get help", async () => {
    await linkAccount(database.db, MEMBER, await paidHash(), new Date("2026-10-19T14:00:00.000Z"));
    member.roles.add.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE]);

    expect(lastReply(fake).content).toBe(
      "You're registered, but I couldn't give you the paid-member role. Press Get help.",
    );
    expect(buttonsOf(lastReply(fake)).map((button) => button.label)).toEqual(["Get help"]);
  });

  test("/register tells a member whose membership lapsed, and gives no role", async () => {
    await linkLapsed();
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE]);

    expect(lastReply(fake).content).toBe(
      "Your SASE membership isn't active this school year, so you don't have the paid-member " +
        "role. Register again once you've paid.",
    );
    expect(buttonsOf(lastReply(fake)).map((button) => button.label)).toEqual([
      "Register",
      "Get help",
    ]);
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
  });

  test("/register removes the paid-member role from a lapsed member, and logs it", async () => {
    await linkLapsed();
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE, PAID_ROLE]);

    expect(member.roles.remove).toHaveBeenCalledWith(PAID_ROLE);
    expect(lastReply(fake).content).toBe(
      "Your SASE membership isn't active this school year, so I removed the paid-member role. " +
        "Register again once you've paid.",
    );
    const logged = await database.db
      .select({
        actorId: actionLog.actorId,
        action: actionLog.action,
        targetId: actionLog.targetId,
      })
      .from(actionLog);
    expect(logged).toEqual([
      { actorId: MEMBER, action: "registry.lapsed_role_removed", targetId: MEMBER },
    ]);
  });

  test("/register removes the paid-member role from a member whose link was deleted", async () => {
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE, PAID_ROLE]);

    expect(member.roles.remove).toHaveBeenCalledWith(PAID_ROLE);
    expect(lastReply(fake).content).toBe(
      "Your SASE membership isn't active this school year, so I removed the paid-member role. " +
        "Register again once you've paid.",
    );
  });

  test("a lapsed member's role that can't be removed points them to Get help", async () => {
    await linkLapsed();
    member.roles.remove.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE, PAID_ROLE]);

    expect(lastReply(fake).content).toBe(
      "Your SASE membership isn't active this school year, but I couldn't remove the " +
        "paid-member role. Press Get help.",
    );
    expect(buttonsOf(lastReply(fake)).map((button) => button.label)).toEqual(["Get help"]);
  });

  test("an error after the reply was deferred leaves a clear message, not a stuck reply", async () => {
    const broken = {} as Database;
    const fake = await runCommand(MEMBER, [MEMBERS_ROLE], broken);

    expect(fake.deferReply).toHaveBeenCalled();
    expect(lastReply(fake).content).toBe(SOMETHING_WENT_WRONG);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"error":"TypeError"');
  });

  test("Register opens a private form asking for the email", async () => {
    const fake = interaction(MEMBER, `${START_BUTTON_PREFIX}${MEMBER}`);
    await handleStartButton(fake as unknown as ButtonInteraction, context());

    expect(shownModal(fake)).toMatchObject({
      custom_id: `registry:email-form:${MEMBER}`,
      components: [
        { components: [{ custom_id: "email", label: "Email you paid SASE dues with" }] },
      ],
    });
  });

  test("paid and unpaid emails get the same reply in Discord", async () => {
    const paid = lastReply(await submitEmail(PAID_EMAIL, MEMBER));
    const unpaid = lastReply(await submitEmail(UNPAID_EMAIL, OTHER_ACCOUNT));

    expect(paid.content).toBe("Check your email, then press Enter code.");
    expect(unpaid.content).toBe(paid.content);
    expect(buttonsOf(paid)).toEqual([
      { customId: `${CODE_BUTTON_PREFIX}${MEMBER}`, label: "Enter code" },
      { customId: `${HELP_BUTTON_PREFIX}${MEMBER}`, label: "Get help" },
    ]);
    expect(buttonsOf(unpaid).map((button) => button.label)).toEqual(["Enter code", "Get help"]);
    expect(posted).toEqual([]);
  });

  test("something that isn't an email address is told so", async () => {
    expect(lastReply(await submitEmail("alex")).content).toBe(
      "That doesn't look like an email address. Use the email you paid SASE dues with.",
    );
  });

  test("Enter code opens a form for the 6-digit code", async () => {
    const fake = interaction(MEMBER, `${CODE_BUTTON_PREFIX}${MEMBER}`);
    await handleEnterCodeButton(fake as unknown as ButtonInteraction, context());

    expect(shownModal(fake)).toMatchObject({
      custom_id: `registry:code-form:${MEMBER}`,
      components: [{ components: [{ custom_id: "code", min_length: 6, max_length: 6 }] }],
    });
  });

  test("the right code gives the paid-member role and sets the nickname", async () => {
    await submitEmail(PAID_EMAIL);
    const fake = await submitCode(sentCode());

    expect(member.roles.add).toHaveBeenCalledTimes(1);
    expect(member.roles.add).toHaveBeenCalledWith(PAID_ROLE);
    expect(member.setNickname).toHaveBeenCalledWith("Alex");
    expect(lastReply(fake).content).toBe(
      "You're registered! You now have the SASE paid-member role.",
    );
  });

  test("a role that can't be given after the code sends the member to Get help", async () => {
    member.roles.add.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });
    await submitEmail(PAID_EMAIL);
    const fake = await submitCode(sentCode());

    expect(lastReply(fake).content).toBe(
      "You're registered, but I couldn't give you the paid-member role. Press Get help.",
    );
  });

  test("a wrong code says how many tries are left", async () => {
    await submitEmail(PAID_EMAIL);
    const fake = await submitCode(wrongCode());

    expect(lastReply(fake).content).toBe("That code isn't right, 4 tries left.");
    expect(member.roles.add).not.toHaveBeenCalled();
  });

  test("the fifth wrong code tells the member what to do and posts to the action log", async () => {
    await submitEmail(PAID_EMAIL);
    const wrong = wrongCode();
    let fake = await submitCode(wrong);
    for (let attempt = 0; attempt < 4; attempt++) {
      fake = await submitCode(wrong);
    }

    expect(lastReply(fake).content).toBe(
      "Too many wrong codes. Run /register to get a new code, or press Get help to reach an officer.",
    );
    expect(posted).toEqual([
      { content: `<@${MEMBER}> entered 5 wrong /register codes.`, allowedMentions: { parse: [] } },
    ]);
  });

  test("a duplicate account is refused and flagged to officers", async () => {
    await submitEmail(PAID_EMAIL, OTHER_ACCOUNT);
    await submitCode(sentCode(), OTHER_ACCOUNT);
    member.roles.add.mockClear();

    await submitEmail(PAID_EMAIL, MEMBER);
    const fake = await submitCode(sentCode(), MEMBER);

    expect(lastReply(fake).content).toBe(
      "That email is already registered to another Discord account. An officer has been told.",
    );
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(posted).toEqual([
      {
        content: `<@${MEMBER}> verified an email already registered to <@${OTHER_ACCOUNT}>.`,
        allowedMentions: { parse: [] },
      },
    ]);
  });

  test("the first code email over the daily limit is posted to the action log", async () => {
    for (let send = 0; send < 5; send++) {
      await submitEmail(PAID_EMAIL);
    }
    const fake = await submitEmail(PAID_EMAIL);

    expect(lastReply(fake).content).toBe(
      "That's the most codes that can be sent today. Press Get help to reach an officer, or " +
        "try again tomorrow.",
    );
    expect(posted).toEqual([
      {
        content: `<@${MEMBER}> reached the daily limit of /register code emails.`,
        allowedMentions: { parse: [] },
      },
    ]);
  });

  test("a button or form made for someone else is refused", async () => {
    const button = interaction(OTHER_ACCOUNT, `${START_BUTTON_PREFIX}${MEMBER}`);
    await handleStartButton(button as unknown as ButtonInteraction, context());
    const form = interaction(OTHER_ACCOUNT, `registry:email-form:${MEMBER}`, { email: PAID_EMAIL });
    await handleEmailForm(form as unknown as ModalSubmitInteraction, context());

    for (const fake of [button, form]) {
      expect(lastReply(fake).content).toBe(
        "This button isn't for you. Run /register to start your own.",
      );
    }
    expect(button.showModal).not.toHaveBeenCalled();
    expect(emails).toEqual([]);
  });

  test("no raw email or code appears in the logs", async () => {
    fetchSpy.mockImplementation((async (_input: string | URL | Request): Promise<Response> => {
      throw new Error(`could not send to ${PAID_EMAIL}`);
    }) as typeof fetch);
    const fake = await submitEmail(PAID_EMAIL);

    expect(lastReply(fake).content).toBe("Couldn't send the email. Try again in a few minutes.");
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain("alex.example");
  });
});
