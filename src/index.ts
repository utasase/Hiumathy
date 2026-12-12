import { startBot } from "./core/bot.ts";
import { createDiscordClient } from "./core/client.ts";
import { ConfigError, loadConfig } from "./core/config.ts";
import { createLogger } from "./core/logger.ts";
import type { BotModule } from "./core/module.ts";

import { aiModule } from "./ai/index.ts";
import { announcementsModule } from "./announcements/index.ts";
import { meetingsModule } from "./meetings/index.ts";
import { pointsModule } from "./points/index.ts";
import { registryModule } from "./registry/index.ts";

export const FEATURE_MODULES: readonly BotModule[] = [
  aiModule,
  registryModule,
  pointsModule,
  announcementsModule,
  meetingsModule,
];

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const client = createDiscordClient();
  await startBot({
    config,
    modules: FEATURE_MODULES,
    client,
    signals: process,
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    if (err instanceof ConfigError) {
      createLogger("main").error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
