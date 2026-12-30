import type { MemberInfo, PluginApi, ServerInfo } from "@obby/plugin-sdk";
import {
  type ChannelModes,
  ranksDownTo,
  toChannelModes,
} from "../../../shared/modes";
import { Roster } from "./roster";
import { fold, isSameText } from "./text";

export interface Chat {
  event: string;
  serverId: string | null;
  channel: string | null;
  current: string | null;
  nick: string;
  host: string | null;
  kickedNick: string;
  newNick: string;
  oppedNick: string;
  banMask: string;
}

export const EMPTY_CHAT: Chat = {
  event: "",
  serverId: null,
  channel: null,
  current: null,
  nick: "",
  host: null,
  kickedNick: "",
  newNick: "",
  oppedNick: "",
  banMask: "",
};

const SERVERS_MS = 5_000;
const MEMBERS_MS = 1_000;
// A server announces these a moment after we connect, so we soon ask again.
const SUPPORT_MS = 5_000;

// Obby stops a plugin that makes too many calls, so we share one answer for a while.
class ShortCache<T> {
  private readonly entries = new Map<
    string,
    { value: Promise<T>; expiresAt: number }
  >();

  constructor(private readonly lifetimeMs: number) {}

  get(key: string, load: () => Promise<T>): Promise<T> {
    const known = this.entries.get(key);
    if (known && known.expiresAt > performance.now()) return known.value;
    const value = load();
    this.entries.set(key, {
      value,
      expiresAt: performance.now() + this.lifetimeMs,
    });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

const DEFAULT_CHANNEL_TYPES = "#&";

export class ChatDirectory {
  readonly roster = new Roster();
  private readonly servers = new ShortCache<ServerInfo[]>(SERVERS_MS);
  private readonly channels = new ShortCache<string[]>(MEMBERS_MS);
  private readonly members = new ShortCache<MemberInfo[]>(MEMBERS_MS);
  private readonly support = new ShortCache<string | null>(SUPPORT_MS);

  constructor(private readonly irc: PluginApi["irc"]) {}

  forgetServers(): void {
    this.servers.clear();
    this.support.clear();
    this.channels.clear();
    this.members.clear();
  }

  forgetMembers(): void {
    this.members.clear();
  }

  async onlyServerId(): Promise<string | null> {
    const servers = await this.listServers();
    return servers.length === 1 ? (servers[0]?.id ?? null) : null;
  }

  async server(chat: Chat): Promise<ServerInfo | null> {
    if (chat.serverId === null) return null;
    const servers = await this.listServers();
    return servers.find(({ id }) => id === chat.serverId) ?? null;
  }

  async ownNick(chat: Chat): Promise<string> {
    return (await this.server(chat))?.nick ?? "";
  }

  async network(chat: Chat): Promise<string> {
    if (chat.serverId === null) return "";
    return (
      (await this.isupport(chat.serverId, "NETWORK")) ??
      (await this.server(chat))?.name ??
      ""
    );
  }

  async isChannel(serverId: string, name: string): Promise<boolean> {
    const types =
      (await this.isupport(serverId, "CHANTYPES")) ?? DEFAULT_CHANNEL_TYPES;
    return name !== "" && types.includes(name.charAt(0));
  }

  async modes(serverId: string): Promise<ChannelModes> {
    const [prefix, modes] = await Promise.all([
      this.isupport(serverId, "PREFIX"),
      this.isupport(serverId, "CHANMODES"),
    ]);
    return toChannelModes(prefix, modes);
  }

  async member(
    chat: Chat,
    nick: string,
    channel = chat.channel,
  ): Promise<MemberInfo | null> {
    const { serverId } = chat;
    if (serverId === null || !channel) return null;
    const joined = await this.channels.get(serverId, () =>
      this.irc.channels(serverId),
    );
    if (!joined.some((name) => isSameText(name, channel))) return null;
    const members = await this.members.get(`${serverId} ${fold(channel)}`, () =>
      this.loadMembers(serverId, channel),
    );
    return members.find((member) => isSameText(member.nick, nick)) ?? null;
  }

  async isOp(chat: Chat, nick: string, channel?: string): Promise<boolean> {
    const member = await this.member(chat, nick, channel);
    if (!member || chat.serverId === null) return false;
    const ranks = ranksDownTo(await this.modes(chat.serverId), "@");
    return [...ranks.values()].some((symbol) => member.prefix.includes(symbol));
  }

  async hostOf(chat: Chat, nick: string): Promise<string | null> {
    if (chat.serverId === null) return null;
    if (chat.host && isSameText(nick, chat.nick)) return chat.host;
    return (
      (await this.member(chat, nick))?.host ||
      this.roster.hostOf(chat.serverId, nick)
    );
  }

  private async loadMembers(
    serverId: string,
    channel: string,
  ): Promise<MemberInfo[]> {
    const members = await this.irc.members(serverId, channel);
    for (const { nick, host } of members)
      if (host) this.roster.set(serverId, nick, host);
    return members;
  }

  private listServers(): Promise<ServerInfo[]> {
    return this.servers.get("", () => this.irc.servers());
  }

  private isupport(serverId: string, key: string): Promise<string | null> {
    return this.support.get(`${serverId} ${key}`, () =>
      this.irc.isupport(serverId, key),
    );
  }
}
