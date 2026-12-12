import type { BotModule } from "../core/module.ts";

export const pointsModule: BotModule = {
  name: "points",
  register({ logger }) {
    logger.info("Points module registered");
  },
};
