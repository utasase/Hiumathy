import type { Client } from "discord.js";

import type { BotConfig, ModuleName } from "./config.ts";
import type { Database } from "./db.ts";
import type { Logger } from "./logger.ts";
import type { JobHandler } from "./scheduler.ts";

export interface BotContext<TClient = Client> {
  readonly client: TClient;
  readonly config: BotConfig;
  // The shared database. Features query through this and never open their own connection.
  readonly db: Database;
  readonly logger: Logger;
  // Sets the handler for scheduled jobs of this kind. Throws if called after `register` returns.
  handleJobs(kind: string, handler: JobHandler): void;
}

export interface BotModule<TClient = Client> {
  readonly name: ModuleName;
  register(context: BotContext<TClient>): void | Promise<void>;
}
