import { LIMITS } from "@obby/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEEN_LIMITS } from "../../plugins/moderation/src/seen";
import { RENDER_DELAY, SAVE_DELAY } from "../../plugins/moderation/src/setup";
import { MAX_TIMED_BANS, TIMED_BANS_KEY } from "../../shared/timed-bans";
import { bob, ModerationHost, SOLANUM, UNREAL } from "./fake";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BAN = "ban #c *!*@b.example";
const UNBAN = "unban #c *!*@b.example";
const join = { serverId: "s1", channel: "#c", nick: "bob", host: "b.example" };
const mode = { serverId: "s1", channel: "#C", nick: "op" };
const lifted = { ...mode, modes: "-b", args: ["*!*@B.example"] };

const started = () => new ModerationHost().start();
const pending = (due: number, mask = "*!*@b.example", serverId = "s1") => ({
  serverId,
  channel: "#c",
  mask,
  due,
});
const seeded = (...unbans: ReturnType<typeof pending>[]) => {
  const host = new ModerationHost();
  host.store(TIMED_BANS_KEY, unbans);
  return host;
};
const setOp = (host: ModerationHost, isOp: boolean) =>
  host.members.set("#c", [{ nick: "me", prefix: isOp ? "@" : "" }, bob]);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("menus", () => {
  it("kicks and warns with the chosen reason", async () => {
    const host = await started();
    await host.click("member.kick", "Stop flooding");
    await host.click("member.warn", "Please stay on topic");
    expect(host.sent).toEqual([
      "kick #c bob Stop flooding",
      "warn bob Please stay on topic",
    ]);
  });

  it("does not kick or ban without a channel", async () => {
    const host = await started();
    await host.click("member.kick", "Stop flooding", { channel: undefined });
    for (const label of host.labels("member.ban"))
      await host.click("member.ban", label, { channel: undefined });
    expect(host.sent).toEqual([]);
  });

  it("rebuilds, caps and shortens on new settings", async () => {
    const host = await started();
    await host.emit("settings", {
      kickReasons: Array.from({ length: 30 }, (_, index) =>
        `${index}`.repeat(80),
      ),
      banLengths: ["5m", "nope"],
    });
    expect(host.labels("member.kick")).toHaveLength(LIMITS.menuItems);
    expect(host.labels("member.kick")[1]).toHaveLength(LIMITS.label);
    expect(host.labels("member.warn")).toEqual([]);
    expect(host.labels("member.ban")).toEqual(["Ban by account", "Ban for 5m"]);
  });

  it("leaves out reasons nobody can see", async () => {
    const host = new ModerationHost();
    host.settings = { kickReasons: ["\u200b", " \u200e ", "Stop"] };
    await host.start();
    expect(host.labels("member.kick")).toEqual(["Stop"]);
  });

  it("lifts bans while the menus still wait for their settings", async () => {
    const host = seeded(pending(Date.now() - 1));
    host.api.settings.get = () => new Promise(() => {});
    await host.start();
    expect(host.sent).toEqual([UNBAN]);
  });
});

