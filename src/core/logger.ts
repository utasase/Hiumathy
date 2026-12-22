export type LogLevel = "info" | "warn" | "error";

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type LogWriter = (level: LogLevel, line: string) => void;

function defaultWriter(level: LogLevel, line: string): void {
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function formatLine(
  level: LogLevel,
  scope: string,
  message: string,
  meta?: Record<string, unknown>,
): string {
  const timestamp = new Date().toISOString();
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
  return `[${timestamp}] [${level.toUpperCase()}] [${scope}] ${message}${suffix}`;
}

// Only the error's type: messages can hold personal data, e.g. a failed query's parameters.
export function errorType(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

export function createLogger(scope: string, writer: LogWriter = defaultWriter): Logger {
  return {
    info(message, meta) {
      writer("info", formatLine("info", scope, message, meta));
    },
    warn(message, meta) {
      writer("warn", formatLine("warn", scope, message, meta));
    },
    error(message, meta) {
      writer("error", formatLine("error", scope, message, meta));
    },
  };
}
