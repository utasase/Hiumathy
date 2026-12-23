import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type Client, Collection, Events, SlashCommandBuilder } from "discord.js";

import { registerGuildCommand } from "../src/core/commands.ts";
import { createLogger } from "../src/core/logger.ts";

const GUILD = "100000000000000009";
const command = new SlashCommandBuilder().setName("ping").setDescription("Ping");

function setup() {
  const client = new EventEmitter();
  const errors: string[] = [];
  const logged = Promise.withResolvers<void>();
  const logger = createLogger("commands.test", (level, line) => {
    if (level !== "error") return;
    errors.push(line);
    logged.resolve();
  });
  registerGuildCommand(client as unknown as Client, logger, command);
  return { client, errors, logged: logged.promise };
}

function readyClient(create: (data: unknown, guildId: string) => Promise<unknown>) {
  return {
    guilds: { cache: new Collection([[GUILD, { id: GUILD }]]) },
    application: { commands: { create } },
  };
}

describe("registerGuildCommand", () => {
  test("registers the command for the bot's server when the bot is ready", async () => {
    const { client, errors } = setup();
    const created = Promise.withResolvers<[unknown, string]>();
    const create = mock(async (data: unknown, guildId: string) => {
      created.resolve([data, guildId]);
      return {};
    });

    client.emit(Events.ClientReady, readyClient(create));

    expect(await created.promise).toEqual([command.toJSON(), GUILD]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });

  test("logs an error when the bot is in no server", async () => {
    const { client, errors, logged } = setup();

    client.emit(Events.ClientReady, { guilds: { cache: new Collection() } });

    await logged;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Failed to register the "ping" command: bot is not in a guild');
  });

  test("logs an error when Discord rejects the command", async () => {
    const { client, errors, logged } = setup();

    client.emit(
      Events.ClientReady,
      readyClient(async () => {
        throw new Error("Missing Access");
      }),
    );

    await logged;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Failed to register the "ping" command');
    expect(errors[0]).toContain("Missing Access");
  });
});
