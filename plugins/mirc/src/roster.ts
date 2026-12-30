import { fold } from "./text";

const MAX_NICKS = 20_000;

/** The host behind each nick on one server, as far as the events tell. */
export class Roster {
  private readonly servers = new Map<string, Map<string, string>>();

  hostOf(serverId: string, nick: string): string | null {
    return this.servers.get(serverId)?.get(fold(nick)) ?? null;
  }

  set(serverId: string, nick: string, host: string): void {
    const hosts = this.servers.get(serverId) ?? new Map<string, string>();
    this.servers.set(serverId, hosts.set(fold(nick), host));
    const [oldest] = hosts.keys();
    if (hosts.size > MAX_NICKS && oldest !== undefined) hosts.delete(oldest);
  }

  rename(serverId: string, nick: string, newNick: string): void {
    const host = this.hostOf(serverId, nick);
    this.delete(serverId, nick);
    this.delete(serverId, newNick);
    if (host) this.set(serverId, newNick, host);
  }

  delete(serverId: string, nick: string): void {
    this.servers.get(serverId)?.delete(fold(nick));
  }

  clear(serverId: string): void {
    this.servers.delete(serverId);
  }
}
