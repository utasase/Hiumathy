import type { BotModule } from "../core/module.ts";

export const meetingsModule: BotModule = {
  name: "meetings",
  register({ logger }) {
    logger.info("Meetings module registered");
  },
};
