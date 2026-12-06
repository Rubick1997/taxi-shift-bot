import { Keyboard } from "grammy";

/** Labels of the always-visible menu buttons at the bottom of the chat. */
export const MENU = {
  today: "👀 Today & tomorrow",
  schedule: "📅 Schedule",
  change: "✏️ Change a shift",
  open: "🆓 Open shifts",
  drivers: "👥 Drivers",
  more: "⚙️ More",
  myShifts: "📅 My shifts",
  help: "❓ Help",
} as const;

export const ownerMenu = () =>
  new Keyboard()
    .text(MENU.today)
    .text(MENU.schedule)
    .row()
    .text(MENU.change)
    .text(MENU.open)
    .row()
    .text(MENU.drivers)
    .text(MENU.more)
    .resized()
    .persistent();

export const driverMenu = () => new Keyboard().text(MENU.myShifts).text(MENU.help).resized().persistent();

export const OWNER_HELP = [
  "Use the buttons at the bottom of the chat:",
  "",
  `${MENU.today}: who's driving today and tomorrow, and who has confirmed.`,
  `${MENU.schedule}: the week's schedule. Build next week, publish it, set the rotation.`,
  `${MENU.change}: pick a day on the calendar, then change the driver or the car.`,
  `${MENU.open}: shifts that need a driver. Offer them to everyone or pick someone.`,
  `${MENU.drivers}: tap a driver to see their shifts, give them a shift or take them off one, set their rotation line, or send a new link.`,
  `${MENU.more}: download your data, and this help.`,
  "",
  "Every Thursday at noon I prepare next week and send it to you to check and publish.",
].join("\n");

export const DRIVER_HELP = [
  `${MENU.myShifts}: your shifts this week and next. Can't work one? Tap 🚫 under it, any time before it starts.`,
  "",
  "The evening before each shift I'll ask you to confirm. If you can't make it, tap 🚫 and I'll find someone else.",
  "When another driver can't make a shift, I may offer it to you. The first to tap 🙋 gets it.",
].join("\n");
