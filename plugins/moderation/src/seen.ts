import { type Json, LIMITS } from "@obby/plugin-sdk";
import { isKnownHost, isSafeNick } from "./mask";
import { fold } from "./text";

type Sighting = [host: string, nick: string, seenAt: number];

export interface HostNicks {
  serverId: string;
  host: string;
  /** The newest nicks first. */
  nicks: string[];
  /** A gateway, so its nicks belong to different people. */
  isShared: boolean;
}

export const SEEN_LIMITS = {
  age: 90 * 86_400_000,
  entries: 1000,
  // We leave room for 25 servers in what Obby stores for a plugin.
  characters: LIMITS.storageTotal / 25,
  nicksPerHost: 30,
};

const isSighting = (value: Json): value is Sighting =>
  Array.isArray(value) &&
  typeof value[0] === "string" &&
  typeof value[1] === "string" &&
  typeof value[2] === "number";

export class SeenIndex {
  private readonly servers = new Map<string, Map<string, Sighting>>();

  record(serverId: string, sighting: Sighting): boolean {
    const [host, nick, seenAt] = sighting;
    if (!isKnownHost(host) || !isSafeNick(nick)) return false;
    const entries = this.servers.get(serverId) ?? new Map<string, Sighting>();
    this.servers.set(serverId, entries);
    const key = `${fold(host)} ${fold(nick)}`;
    if ((entries.get(key)?.[2] ?? -1) > seenAt) return false;
    // Reinserting keeps the map ordered from the oldest sighting to the newest.
    entries.delete(key);
    entries.set(key, sighting);
    const oldest = entries.keys().next().value;
    if (entries.size > SEEN_LIMITS.entries && oldest !== undefined)
      entries.delete(oldest);
    return true;
  }

  restore(serverId: string, stored: Json): void {
    if (!Array.isArray(stored)) return;
    const current = [...(this.servers.get(serverId)?.values() ?? [])];
    this.servers.delete(serverId);
    const all = [...stored.filter(isSighting), ...current];
    for (const sighting of all.sort((a, b) => a[2] - b[2]))
      this.record(serverId, sighting);
  }

  clear(): void {
    this.servers.clear();
  }

  pruneAndList(serverId: string, now: number): Sighting[] {
    const entries = this.servers.get(serverId) ?? new Map<string, Sighting>();
    let size = JSON.stringify([...entries.values()]).length;
    for (const [key, sighting] of entries) {
      const isExpired = now - sighting[2] > SEEN_LIMITS.age;
      if (!isExpired && size <= SEEN_LIMITS.characters) continue;
      size -= JSON.stringify(sighting).length + 1;
      entries.delete(key);
    }
    return [...entries.values()];
  }

  search(query: string, now: number): HostNicks[] {
    const wanted = fold(query.trim());
    if (!wanted) return [];
    const results: HostNicks[] = [];
    for (const [serverId, entries] of this.servers) {
      const hosts = new Map<string, Sighting[]>();
      for (const sighting of entries.values()) {
        if (now - sighting[2] > SEEN_LIMITS.age) continue;
        const key = fold(sighting[0]);
        hosts.set(key, [...(hosts.get(key) ?? []), sighting]);
      }
      for (const [key, sightings] of hosts) {
        const isMatch =
          key === wanted || sightings.some(([, nick]) => fold(nick) === wanted);
        if (!isMatch) continue;
        results.push({
          serverId,
          host: sightings[0]?.[0] ?? key,
          nicks: sightings
            .map(([, nick]) => nick)
            .reverse()
            .slice(0, SEEN_LIMITS.nicksPerHost),
          isShared: sightings.length > SEEN_LIMITS.nicksPerHost,
        });
      }
    }
    return results;
  }
}
