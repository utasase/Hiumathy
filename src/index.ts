import { aiModule } from "./ai/index.ts";
import { announcementsModule } from "./announcements/index.ts";
import { startBot } from "./core/bot.ts";
import { createDiscordClient } from "./core/client.ts";
import { ConfigError, loadConfig } from "./core/config.ts";
import { createLogger } from "./core/logger.ts";
import type { BotModule } from "./core/module.ts";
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
  const logger = createLogger("main");
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const client = createDiscordClient();
  await startBot({
    config,
    modules: FEATURE_MODULES,
    client,
    logger,
    signals: process,
  });
}

if (import.meta.main) {
  await main();
}
