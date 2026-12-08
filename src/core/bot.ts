import { Events } from "discord.js";
import type { BotConfig, ModuleName } from "./config.ts";
import { createLogger, type Logger } from "./logger.ts";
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
  readonly logger?: Logger;
  readonly createModuleLogger?: (moduleName: ModuleName) => Logger;
  readonly signals?: ProcessSignals;
}

export interface BotHandle {
  readonly loadedModules: readonly ModuleName[];
  stop(reason?: string): Promise<void>;
}

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

export async function startBot<TClient extends DiscordClientLike>(
  options: StartBotOptions<TClient>,
): Promise<BotHandle> {
  const { config, modules, client, signals } = options;
  const logger = options.logger ?? createLogger("bot");
  const createModuleLogger =
    options.createModuleLogger ?? ((moduleName: ModuleName) => createLogger(moduleName));

  const registry = new Map<ModuleName, BotModule<TClient>>();
  for (const mod of modules) {
    if (registry.has(mod.name)) {
      throw new Error(`Duplicate module registration: ${mod.name}`);
    }
    registry.set(mod.name, mod);
  }

  const loaded: BotModule<TClient>[] = [];
  for (const name of config.enabledModules) {
    const mod = registry.get(name);
    if (!mod) {
      throw new Error(`Enabled module "${name}" is not provided to startBot`);
    }
    await mod.register(client, {
      config,
      logger: createModuleLogger(name),
    });
    loaded.push(mod);
    logger.info("Loaded module", { module: name });
  }

  const loadedNames = loaded.map((mod) => mod.name);

  client.once(Events.ClientReady, () => {
    logger.info("Bot is online", {
      user: client.user?.tag ?? "unknown",
      modules: loadedNames,
    });
  });

  let stopPromise: Promise<void> | undefined;
  const signalListeners = new Map<ShutdownSignal, () => void>();

  const detachSignals = (): void => {
    if (!signals) {
      return;
    }
    for (const [signal, listener] of signalListeners) {
      signals.off(signal, listener);
    }
    signalListeners.clear();
  };

  const stop = (reason = "shutdown"): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      detachSignals();
      logger.info("Shutting down bot", { reason });
      for (const mod of [...loaded].reverse()) {
        if (!mod.teardown) {
          continue;
        }
        try {
          await mod.teardown();
        } catch (err) {
          logger.error("Module teardown failed", {
            module: mod.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await client.destroy();
      logger.info("Bot shut down cleanly");
    })();
    return stopPromise;
  };

  if (signals) {
    for (const signal of SHUTDOWN_SIGNALS) {
      const listener = () => {
        void stop(signal);
      };
      signalListeners.set(signal, listener);
      signals.on(signal, listener);
    }
  }

  try {
    await client.login(config.token);
  } catch (err) {
    await stop("login-failed");
    throw err;
  }

  return {
    loadedModules: loadedNames,
    stop,
  };
}
