import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ranksDownTo, splitModes, toChannelModes } from "../shared/modes";
import {
  MAX_TIMED_BANS,
  TIMED_BANS_KEY,
  TimedBans,
} from "../shared/timed-bans";
import { FakeHost } from "./fake-host";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BAN = { serverId: "s1", channel: "#c", mask: "*!*@b.example" };
const SENT_BAN = "ban #c *!*@b.example";
const SENT_UNBAN = "unban #c *!*@b.example";
const byOther = { serverId: "s1", channel: "#C", nick: "olga" };

class BanHost extends FakeHost {
  readonly bans = new TimedBans(this.api.irc, this.api.storage, () => {});

  constructor() {
    super();
    this.setPrefix("@");
    this.api.on("mode", (event) => this.bans.onMode(event));
    this.api.on("connect", (event) => this.bans.onConnect(event));
  }

  setPrefix(prefix: string): void {
    this.members.set("#c", [{ nick: "me", prefix }]);
  }

  mode(modes: string, ...args: string[]): Promise<void> {
    return this.emit("mode", { ...byOther, modes, args });
  }
}

let host: BanHost;
const wait = (milliseconds: number) =>
  vi.advanceTimersByTimeAsync(milliseconds);
const sentUnbans = () => host.sent.filter((line) => line.startsWith("unban"));

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  host = new BanHost();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("lifting a ban", () => {
  it("counts once the server confirms it", async () => {
    await host.bans.place(BAN, MINUTE);
    await wait(MINUTE);
    expect(host.sent).toEqual([SENT_BAN, SENT_UNBAN]);
    expect(host.bans.list()).toEqual([]);
    expect(host.stored.size).toBe(0);
  });

  it("is sent again when a new connection dropped the first try", async () => {
    await host.bans.place(BAN, MINUTE);
    await wait(0);
    const servers = host.servers.splice(0);
    await wait(2 * MINUTE);
    host.servers.push(...servers);
    // Obby still shows our old op until the server lists the members again.
    host.confirmsBans = false;
    await host.emit("connect", { serverId: "s1" });
    await wait(0);
    expect(sentUnbans()).toHaveLength(1);
    expect(host.bans.list()).toHaveLength(1);

    host.confirmsBans = true;
    await host.mode("+o", "me");
    await wait(2_000);
    expect(sentUnbans()).toHaveLength(2);
    expect(host.bans.list()).toEqual([]);
  });

  it("tries less often while the server stays silent, and never forgets", async () => {
    await host.bans.place(BAN, MINUTE);
    host.confirmsBans = false;
    await wait(DAY);
    const firstDay = sentUnbans().length;
    expect(firstDay).toBeLessThan(15);
    await wait(10 * DAY);
    expect(sentUnbans().length - firstDay).toBeLessThanOrEqual(11);
    expect(host.bans.list()[0]?.problem).toContain("Forget it");

    host.confirmsBans = true;
    await host.mode("+o", "me");
    await wait(2_000);
    expect(host.bans.list()).toEqual([]);
  });

  it("counts for a ban the server never announced", async () => {
    host.confirmsBans = false;
    await host.bans.place(BAN, MINUTE);
    host.confirmsBans = true;
    await wait(MINUTE);
    expect(host.bans.list()).toEqual([]);
  });

  it("leaves room for what the user sends", async () => {
    for (let index = 0; index < 5; index += 1)
      await host.bans.place({ ...BAN, mask: `*!*@${index}.example` }, MINUTE);
    await wait(MINUTE);
    expect(sentUnbans()).toHaveLength(1);
    await wait(4_000);
    expect(sentUnbans()).toHaveLength(3);
    await wait(4_000);
    expect(host.bans.list()).toEqual([]);
  });

  it("works for the half-ops of a server, and for ops where there are none", async () => {
    host.setPrefix("%");
    await host.bans.place(BAN, MINUTE);
    host.isupport.set("PREFIX", "(ov)@+");
    await expect(host.bans.place(BAN, MINUTE)).rejects.toThrow("Get op");
    host.setPrefix("@");
    await host.bans.place(BAN, MINUTE);
  });
});

