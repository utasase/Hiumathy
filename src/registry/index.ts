import type { BotModule } from "../core/module.ts";

export const registryModule: BotModule = {
  name: "registry",
  register(_client, context) {
    context.logger.info("Registry module registered");
  },
};
