import type { BotModule } from "../core/module.ts";

import { setUpSaseKnowledge } from "./knowledge.ts";

export const aiModule: BotModule = {
  name: "ai",
  async register(context) {
    const { jobs } = await setUpSaseKnowledge(context);
    context.logger.info("AI module registered");
    return { jobs };
  },
};
