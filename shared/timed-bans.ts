import {
  type Json,
  LIMITS,
  type PluginApi,
  type PluginEvents,
} from "@obby/plugin-sdk";
import {
  type ChannelModes,
  ranksDownTo,
  splitModes,
  toChannelModes,
} from "./modes";

export interface Ban {
  serverId: string;
  channel: string;
  mask: string;
}

type SavedBan = Ban & { due: number };

export interface TimedBan extends SavedBan {
  /** Why the ban is still there although it is due. */
  problem?: string;
}

interface Entry {
  ban: SavedBan;
  tryAt: number;
  problem?: string;
  refusals: number;
  unanswered: number;
  /** The server told us that this ban is in place. */
  isSeen: boolean;
}

export const TIMED_BANS_KEY = "timed-bans";
export const MAX_TIMED_BANS = LIMITS.rows;
const DAY = 86_400_000;
const FIRST_RETRY = 5_000;
const LAST_RETRY = 3_600_000;
const ECHO_WAIT = 30_000;
// Half of what Obby lets a plugin send, so the user can still kick and ban.
const LIFT_EVERY = 2_000 / LIMITS.sendsPerSecond;

const isSame = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

const keyOf = ({ serverId, channel, mask }: Ban): string =>
  JSON.stringify([serverId, channel.toLowerCase(), mask.toLowerCase()]);

function readSavedBan(value: Json): SavedBan | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const { serverId, channel, mask, due } = value;
  return typeof serverId === "string" &&
    typeof channel === "string" &&
    typeof mask === "string" &&
    typeof due === "number"
    ? { serverId, channel, mask, due }
    : null;
}

const newEntry = (ban: SavedBan, isSeen: boolean): Entry => ({
  ban,
  tryAt: ban.due,
  refusals: 0,
  unanswered: 0,
  isSeen,
});

// Some servers have no half-op.
const ranksThatBan = (modes: ChannelModes): Map<string, string> =>
  ranksDownTo(modes, [...modes.ranks.values()].includes("%") ? "%" : "@");

/**
 * Lifts bans after some time on servers that cannot do it themselves.
 *
 * A server drops an unban without a word to the plugin when we lost op or the
 * connection, so a ban counts as lifted once the server announces it. Until
 * then we keep it and try less and less often.
 */
