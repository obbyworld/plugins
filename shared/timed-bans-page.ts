import { LIMITS, type PageRow } from "@obby/plugin-sdk";
import type { TimedBan, TimedBans } from "./timed-bans";

const shorten = (text: string): string =>
  text.length > LIMITS.text ? `${text.slice(0, LIMITS.text - 3)}...` : text;

const formatTime = (time: number): string =>
  `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const timedBanRows = (bans: TimedBans): PageRow[] =>
  bans.list().map((ban: TimedBan) => ({
    text: shorten(`${ban.mask} in ${ban.channel}`),
    detail: shorten(ban.problem ?? `Lifts ${formatTime(ban.due)}`),
    actions: [
      { label: "Unban now", run: () => bans.liftNow(ban) },
      { label: "Forget", run: () => bans.forget(ban) },
    ],
  }));
