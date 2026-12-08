import type { Client } from "discord.js";
import type { BotConfig, ModuleName } from "./config.ts";
import type { Logger } from "./logger.ts";

export interface BotContext {
  readonly config: BotConfig;
  readonly logger: Logger;
}

export interface BotModule<TClient = Client> {
  readonly name: ModuleName;
  register(client: TClient, context: BotContext): void | Promise<void>;
  teardown?(): void | Promise<void>;
}
