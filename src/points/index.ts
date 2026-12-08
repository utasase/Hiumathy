import type { BotModule } from "../core/module.ts";

export const pointsModule: BotModule = {
  name: "points",
  register(_client, context) {
    context.logger.info("Points module registered");
  },
};
