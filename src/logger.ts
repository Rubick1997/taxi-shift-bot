import pino from "pino";

export function createLogger(level: string, pretty: boolean) {
  return pino({
    level,
    redact: ["BOT_TOKEN", "*.BOT_TOKEN", "token"],
    ...(pretty
      ? { transport: { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss" } } }
      : {}),
  });
}

export type Logger = ReturnType<typeof createLogger>;
