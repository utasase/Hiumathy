import type { BotModule } from "../core/module.ts";

export const announcementsModule: BotModule = {
  name: "announcements",
  register({ logger }) {
    logger.info("Announcements module registered");
  },
};
