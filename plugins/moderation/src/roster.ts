import { fold } from "./text";

export interface Identity {
  host?: string;
  account?: string;
}

export class Roster {
  private readonly servers = new Map<string, Map<string, Identity>>();

  get(serverId: string, nick: string): Identity | undefined {
    return this.servers.get(serverId)?.get(fold(nick));
  }

  set(serverId: string, nick: string, identity: Identity): void {
    const nicks = this.servers.get(serverId) ?? new Map<string, Identity>();
    this.servers.set(serverId, nicks.set(fold(nick), identity));
  }

  delete(serverId: string, nick: string): void {
    this.servers.get(serverId)?.delete(fold(nick));
  }

  clear(serverId: string): void {
    this.servers.delete(serverId);
  }
}
