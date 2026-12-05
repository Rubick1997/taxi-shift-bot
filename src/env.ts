import { IANAZone } from "luxon";
import { z } from "zod";

const EnvSchema = z.object({
  BOT_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, "doesn't look like a @BotFather token"),
  DATABASE_URL: z.string().url(),
  OWNER_TELEGRAM_ID: z.coerce.number().int().positive(),
  TIMEZONE: z
    .string()
    .default("America/Anchorage")
    .refine((tz) => IANAZone.isValidZone(tz), "not a valid IANA timezone"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    // Never print the values themselves: BOT_TOKEN is a secret.
    throw new Error(`Invalid environment:\n${lines.join("\n")}\nSee .env.example.`);
  }
  return parsed.data;
}
