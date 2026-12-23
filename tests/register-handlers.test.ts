import { afterAll, beforeAll, beforeEach, describe, expect, type Mock, mock, test } from "bun:test";
import type { ChatInputCommandInteraction } from "discord.js";

import { type Database, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import { actionLog, paidMembers, registryLinks } from "../src/core/schema.ts";

import { HELP_BUTTON_PREFIX, START_BUTTON_PREFIX } from "../src/registry/interactions.ts";
import { importHashKey } from "../src/registry/keyed_hash.ts";
import { linkAccount } from "../src/registry/links.ts";
import { hashMemberId } from "../src/registry/paid_members.ts";
import {
  handleRegisterCommand,
  type RegisterContext,
  registerCommand,
} from "../src/registry/register_handlers.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const HASH_KEY = "test-hash-key-that-is-at-least-32-characters";
const MEMBER = "200000000000000001";
const PAID_ROLE = "100000000000000030";
const MEMBERS_ROLE = "100000000000000002";
const PAID_EMAIL = "alex.example@mavs.uta.edu";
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
  let logs: string[];
  let member: {
    roles: {
      add: Mock<(id: string) => Promise<void>>;
      remove: Mock<(id: string) => Promise<void>>;
    };
  };

  function context(db: Database = database.db): RegisterContext {
    return {
      db,
      logger: createLogger("register.test", (_level, line) => logs.push(line)),
      paidMemberRoleId: PAID_ROLE,
    };
  }

  // A fake interaction from `userId` with `roles`, recording what the bot answers.
  function interaction(userId: string, roles: string[] = [MEMBERS_ROLE]) {
    const fake = {
      user: { id: userId },
      member: { roles },
      commandName: "register",
      deferred: false,
      replied: false,
      guild: { members: { fetch: async () => member } },
      reply: mock(async (_payload: unknown) => {
        fake.replied = true;
      }),
      deferReply: mock(async (_payload: unknown) => {
        fake.deferred = true;
      }),
      editReply: mock(async (_payload: unknown) => {}),
    };
    return fake;
  }

  type Fake = ReturnType<typeof interaction>;

  function lastReply(fake: Fake): Payload {
    return (fake.editReply.mock.calls.at(-1)?.[0] ?? fake.reply.mock.calls.at(-1)?.[0]) as Payload;
  }

  async function runCommand(userId = MEMBER, roles?: string[], db?: Database): Promise<Fake> {
    const fake = interaction(userId, roles);
    await handleRegisterCommand(fake as unknown as ChatInputCommandInteraction, context(db));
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

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    for (const table of [registryLinks, actionLog, paidMembers]) {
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
    logs = [];
    member = { roles: { add: mock(async () => {}), remove: mock(async () => {}) } };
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
});
