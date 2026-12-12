import { Events } from "discord.js";

import type { BotConfig, ModuleName } from "./config.ts";
import { createLogger, type LogWriter } from "./logger.ts";
import type { BotModule } from "./module.ts";

export type ShutdownSignal = "SIGINT" | "SIGTERM";

export interface DiscordClientLike {
  readonly user?: { readonly tag?: string } | null;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  login(token?: string): Promise<string>;
  destroy(): Promise<void> | void;
}

export interface ProcessSignals {
  on(signal: ShutdownSignal, listener: () => void): void;
  off(signal: ShutdownSignal, listener: () => void): void;
}

export interface StartBotOptions<TClient extends DiscordClientLike> {
  readonly config: BotConfig;
  readonly modules: readonly BotModule<TClient>[];
  readonly client: TClient;
  readonly logWriter?: LogWriter;
  readonly signals?: ProcessSignals;
}

export interface BotHandle {
  readonly loadedModules: readonly ModuleName[];
  stop(): Promise<void>;
}

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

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
  const { config, client, logWriter, signals } = options;
  const logger = createLogger("bot", logWriter);
  const loadedModules = await registerEnabledModules(options);

  client.once(Events.ClientReady, () => {
    logger.info("Bot is online", {
      user: client.user?.tag ?? "unknown",
      modules: loadedModules,
    });
  });

  let stopPromise: Promise<void> | undefined;
  const signalListeners: Array<[ShutdownSignal, () => void]> = [];

  const shutdown = (reason: string): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      if (signals) {
        for (const [signal, listener] of signalListeners) {
          signals.off(signal, listener);
        }
        signalListeners.length = 0;
      }
      logger.info("Shutting down bot", { reason });
      await client.destroy();
      logger.info("Bot shut down cleanly");
    })();
    return stopPromise;
  };

  if (signals) {
    for (const signal of SHUTDOWN_SIGNALS) {
      const listener = () => {
        void shutdown(signal);
      };
      signalListeners.push([signal, listener]);
      signals.on(signal, listener);
    }
  }

  try {
    await client.login(config.token);
  } catch (err) {
    await shutdown("login-failed");
    throw err;
  }

  return {
    loadedModules,
    stop: () => shutdown("shutdown"),
  };
}
