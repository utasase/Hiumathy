import type { Client } from "discord.js";

import type { BotConfig, ModuleName } from "./config.ts";
import type { Logger } from "./logger.ts";

export interface BotContext<TClient = Client> {
  readonly client: TClient;
  readonly config: BotConfig;
  readonly logger: Logger;
}

export interface BotModule<TClient = Client> {
  readonly name: ModuleName;
  register(context: BotContext<TClient>): void | Promise<void>;
}