describe("placing a ban", () => {
  it("needs op, so no entry stays for a ban the server refuses", async () => {
    host.setPrefix("+");
    await expect(host.bans.place(BAN, MINUTE)).rejects.toThrow("Get op in #c");
    expect(host.sent).toEqual([]);
    expect(host.stored.size).toBe(0);
  });

  it("keeps a permanent ban over an earlier timed one", async () => {
    await host.bans.place(BAN, MINUTE);
    await host.bans.place(BAN, null);
    await wait(DAY);
    expect(host.sent).toEqual([SENT_BAN, SENT_BAN]);
  });

  it("lifts a ban placed again while its unban is on the way", async () => {
    await host.bans.place(BAN, MINUTE);
    await wait(0);
    host.confirmsBans = false;
    await wait(MINUTE);
    await host.bans.place(BAN, MINUTE);
    await host.mode("-b", BAN.mask);
    expect(host.bans.list()).toHaveLength(1);
    await host.mode("+b", BAN.mask);
    host.confirmsBans = true;
    await wait(MINUTE);
    expect(host.sent).toEqual([SENT_BAN, SENT_UNBAN, SENT_BAN, SENT_UNBAN]);
    expect(host.bans.list()).toEqual([]);
  });

  it("lifts a ban placed right after the user or a script unbanned the mask", async () => {
    await host.bans.place(BAN, DAY);
    await wait(0);
    host.confirmsBans = false;
    await host.api.irc.unban(BAN.serverId, BAN.channel, BAN.mask);
    await host.bans.place(BAN, MINUTE);
    await host.mode("-b", BAN.mask);
    await host.mode("+b", BAN.mask);
    host.confirmsBans = true;
    await wait(DAY);
    expect(host.sent.at(-1)).toBe(SENT_UNBAN);
    expect(host.bans.list()).toEqual([]);
  });

  it("renews a ban while the list is full", async () => {
    const saved = Array.from({ length: MAX_TIMED_BANS }, (_, index) => ({
      ...BAN,
      mask: index === 0 ? BAN.mask : `*!*@${index}.example`,
      due: DAY,
    }));
    host.store(TIMED_BANS_KEY, saved);
    await host.bans.load();
    await host.bans.place(BAN, 2 * DAY);
    expect(host.bans.list()).toHaveLength(MAX_TIMED_BANS);
  });

  it("goes back to the earlier end when the new ban is refused", async () => {
    await host.bans.place(BAN, MINUTE);
    host.denied.add("ban");
    await expect(host.bans.place(BAN, DAY)).rejects.toThrow("not granted");
    expect(host.bans.list()).toMatchObject([{ due: MINUTE }]);
    expect(host.stored.get(TIMED_BANS_KEY)).toContain(`"due":${MINUTE}`);
  });
});

describe("mode changes", () => {
  it("tells the lifted ban from the other values", async () => {
    await host.bans.place(BAN, DAY);
    await host.bans.place({ ...BAN, mask: "*!*@c.example" }, DAY);
    await wait(0);
    await host.mode("+v-b+b", "vic", "*!*@B.example", "*!*@c.example");
    expect(host.bans.list()).toMatchObject([{ mask: "*!*@c.example" }]);
  });

  it("ignores the same mask in another channel or on another server", async () => {
    await host.bans.place(BAN, DAY);
    await wait(0);
    const lifted = { nick: "olga", modes: "-b", args: [BAN.mask] };
    await host.emit("mode", { serverId: "s1", channel: "#d", ...lifted });
    await host.emit("mode", { serverId: "s2", channel: "#c", ...lifted });
    expect(host.bans.list()).toHaveLength(1);
  });

  it("tells two servers with the same channel apart", async () => {
    host.servers.push({ id: "s2", name: "Other", nick: "me" });
    await host.bans.place(BAN, DAY);
    await host.bans.place({ ...BAN, serverId: "s2" }, DAY);
    await wait(0);
    await host.mode("-b", BAN.mask);
    expect(host.bans.list()).toMatchObject([{ serverId: "s2" }]);
  });

  it("reads values the way the server announces them", () => {
    const modes = toChannelModes("(Yov)!@+", "b,k,l,mn");
    expect(splitModes("+kl-lo", ["key", "5", "ann"], modes)).toEqual([
      { sign: "+", letter: "k", value: "key" },
      { sign: "+", letter: "l", value: "5" },
      { sign: "-", letter: "l", value: null },
      { sign: "-", letter: "o", value: "ann" },
    ]);
    expect([...ranksDownTo(modes, "@").keys()]).toEqual(["Y", "o"]);
  });
});
