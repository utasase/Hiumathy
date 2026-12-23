import { type Client, Events, type RESTPostAPIApplicationCommandsJSONBody } from "discord.js";

import type { Logger } from "./logger.ts";

export interface GuildCommand {
  readonly name: string;
  toJSON(): RESTPostAPIApplicationCommandsJSONBody;
}

// The bot serves one server, so commands register there and appear at once.
export function registerGuildCommand(client: Client, logger: Logger, command: GuildCommand): void {
  const failure = `Failed to register the "${command.name}" command`;
  client.once(Events.ClientReady, (readyClient) => {
    const guildId = readyClient.guilds.cache.first()?.id;
    if (!guildId) {
      logger.error(`${failure}: bot is not in a guild`);
      return;
    }
    readyClient.application.commands.create(command.toJSON(), guildId).catch((error: unknown) => {
      logger.error(failure, { error: error instanceof Error ? error.message : String(error) });
    });
  });
}
