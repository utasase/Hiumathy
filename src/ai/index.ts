import { Events } from "discord.js";

import { registerGuildCommand } from "../core/commands.ts";
import { errorType } from "../core/logger.ts";
import type { BotModule } from "../core/module.ts";

import { hiumathyCommand } from "./command.ts";
import { setUpSaseKnowledge } from "./knowledge.ts";
import { handleHiumathyCommand } from "./switch.ts";

export const aiModule: BotModule = {
  name: "ai",
  async register(context) {
    const { client, config, db, logger } = context;
    client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      void handleHiumathyCommand(interaction, {
        officerRoleId: config.roles.officers,
        actionLogChannelId: config.channels.actionLog,
        db,
        logger,
      }).catch((error: unknown) => {
        logger.error("Failed to handle /hiumathy", { error: errorType(error) });
      });
    });

    registerGuildCommand(client, logger, hiumathyCommand);

    const { jobs } = await setUpSaseKnowledge(context);
    logger.info("AI module registered");
    return { jobs };
  },
};
