import type { BotModule } from "../core/module.ts";

export const aiModule: BotModule = {
  name: "ai",
  register(_client, context) {
    context.logger.info("AI module registered");
  },
};