export class TimedBans {
  private readonly entries = new Map<string, Entry>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastLiftAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly irc: Pick<
      PluginApi["irc"],
      "servers" | "members" | "isupport" | "ban" | "unban"
    >,
    private readonly storage: PluginApi["storage"],
    private readonly onChange: () => void,
  ) {}

  list(): TimedBan[] {
    return [...this.entries.values()]
      .map(({ ban, problem }) => ({ ...ban, problem }))
      .sort((a, b) => a.due - b.due);
  }

  async load(): Promise<void> {
    const saved = await this.storage.get<Json>(TIMED_BANS_KEY);
    for (const value of Array.isArray(saved) ? saved : []) {
      const ban = readSavedBan(value);
      if (ban) this.entries.set(keyOf(ban), newEntry(ban, true));
    }
    this.schedule();
  }

  /** `null` bans for good, also when the mask was banned for some time before. */
  place(ban: Ban, durationMs: number | null): Promise<void> {
    return this.inTurn(async () => {
      const { serverId, channel, mask } = ban;
      const previous = this.entries.get(keyOf(ban));
      if (durationMs === null) {
        await this.irc.ban(serverId, channel, mask);
        if (previous) await this.replace(ban, undefined);
        return;
      }
      if (!(await this.canLift(ban)))
        throw new Error(`Get op in ${channel} to ban for some time`);
      if (!previous && this.entries.size >= MAX_TIMED_BANS)
        throw new Error(
          `Lift some timed bans first, ${MAX_TIMED_BANS} of them fit`,
        );
      const due = Math.max(Date.now() + durationMs, previous?.ban.due ?? 0);
      try {
        // We save first, so a restart cannot leave the ban in place forever. An
        // unban that is still on its way is about the previous ban, so we wait
        // to see this one.
        await this.replace(ban, newEntry({ ...ban, due }, false));
        await this.irc.ban(serverId, channel, mask);
      } catch (error) {
        await this.replace(ban, previous);
        throw error;
      }
    });
  }

  liftNow(ban: Ban): Promise<void> {
    return this.inTurn(async () => {
      const entry = this.entries.get(keyOf(ban));
      if (!entry) return;
      const due = Math.min(entry.ban.due, Date.now());
      await this.replace(ban, newEntry({ ...entry.ban, due }, entry.isSeen));
    });
  }

  /** Leaves the ban in place for good. */
  forget(ban: Ban): Promise<void> {
    return this.inTurn(async () => {
      if (this.entries.has(keyOf(ban))) await this.replace(ban, undefined);
    });
  }

  onConnect({ serverId }: PluginEvents["connect"]): void {
    this.retryNow((ban) => ban.serverId === serverId);
  }

  onMode(event: PluginEvents["mode"]): Promise<void> {
    const { serverId, channel, modes, args } = event;
    return this.inTurn(async () => {
      const isHere = (ban: Ban) =>
        ban.serverId === serverId && isSame(ban.channel, channel);
      if (![...this.entries.values()].some(({ ban }) => isHere(ban))) return;
      const channelModes = await this.modesOf(serverId);
      const lifters = ranksThatBan(channelModes);
      for (const change of splitModes(modes, args, channelModes)) {
        const { sign, letter, value } = change;
        if (value === null) continue;
        if (letter === "b") {
          const ban = { serverId, channel, mask: value };
          await this.onBanChange(ban, sign === "+");
        } else if (sign === "+" && lifters.has(letter)) {
          if (isSame(value, await this.ownNick(serverId)))
            this.retryNow(isHere);
        }
      }
    });
  }

  private async onBanChange(ban: Ban, isBanned: boolean): Promise<void> {
    const entry = this.entries.get(keyOf(ban));
    if (!entry) return;
    if (isBanned) entry.isSeen = true;
    else if (entry.isSeen || entry.unanswered > 0)
      await this.replace(ban, undefined);
  }

  private retryNow(isWanted: (ban: Ban) => boolean): void {
    for (const entry of this.entries.values()) {
      if (!isWanted(entry.ban)) continue;
      entry.tryAt = entry.ban.due;
      entry.refusals = 0;
      entry.unanswered = Math.min(entry.unanswered, 1);
    }
    this.schedule();
  }

  private async replace(ban: Ban, entry: Entry | undefined): Promise<void> {
    if (entry) this.entries.set(keyOf(ban), entry);
    else this.entries.delete(keyOf(ban));
    this.schedule();
    this.onChange();
    if (this.entries.size === 0) await this.storage.delete(TIMED_BANS_KEY);
    else
      await this.storage.set(
        TIMED_BANS_KEY,
        [...this.entries.values()].map(({ ban: saved }) => ({ ...saved })),
      );
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.entries.size === 0) return;
    const next = Math.max(
      Math.min(...[...this.entries.values()].map(({ tryAt }) => tryAt)),
      this.lastLiftAt + LIFT_EVERY,
    );
    // A browser timer holds at most 24 days, so we look again every day.
    const wait = Math.min(Math.max(next - Date.now(), 0), DAY);
    this.timer = setTimeout(() => this.inTurn(() => this.liftFirstDue()), wait);
  }

  private async liftFirstDue(): Promise<void> {
    const now = Date.now();
    const entry = [...this.entries.values()]
      .filter(({ tryAt }) => tryAt <= now)
      .sort((a, b) => a.tryAt - b.tryAt)[0];
    if (entry) await this.lift(entry);
    this.schedule();
  }

  private async lift(entry: Entry): Promise<void> {
    const problem = await this.tryToLift(entry.ban);
    const now = Date.now();
    if (problem === null) {
      this.lastLiftAt = now;
      entry.tryAt = now + Math.min(ECHO_WAIT * 2 ** entry.unanswered, DAY);
      entry.unanswered += 1;
      entry.problem =
        "Waiting for the server to lift this ban. Forget it if it is gone.";
    } else {
      entry.tryAt =
        now + Math.min(FIRST_RETRY * 2 ** entry.refusals, LAST_RETRY);
      entry.refusals += 1;
      entry.problem = problem;
    }
    this.onChange();
  }

  private async tryToLift(ban: Ban): Promise<string | null> {
    const { serverId, channel, mask } = ban;
    try {
      if (!(await this.canLift(ban)))
        return `Get op in ${channel} to lift this ban`;
      await this.irc.unban(serverId, channel, mask);
      return null;
    } catch (error) {
      if (error instanceof Error) return `Retrying: ${error.message}`;
      throw error;
    }
  }

  private async canLift({ serverId, channel }: Ban): Promise<boolean> {
    const [nick, members, modes] = await Promise.all([
      this.ownNick(serverId),
      this.irc.members(serverId, channel),
      this.modesOf(serverId),
    ]);
    const prefix =
      members.find((each) => isSame(each.nick, nick))?.prefix ?? "";
    return [...ranksThatBan(modes).values()].some((symbol) =>
      prefix.includes(symbol),
    );
  }

  private async ownNick(serverId: string): Promise<string> {
    const servers = await this.irc.servers();
    return servers.find(({ id }) => id === serverId)?.nick ?? "";
  }

  private async modesOf(serverId: string): Promise<ChannelModes> {
    const [prefix, modes] = await Promise.all([
      this.irc.isupport(serverId, "PREFIX"),
      this.irc.isupport(serverId, "CHANMODES"),
    ]);
    return toChannelModes(prefix, modes);
  }

  private inTurn(task: () => Promise<void>): Promise<void> {
    const done = this.queue.then(task);
    // The caller gets the failure, and the next task in line still runs.
    this.queue = Promise.allSettled([done]);
    return done;
  }
}
