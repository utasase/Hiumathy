import type { BotModule } from "../core/module.ts";

export const registryModule: BotModule = {
  name: "registry",
  register({ logger }) {
    logger.info("Registry module registered");
  },
};
