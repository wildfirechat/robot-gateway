/**
 * Minimal leveled logger. Writes to stdout/stderr and, when configured, to a
 * log file (append, best effort). Keep this dependency-free so the daemon can
 * start before any Pi SDK import.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  level: LogLevel;
}

export interface LoggerOptions {
  level?: LogLevel;
  file?: string;
}

function stringifyArg(arg: unknown): string {
  if (arg instanceof Error) {
    return arg.stack || arg.message;
  }
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export function formatLogLine(level: LogLevel, message: string, args: unknown[]): string {
  const ts = new Date().toISOString();
  const tail = args.length > 0 ? " " + args.map(stringifyArg).join(" ") : "";
  return `${ts} [${level.toUpperCase()}] ${message}${tail}`;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  const threshold = LEVEL_ORDER[level];
  let fileReady = false;
  const file = options.file ? path.resolve(options.file) : undefined;

  const write = (entryLevel: LogLevel, message: string, args: unknown[]): void => {
    if (LEVEL_ORDER[entryLevel] < threshold) return;
    const line = formatLogLine(entryLevel, message, args);
    if (entryLevel === "error" || entryLevel === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }
    if (!file) return;
    try {
      if (!fileReady) {
        mkdirSync(path.dirname(file), { recursive: true });
        fileReady = true;
      }
      appendFileSync(file, line + "\n", "utf8");
    } catch {
      // Logging must never break the bridge.
      fileReady = false;
    }
  };

  return {
    level,
    debug: (message, ...args) => write("debug", message, args),
    info: (message, ...args) => write("info", message, args),
    warn: (message, ...args) => write("warn", message, args),
    error: (message, ...args) => write("error", message, args),
  };
}

/** Silent logger for tests. */
export function createNullLogger(): Logger {
  return {
    level: "error",
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}
