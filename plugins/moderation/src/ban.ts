import type { MemberContext, PluginApi } from "@obby/plugin-sdk";
import type { TimedBans } from "../../../shared/timed-bans";
import type { Duration } from "./config";
import { accountMask, hostMask, serverTimedMask } from "./mask";
import type { Identity, Roster } from "./roster";
import { fold } from "./text";

export type BanKind = "account" | Duration;

export interface BanDeps {
  api: PluginApi;
  roster: Roster;
  timedBans: TimedBans;
  notify: (text: string) => void;
}

async function identify(
  { api, roster }: BanDeps,
  serverId: string,
  channel: string,
  nick: string,
): Promise<Identity> {
  const known = roster.get(serverId, nick);
  const members = await api.irc.members(serverId, channel);
  const member = members.find((each) => fold(each.nick) === fold(nick));
  return {
    host: member?.host ?? known?.host,
    account: member?.account ?? known?.account,
  };
}

export async function ban(
  deps: BanDeps,
  { serverId, channel, nick }: MemberContext,
  kind: BanKind,
  reason: string,
): Promise<void> {
  if (!channel) return;
  const { api, timedBans, notify } = deps;
  const { host, account } = await identify(deps, serverId, channel, nick);
  const extban = await api.irc.isupport(serverId, "EXTBAN");
  if (kind === "account") {
    const byAccount = accountMask(extban, account);
    const mask = byAccount ?? hostMask(nick, host);
    await timedBans.place({ serverId, channel, mask }, null);
    if (!byAccount)
      notify(
        `Banned ${mask} in ${channel}. Ban by account needs a logged in member and server support.`,
      );
  } else {
    const mask = hostMask(nick, host);
    const timed = serverTimedMask(extban, kind.minutes, mask);
    if (timed) await api.irc.ban(serverId, channel, timed);
    else
      await timedBans.place({ serverId, channel, mask }, kind.minutes * 60_000);
  }
  await api.irc.kick(serverId, channel, nick, reason);
}
