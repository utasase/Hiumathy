import { Events } from "discord.js";
import type { BotConfig, ModuleName } from "./config.ts";
import { createLogger, type LogWriter } from "./logger.ts";
import type { BotModule } from "./module.ts";

export interface DiscordClientLike {
  readonly user?: { readonly tag?: string } | null;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  login(token?: string): Promise<string>;
  destroy(): Promise<void> | void;
}

export interface StartBotOptions<TClient extends DiscordClientLike> {
  readonly config: BotConfig;
  readonly modules: readonly BotModule<TClient>[];
  readonly client: TClient;
  readonly logWriter?: LogWriter;
}

export interface BotHandle {
  readonly loadedModules: readonly ModuleName[];
  stop(): Promise<void>;
}

export async function registerEnabledModules<TClient extends DiscordClientLike>(
  options: StartBotOptions<TClient>,
): Promise<ModuleName[]> {
  const { config, modules, client, logWriter } = options;
  const logger = createLogger("bot", logWriter);

  const modulesByName = new Map<ModuleName, BotModule<TClient>>();
  for (const mod of modules) {
    if (modulesByName.has(mod.name)) {
      throw new Error(`Duplicate module registration: ${mod.name}`);
    }
    modulesByName.set(mod.name, mod);
  }

  const loadedModules: ModuleName[] = [];
  for (const name of config.enabledModules) {
    const mod = modulesByName.get(name);
    if (!mod) {
      throw new Error(`Enabled module "${name}" is not provided`);
    }
    await mod.register({
      client,
      config,
      logger: createLogger(name, logWriter),
    });
    loadedModules.push(name);
    logger.info("Loaded module", { module: name });
  }

  return loadedModules;
}

export async function startBot<TClient extends DiscordClientLike>(
  options: StartBotOptions<TClient>,
): Promise<BotHandle> {
  const { config, client, logWriter } = options;
  const logger = createLogger("bot", logWriter);
  const loadedModules = await registerEnabledModules(options);

  client.once(Events.ClientReady, () => {
    logger.info("Bot is online", {
      user: client.user?.tag ?? "unknown",
      modules: loadedModules,
    });
  });

  await client.login(config.token);

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      logger.info("Shutting down bot");
      await client.destroy();
      logger.info("Bot shut down cleanly");
    })();
    return stopPromise;
  };

  return {
    loadedModules,
    stop,
  };
}
