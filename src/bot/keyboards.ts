import { InlineKeyboard } from "grammy";
import type { Driver } from "../db/schema.js";

// Callback data must stay ≤ 64 bytes. Prefixes:
//   rd:<d>  remove driver (ask)     rc:<d>  remove (confirmed)
//   rl:<d>  new link (ask)          ry:<d>  new link (confirmed)      x  cancel

export function driverPickerKeyboard(list: Driver[], prefix: "rd" | "rl") {
  const kb = new InlineKeyboard();
  for (const d of list) kb.text(d.active ? d.name : `${d.name} (removed)`, `${prefix}:${d.id}`).row();
  return kb.text("Cancel", "x");
}

export const confirmKeyboard = (yes: string, data: string) =>
  new InlineKeyboard().text(yes, data).text("Cancel", "x");
