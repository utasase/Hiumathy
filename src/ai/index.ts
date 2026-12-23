import { Events } from "discord.js";

import { registerGuildCommand } from "../core/commands.ts";
import type { BotModule } from "../core/module.ts";

import { hiumathyCommand } from "./command.ts";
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

    registerGuildCommand(client, logger, hiumathyCommand);

    logger.info("AI module registered");
  },
};
