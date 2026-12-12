import type { BotModule } from "../core/module.ts";

export const aiModule: BotModule = {
  name: "ai",
  register({ logger }) {
    logger.info("AI module registered");
  },
};