describe("bans", () => {
  it("bans the host where an account ban is not possible, and then kicks", async () => {
    const host = await started();
    await host.click("member.ban", "Ban by account", { nick: "BOB" });
    expect(host.sent[0]).toBe(BAN);
    expect(host.sent[1]).toMatch(/^kick #c BOB /);
    expect(host.section("Last notice")?.description).toContain("account");
  });

  it("uses the joined host of someone who left", async () => {
    const host = await started();
    host.members.set("#c", []);
    await host.emit("join", join);
    await host.emit("nick", { serverId: "s1", nick: "bob", newNick: "rob" });
    await host.click("member.ban", "Ban by account", { nick: "rob" });
    expect(host.sent[0]).toBe(BAN);
  });

  it("forgets the host of someone who quit", async () => {
    const host = await started();
    host.members.set("#c", []);
    await host.emit("join", join);
    await host.emit("quit", { serverId: "s1", nick: "bob", reason: "" });
    await host.click("member.ban", "Ban by account");
    expect(host.sent[0]).toBe("ban #c bob!*@*");
  });

  it("does not ban the last user of a nick for the next one", async () => {
    const host = await started();
    host.members.set("#c", [{ nick: "bob", prefix: "" }]);
    await host.emit("join", join);
    await host.emit("nick", { serverId: "s1", nick: "troll", newNick: "bob" });
    await host.click("member.ban", "Ban by account");
    expect(host.sent[0]).toBe("ban #c bob!*@*");
  });

  it("never bans everyone", async () => {
    const host = await started();
    host.members.set("#c", [{ nick: "*", host: "*", prefix: "" }]);
    await expect(
      host.click("member.ban", "Ban by account", { nick: "*" }),
    ).rejects.toThrow("by hand");
    expect(host.sent).toEqual([]);
  });

  it("bans by account where the server can", async () => {
    const host = await started();
    host.isupport.set("EXTBAN", SOLANUM);
    await host.click("member.ban", "Ban by account");
    expect(host.sent[0]).toBe("ban #c $a:bobby");
    expect(host.section("Last notice")).toBeUndefined();
  });

  it("does not kick when the ban is refused", async () => {
    const host = await started();
    host.denied.add("ban");
    await expect(host.click("member.ban", "Ban for 1h")).rejects.toThrow(
      "not granted",
    );
    expect(host.sent).toEqual([]);
    expect(host.stored.size).toBe(0);
  });

  it("kicks with a long reason in another alphabet", async () => {
    const host = new ModerationHost();
    host.settings.banReason = "я".repeat(280);
    await host.start();
    await host.click("member.ban", "Ban by account");
    expect(host.sent[1]).toMatch(/^kick #c bob я{190,200}$/);
  });
});

describe("timed bans", () => {
  it("lets UnrealIRCd expire the ban", async () => {
    const host = await started();
    host.isupport.set("EXTBAN", UNREAL);
    await host.click("member.ban", "Ban for 1h");
    expect(host.sent[0]).toBe("ban #c ~t:60:*!*@b.example");
    expect(host.stored.size).toBe(0);
  });

  it("works with long server ids, channels and hosts", async () => {
    const host = new ModerationHost();
    const serverId = "7d9f3c1e-5b7a-4a55-9d0e-0f3f6f1b2c3d";
    const member = { ...bob, host: `${"long-".repeat(20)}host.example` };
    host.servers = [{ id: serverId, name: "Test", nick: "me" }];
    host.members.set("#a-rather-long-channel", [
      { nick: "me", prefix: "@" },
      member,
    ]);
    await host.start();
    const context = { serverId, channel: "#a-rather-long-channel" };
    await host.click("member.ban", "Ban for 1h", context);
    expect(host.sent[0]).toBe(`ban #a-rather-long-channel *!*@${member.host}`);
    expect(host.pendingRows).toHaveLength(1);
  });

  it("keeps the later end of two bans on one mask", async () => {
    const host = await started();
    await host.click("member.ban", "Ban for 1h");
    await host.click("member.ban", "Ban for 10m");
    expect(host.pendingRows).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HOUR - 3 * RENDER_DELAY);
    expect(host.sent).not.toContain(UNBAN);
    await vi.advanceTimersByTimeAsync(RENDER_DELAY);
    expect(host.sent.at(-1)).toBe(UNBAN);
    expect(host.stored.size).toBe(0);
  });

  it("keeps a permanent ban when a timed one was pending", async () => {
    const host = await started();
    await host.click("member.ban", "Ban for 10m");
    await host.click("member.ban", "Ban by account");
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.sent).not.toContain(UNBAN);
  });

  it("goes on lifting a timed ban when a permanent one is refused", async () => {
    const host = await started();
    await host.click("member.ban", "Ban for 10m");
    host.denied.add("ban");
    await expect(host.click("member.ban", "Ban by account")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.sent.at(-1)).toBe(UNBAN);
  });

  it("gives every ban its own place after a restart", async () => {
    const host = await seeded(
      pending(Date.now() + HOUR, "*!*@c.example"),
    ).start();
    await host.click("member.ban", "Ban for 1h");
    expect((await host.restart()).pendingRows).toHaveLength(2);
  });

  it("forgets a ban that someone else lifted", async () => {
    const host = await seeded(pending(Date.now() + HOUR)).start();
    await host.emit("mode", lifted);
    expect(host.stored.size).toBe(0);
  });

  it("lifts overdue bans after a restart and keeps the rest", async () => {
    const host = await seeded(
      pending(Date.now() - 1),
      pending(Date.now() + HOUR, "*!*@c.example"),
    ).start();
    expect(host.sent).toEqual([UNBAN]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.sent).toEqual([UNBAN, "unban #c *!*@c.example"]);
  });

  it("lifts an overdue ban once we get op", async () => {
    const host = seeded(pending(Date.now() - 1));
    setOp(host, false);
    await host.start();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(host.sent).toEqual([]);
    expect(host.pendingRows[0]?.detail).toBe("Get op in #c to lift this ban");
    setOp(host, true);
    await host.emit("mode", { ...mode, modes: "+o", args: ["me"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.sent).toEqual([UNBAN]);
    expect(host.stored.size).toBe(0);
  });

  it("keeps a refused unban and retries on connect", async () => {
    const host = seeded(pending(Date.now() - 1));
    const servers = host.servers;
    host.servers = [];
    await host.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.stored.size).toBe(1);
    expect(host.pendingRows[0]?.detail).toBe(
      "Retrying: Server is not connected",
    );
    host.servers = servers;
    await host.emit("connect", { serverId: "s1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.stored.size).toBe(0);
  });

  it("backs off while the unban stays refused", async () => {
    const host = seeded(pending(Date.now() - 1));
    const unban = vi
      .spyOn(host.api.irc, "unban")
      .mockRejectedValue(new Error("Permission denied"));
    await host.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(unban.mock.calls.length).toBeLessThan(15);
    expect(host.stored.size).toBe(1);
  });

  it("waits beyond the longest timer", async () => {
    const host = await seeded(pending(Date.now() + 40 * DAY)).start();
    await vi.advanceTimersByTimeAsync(40 * DAY - 1);
    expect(host.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.sent).toEqual([UNBAN]);
  });

  it("unbans from the page", async () => {
    const host = await seeded(pending(Date.now() + HOUR)).start();
    await host.press("Unban now");
    expect(host.sent).toEqual([UNBAN]);
    expect(host.pendingRows).toEqual([]);
  });

  it("drops the unban of a server that is gone", async () => {
    const host = await seeded(pending(Date.now() - 1, "a!*@*", "gone")).start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await host.press("Forget");
    expect(host.pendingRows).toEqual([]);
    expect(host.stored.size).toBe(0);
  });

  it("retries a refused unban from the page before the ban is due", async () => {
    const host = await seeded(pending(Date.now() + HOUR)).start();
    host.denied.add("unban");
    await host.press("Unban now");
    host.denied.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(host.sent).toEqual([UNBAN]);
    expect(host.stored.size).toBe(0);
  });

  it("lets an unban in flight finish before banning again", async () => {
    const host = await seeded(pending(Date.now() + HOUR)).start();
    let finish = () => {};
    vi.spyOn(host.api.irc, "unban").mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await host.press("Unban now");
    const banned = host.click("member.ban", "Ban by account");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.sent).toEqual([]);
    finish();
    await banned;
    expect(host.sent[0]).toBe(BAN);
  });

  it("bans by nick after a reconnect, because the host may be old", async () => {
    const host = await started();
    host.members.set("#c", [
      { nick: "me", prefix: "@" },
      { nick: "bob", prefix: "" },
    ]);
    await host.emit("join", join);
    await host.emit("connect", { serverId: "s1" });
    await host.click("member.ban", "Ban for 1h");
    expect(host.sent[0]).toBe("ban #c bob!*@*");
  });

  it("refuses a timed ban past the limit", async () => {
    const host = await seeded(
      ...Array.from({ length: MAX_TIMED_BANS }, (_, index) =>
        pending(Date.now() + HOUR, `*!*@${index}.example`),
      ),
    ).start();
    await expect(host.click("member.ban", "Ban for 1h")).rejects.toThrow(
      "Lift",
    );
    expect(host.sent).toEqual([]);
  });
});

describe("seen as", () => {
  it("saves once, survives a restart and lists other nicks", async () => {
    const host = await started();
    const set = vi.spyOn(host.api.storage, "set");
    await host.emit("join", join);
    await host.emit("nick", { serverId: "s1", nick: "bob", newNick: "rob" });
    await vi.advanceTimersByTimeAsync(SAVE_DELAY);
    expect(set).toHaveBeenCalledTimes(1);
    const restarted = await host.restart();
    expect(await restarted.search("ROB")).toEqual(["b.example: rob, bob"]);
  });

  it("deletes old records of a server nobody visits", async () => {
    const host = new ModerationHost();
    const seenAt = Date.now() - SEEN_LIMITS.age - 1;
    host.store("seen:gone", [["b.example", "bob", seenAt]]);
    await host.start();
    expect(host.stored.size).toBe(0);
  });

  it("forgets all hosts on request", async () => {
    const host = await started();
    await host.emit("join", join);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY);
    expect(host.stored.size).toBe(1);
    await host.press("Forget all hosts");
    expect(host.stored.size).toBe(0);
    expect(await host.search("bob")).toEqual([]);
  });
});
