import type { BotModule } from "../core/module.ts";

import { paidMembersSetup } from "./paid_members.ts";

export const registryModule: BotModule = {
  name: "registry",
  register(context) {
    context.logger.info("Registry module registered");
    return paidMembersSetup(context);
  },
};
