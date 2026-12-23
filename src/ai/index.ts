import { Events } from "discord.js";

import type { BotModule } from "../core/module.ts";

import { registerAiCommands } from "./command.ts";
import { handleHiumathyCommand } from "./switch.ts";

export const aiModule: BotModule = {
  name: "ai",
  register({ client, config, db, logger }) {
    client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      void handleHiumathyCommand(
        interaction,
        config.roles.officers,
        db,
        logger,
        config.channels.actionLog,
      ).catch((error: unknown) => {
        logger.error("Failed to handle /hiumathy", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    client.once(Events.ClientReady, (readyClient) => {
      const guildId = readyClient.guilds.cache.first()?.id;
      if (!guildId) {
        logger.error("Failed to register AI commands: bot is not in a guild");
        return;
      }
      registerAiCommands(readyClient, guildId).catch((error: unknown) => {
        logger.error("Failed to register AI commands", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    logger.info("AI module registered");
  },
};
