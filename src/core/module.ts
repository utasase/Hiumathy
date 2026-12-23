import type { AnySelectMenuInteraction, ButtonInteraction, Client } from "discord.js";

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
}

export type ButtonHandler = (interaction: ButtonInteraction) => Promise<unknown>;
export type MenuHandler = (interaction: AnySelectMenuInteraction) => Promise<unknown>;

export interface ModuleSetup {
  // Handlers for this module's scheduled jobs, by job kind.
  readonly jobs?: Readonly<Record<string, JobHandler>>;
  // Handlers for this module's buttons and select menus, by customId prefix: the first two parts
  // with their colons, e.g. "quota:approve:" for "quota:approve:1234". The rest of the customId is
  // the database row the handler reads, so buttons keep working after a restart.
  readonly buttons?: Readonly<Record<string, ButtonHandler>>;
  readonly menus?: Readonly<Record<string, MenuHandler>>;
}

// What `register` gives back: nothing, or the module's setup.
type Registered = ModuleSetup | undefined;

// Setup the bot always runs, whichever modules are enabled, e.g. the data cleanup.
export type CoreSetup<TClient = Client> = (
  context: BotContext<TClient>,
) => Registered | Promise<Registered>;

export interface BotModule<TClient = Client> {
  readonly name: ModuleName;
  register(context: BotContext<TClient>): Registered | Promise<Registered>;
}
