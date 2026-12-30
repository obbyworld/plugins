import { LIMITS, type MemberContext, type MenuItem } from "@obby/plugin-sdk";
import { type BanDeps, type BanKind, ban } from "./ban";
import type { Config } from "./config";
import { shorten } from "./text";

const item = (
  label: string,
  run: MenuItem["run"],
  danger = true,
): MenuItem => ({
  label: shorten(label, LIMITS.label),
  danger,
  run,
});

export async function setMenus(
  deps: BanDeps,
  { kickReasons, warnReasons, banLengths, banReason }: Config,
): Promise<void> {
  const { api } = deps;
  const banItem = (label: string, kind: BanKind) =>
    item(label, (context: MemberContext) =>
      ban(deps, context, kind, banReason),
    );
  const kicks = kickReasons.map((reason) =>
    item(reason, ({ serverId, channel, nick }) =>
      channel ? api.irc.kick(serverId, channel, nick, reason) : undefined,
    ),
  );
  const warnings = warnReasons.map((reason) =>
    item(
      reason,
      ({ serverId, nick }) => api.irc.warn(serverId, nick, reason),
      false,
    ),
  );
  const bans = [
    banItem("Ban by account", "account"),
    ...banLengths.map((length) => banItem(`Ban for ${length.label}`, length)),
  ];
  await Promise.all([
    api.menus.set("member.kick", kicks.slice(0, LIMITS.menuItems)),
    api.menus.set("member.warn", warnings.slice(0, LIMITS.menuItems)),
    api.menus.set("member.ban", bans.slice(0, LIMITS.menuItems)),
  ]);
}
