import type { BotModule } from "../core/module.ts";

export const meetingsModule: BotModule = {
  name: "meetings",
  register(_client, context) {
    context.logger.info("Meetings module registered");
  },
};
