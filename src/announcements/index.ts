import type { BotModule } from "../core/module.ts";

export const announcementsModule: BotModule = {
  name: "announcements",
  register(_client, context) {
    context.logger.info("Announcements module registered");
  },
};
