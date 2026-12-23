import { afterAll, beforeAll, beforeEach, describe, expect, type Mock, mock, test } from "bun:test";
import { type ChatInputCommandInteraction, DiscordAPIError } from "discord.js";

import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import { actionLog, registryLinks } from "../src/core/schema.ts";

import { registryModule } from "../src/registry/index.ts";
import { findLink, linkAccount } from "../src/registry/links.ts";
import {
  handleRegistryCommand,
  registryCommand,
  type UnlinkContext,
} from "../src/registry/unlink.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const OFFICER_ROLE = "100000000000000001";
const PAID_ROLE = "100000000000000030";
const LOG_CHANNEL = "100000000000000003";
const OFFICER = "200000000000000003";
const MEMBER = "200000000000000001";

describe("the /registry command", () => {
  test("is hidden from non-officers by default and has an unlink subcommand", () => {
    const json = registryCommand.toJSON();
    expect(json.name).toBe("registry");
    expect(json.default_member_permissions).toBe("0");
    expect(json.options?.map((option) => option.name)).toEqual(["unlink"]);
  });
});

describe.skipIf(!hasTestDatabase)("/registry unlink (real Postgres)", () => {
  let database: TestDatabase;
  let posted: unknown[];
  let removeRole: Mock<(id: string) => Promise<void>>;
  let memberHasRole: boolean;
  let fetchError: Error | undefined;
  let logs: string[];

  function context(): UnlinkContext {
    return {
      db: database.db,
      logger: createLogger("unlink.test", (_level, line) => logs.push(line)),
      officerRoleId: OFFICER_ROLE,
      paidMemberRoleId: PAID_ROLE,
      actionLogChannelId: LOG_CHANNEL,
    };
  }

  function command(userId: string, roles: string[]) {
    const logChannel = {
      id: LOG_CHANNEL,
      isSendable: () => true,
      send: async (payload: unknown) => {
        posted.push(payload);
        return {};
      },
    };
    return {
      commandName: "registry",
      user: { id: userId },
      member: { roles },
      options: {
        getUser: () => ({ id: MEMBER }),
      },
      client: { channels: { fetch: async () => logChannel } },
      guild: {
        members: {
          fetch: async () => {
            if (fetchError) {
              throw fetchError;
            }
            return {
              roles: {
                remove: removeRole,
                cache: { has: (id: string) => memberHasRole && id === PAID_ROLE },
              },
            };
          },
        },
      },
      deferReply: mock(async (_payload: unknown) => {}),
      editReply: mock(async (_payload: unknown) => {}),
    };
  }

  async function run(userId: string, roles: string[]) {
    const fake = command(userId, roles);
    await handleRegistryCommand(fake as unknown as ChatInputCommandInteraction, context());
    return fake.editReply.mock.calls.at(-1)?.[0];
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    await database.db.delete(registryLinks);
    await database.db.delete(actionLog);
    posted = [];
    removeRole = mock(async () => {});
    memberHasRole = false;
    fetchError = undefined;
    logs = [];
  });

  test("an officer unlinks a member: link and paid-member role removed, and logged", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());
    memberHasRole = true;

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `Unlinked <@${MEMBER}>. They can run /register again.`,
    });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
    expect(removeRole).toHaveBeenCalledWith(PAID_ROLE);
    expect(posted).toEqual([
      {
        content: `<@${OFFICER}> unlinked <@${MEMBER}> from the registry.`,
        allowedMentions: { parse: [] },
      },
    ]);
    const logged = await database.db
      .select({
        actorId: actionLog.actorId,
        action: actionLog.action,
        targetId: actionLog.targetId,
      })
      .from(actionLog);
    expect(logged).toEqual([{ actorId: OFFICER, action: "registry.unlink", targetId: MEMBER }]);
  });

  test("a role that can't be removed after unlinking is named in the reply", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());
    memberHasRole = true;
    removeRole.mockImplementation(async () => {
      throw new Error("Missing Permissions");
    });

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `Unlinked <@${MEMBER}>, but I couldn't remove the paid-member role; remove it by hand.`,
    });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
  });

  test("unlinking a member without the paid-member role leaves their roles alone", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `Unlinked <@${MEMBER}>. They can run /register again.`,
    });
    expect(removeRole).not.toHaveBeenCalled();
  });

  test("a member who left the server is unlinked and can register again", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());
    fetchError = new DiscordAPIError(
      { code: 10007, message: "Unknown Member" },
      10007,
      404,
      "GET",
      "/guilds/members",
      {},
    );

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `Unlinked <@${MEMBER}>. They can run /register again.`,
    });
  });

  test("a member Discord couldn't look up is unlinked, and the role is named in the reply", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());
    fetchError = new DiscordAPIError(
      { code: 0, message: "Service Unavailable" },
      0,
      503,
      "GET",
      "/guilds/members",
      {},
    );

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `Unlinked <@${MEMBER}>, but I couldn't remove the paid-member role; remove it by hand.`,
    });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
  });

  test("someone without the officers role is refused and nothing changes", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());

    expect(await run(MEMBER, [])).toEqual({ content: "Only officers can unlink members." });
    expect(await findLink(database.db, MEMBER)).toBeDefined();
    expect(removeRole).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  test("someone not registered whose role couldn't be checked is named in the reply", async () => {
    fetchError = new DiscordAPIError(
      { code: 0, message: "Service Unavailable" },
      0,
      503,
      "GET",
      "/guilds/members",
      {},
    );

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `<@${MEMBER}> isn't registered, but I couldn't check or remove the paid-member role; remove it by hand if they have it.`,
    });
    expect(posted).toEqual([]);
  });

  test("unlinking someone who isn't registered says so and logs nothing", async () => {
    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `<@${MEMBER}> isn't registered.`,
    });
    expect(posted).toEqual([]);
    expect(await database.db.select().from(actionLog)).toEqual([]);
  });

  test("a member with the paid-member role but no link loses the role, and it is logged", async () => {
    memberHasRole = true;

    expect(await run(OFFICER, [OFFICER_ROLE])).toEqual({
      content: `<@${MEMBER}> wasn't registered, but had the paid-member role. I removed it.`,
    });
    expect(removeRole).toHaveBeenCalledWith(PAID_ROLE);
    expect(posted).toEqual([
      {
        content: `<@${OFFICER}> removed the paid-member role from <@${MEMBER}>, who wasn't registered.`,
        allowedMentions: { parse: [] },
      },
    ]);
    const logged = await database.db
      .select({
        actorId: actionLog.actorId,
        action: actionLog.action,
        targetId: actionLog.targetId,
      })
      .from(actionLog);
    expect(logged).toEqual([
      { actorId: OFFICER, action: "registry.role_removed", targetId: MEMBER },
    ]);
  });

  test("a failed first reply is caught and logged, not left unhandled", async () => {
    const fake = command(OFFICER, [OFFICER_ROLE]);
    fake.deferReply.mockImplementation(async () => {
      throw new Error("Unknown interaction");
    });

    await handleRegistryCommand(fake as unknown as ChatInputCommandInteraction, context());

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"error":"Error"');
  });

  test("works with only PAID_MEMBER_ROLE_ID set, without the email or sheet settings", async () => {
    await linkAccount(database.db, MEMBER, "fake-email-hash", new Date());
    const listeners: ((interaction: unknown) => void)[] = [];
    const client = {
      on: (_event: string, listener: (interaction: unknown) => void) => listeners.push(listener),
      once: () => {},
    };
    const config = loadConfig({
      HIUMATHY_TOKEN: "fake-token",
      DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
      LLM_BASE_URL: "https://api.example.com/v1",
      LLM_MODEL: "test-model",
      OFFICERS_ROLE_ID: OFFICER_ROLE,
      MEMBERS_ROLE_ID: "100000000000000002",
      ACTION_LOG_CHANNEL_ID: LOG_CHANNEL,
      ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
      ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
      SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
      SASE_FORMS_CHANNEL_ID: "100000000000000008",
      HOUSE_ROLE_IDS: "pokemon:100000000000000010",
      PAID_MEMBER_ROLE_ID: PAID_ROLE,
    });
    await registryModule.register({
      client: client as never,
      config,
      db: database.db,
      logger: createLogger("registry", () => {}),
    });

    const fake = { ...command(OFFICER, [OFFICER_ROLE]), isChatInputCommand: () => true };
    for (const listener of listeners) {
      listener(fake);
    }
    // The handler runs in the background; wait for its reply.
    for (let wait = 0; wait < 100 && fake.editReply.mock.calls.length === 0; wait++) {
      await Bun.sleep(10);
    }

    expect(fake.editReply.mock.calls.at(-1)?.[0]).toEqual({
      content: `Unlinked <@${MEMBER}>. They can run /register again.`,
    });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
  });
});
