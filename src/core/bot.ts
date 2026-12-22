import { Events } from "discord.js";

import type { BotConfig, ModuleName } from "./config.ts";
import type { Database, DatabaseHandle } from "./db.ts";
import { createLogger, errorType, type Logger, type LogWriter } from "./logger.ts";
import type { BotModule, CoreSetup, ModuleSetup } from "./module.ts";
import type { HandlersByKind, JobHandler, SchedulerHandle } from "./scheduler.ts";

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
  // Run before the modules, whichever are enabled.
  readonly core?: readonly CoreSetup<TClient>[];
  readonly client: TClient;
  readonly database: DatabaseHandle;
  readonly logWriter?: LogWriter;
  readonly signals?: ProcessSignals;
  readonly startScheduler: (
    db: Database,
    handlers: HandlersByKind,
    logger: Logger,
    actionLog: { readonly client: TClient; readonly channelId: string },
  ) => Promise<SchedulerHandle>;
}

export type RegisterModulesOptions<TClient extends DiscordClientLike> = Pick<
  StartBotOptions<TClient>,
  "config" | "modules" | "core" | "client" | "database" | "logWriter"
>;

export interface ModuleRegistration {
  readonly loadedModules: ModuleName[];
  readonly jobHandlers: HandlersByKind;
}

export interface BotHandle {
  readonly loadedModules: readonly ModuleName[];
  stop(): Promise<void>;
}

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

export async function registerEnabledModules<TClient extends DiscordClientLike>(
  options: RegisterModulesOptions<TClient>,
): Promise<ModuleRegistration> {
  const { config, modules, core = [], client, database, logWriter } = options;
  const logger = createLogger("bot", logWriter);

  const modulesByName = new Map<ModuleName, BotModule<TClient>>();
  for (const mod of modules) {
    if (modulesByName.has(mod.name)) {
      throw new Error(`Duplicate module registration: ${mod.name}`);
    }
    modulesByName.set(mod.name, mod);
  }

  const jobHandlers = new Map<string, JobHandler>();
  const addJobs = (setup: ModuleSetup | undefined): void => {
    for (const [kind, handler] of Object.entries(setup?.jobs ?? {})) {
      if (jobHandlers.has(kind)) {
        throw new Error(`Two handlers for job kind "${kind}"`);
      }
      jobHandlers.set(kind, handler);
    }
  };

  const coreLogger = createLogger("core", logWriter);
  for (const setup of core) {
    addJobs(await setup({ client, config, db: database.db, logger: coreLogger }));
  }

  const loadedModules: ModuleName[] = [];
  for (const name of config.enabledModules) {
    const mod = modulesByName.get(name);
    if (!mod) {
      throw new Error(`Enabled module "${name}" is not provided`);
    }
    const setup = await mod.register({
      client,
      config,
      db: database.db,
      logger: createLogger(name, logWriter),
    });
    addJobs(setup);
    loadedModules.push(name);
    logger.info("Loaded module", { module: name });
  }

  return { loadedModules, jobHandlers };
}

export async function startBot<TClient extends DiscordClientLike>(
  options: StartBotOptions<TClient>,
): Promise<BotHandle> {
  const { config, client, database, logWriter, signals } = options;
  const logger = createLogger("bot", logWriter);

  let stopPromise: Promise<void> | undefined;
  let scheduler: Promise<SchedulerHandle | undefined> | undefined;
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
      // Before Discord: a running job is told to stop and waited for, so it never posts through
      // a closed client.
      await (await scheduler)?.stop();
      await client.destroy();
      // After Discord, so no new interaction starts a query on a closed pool.
      await database.close();
      logger.info("Bot shut down cleanly");
    })();
    return stopPromise;
  };

  let registration: ModuleRegistration;
  try {
    registration = await registerEnabledModules(options);
  } catch (err) {
    await shutdown("module-registration-failed");
    throw err;
  }

  client.once(Events.ClientReady, () => {
    // A shutdown that began before Discord was ready is already closing the database.
    if (stopPromise) {
      return;
    }
    logger.info("Bot is online", {
      user: client.user?.tag ?? "unknown",
      modules: registration.loadedModules,
    });
    // Only once Discord is ready, so a job due at startup can post.
    scheduler = options
      .startScheduler(database.db, registration.jobHandlers, createLogger("scheduler", logWriter), {
        client,
        channelId: config.channels.actionLog,
      })
      .catch((err: unknown) => {
        logger.error("Scheduler failed to start", { error: errorType(err) });
        // Non-zero, so the restart policy brings the bot back.
        process.exitCode = 1;
        shutdown("scheduler-failed").catch((shutdownErr: unknown) => {
          logger.error("Bot shutdown failed", { error: errorType(shutdownErr) });
        });
        // A failed start leaves nothing to stop.
        return undefined;
      });
  });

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
    loadedModules: registration.loadedModules,
    stop: () => shutdown("shutdown"),
  };
}
