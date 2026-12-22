import { startBot } from "./core/bot.ts";
import { dataCleanupSetup } from "./core/cleanup.ts";
import { createDiscordClient } from "./core/client.ts";
import { ConfigError, loadConfig } from "./core/config.ts";
import { openDatabase } from "./core/db.ts";
import { createLogger } from "./core/logger.ts";
import type { BotModule } from "./core/module.ts";
import { startScheduler } from "./core/scheduler.ts";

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
  // startBot closes the database on shutdown and on any startup failure.
  const database = openDatabase(config.databaseUrl);
  await startBot({
    config,
    modules: FEATURE_MODULES,
    core: [dataCleanupSetup],
    client,
    database,
    signals: process,
    startScheduler,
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
