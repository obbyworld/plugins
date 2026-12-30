import { LIMITS } from "@obby/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TIMED_BANS_KEY } from "../../shared/timed-bans";
import { FakeObby, MEMBERS, withScript } from "./fake-obby";

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BAN = "ban #chan *!*@dsl.isp.example";
const UNBAN = "unban #chan *!*@dsl.isp.example";
const PLACE = { serverId: "s1", channel: "#chan" };

const restart = async (obby: FakeObby): Promise<FakeObby> => {
  const restarted = new FakeObby();
  for (const [key, value] of obby.stored) restarted.stored.set(key, value);
  restarted.members.set("#chan", MEMBERS);
  await restarted.start();
  return restarted;
};

describe("a ban for some time", () => {
  it("is lifted after days, without the timers of the script", async () => {
    const obby = await withScript(
      "alias go { ban -u172800 # bob 2 | timer1 1 1 echo # one | timers off }",
    );
    await obby.runCommand("go");
    expect(obby.sent).toEqual([BAN]);
    await obby.settle(2 * DAY - MINUTE);
    expect(obby.sent).toEqual([BAN]);
    await obby.settle(2 * MINUTE);
    expect(obby.sent).toEqual([BAN, UNBAN]);
    expect(obby.stored.has(TIMED_BANS_KEY)).toBe(false);
  });

  it("is lifted when the script is off, edited or removed", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    await obby.press("Turn off");
    await obby.press("Remove");
    await obby.press("Remove script and variables");
    await obby.settle(MINUTE);
    expect(obby.sent).toEqual([BAN, UNBAN]);
  });

  it("is lifted after a restart", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    vi.clearAllTimers();
    vi.setSystemTime(10 * MINUTE);
    const restarted = await restart(obby);
    expect(restarted.sent).toEqual([UNBAN]);
  });

  it("works while the script has all its timers in use", async () => {
    const obby = await withScript(
      "alias go { var %i = 0 | while (%i < 20) { inc %i | timer 0 600 noop } | ban -u60 # bob 2 }\nalias noop halt",
    );
    await obby.runCommand("go");
    await obby.settle(MINUTE);
    expect(obby.sent).toEqual([BAN, UNBAN]);
  });

  it("waits until we may lift bans in the channel", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    obby.members.set("#chan", [{ nick: "me", prefix: "+" }]);
    await obby.settle(5 * MINUTE);
    obby.members.delete("#chan");
    await obby.settle(5 * MINUTE);
    const [server] = obby.servers.splice(0);
    await obby.settle(5 * MINUTE);
    expect(obby.sent).toEqual([BAN]);
    if (server) obby.servers.push(server);
    obby.members.set("#chan", [{ nick: "me", prefix: "%" }]);
    await obby.emit("mode", {
      ...PLACE,
      nick: "olga",
      modes: "+h",
      args: ["me"],
    });
    expect(obby.sent).toEqual([BAN, UNBAN]);
  });

  it("is forgotten once someone else lifts it", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    await obby.emit("mode", {
      ...PLACE,
      nick: "olga",
      modes: "+v-b",
      args: ["vic", "*!*@DSL.isp.example"],
    });
    await obby.settle(5 * MINUTE);
    expect(obby.sent).toEqual([BAN]);
  });

  it("leaves nothing to lift when Obby refuses the ban", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    obby.denied.add("ban");
    await obby.runCommand("go");
    expect(obby.stored.has(TIMED_BANS_KEY)).toBe(false);
    await obby.settle(5 * MINUTE);
    expect(obby.sent).toEqual([]);
  });

  it("does not ban when the unban cannot be saved", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    vi.spyOn(obby.api.storage, "set").mockRejectedValue(
      new Error("Plugin storage is full"),
    );
    await obby.runCommand("go");
    await obby.settle(5 * MINUTE);
    expect(obby.sent).toEqual([]);
    expect(obby.pageText).toContain("Plugin storage is full");
  });

  it("ignores broken saved data", async () => {
    const obby = new FakeObby();
    obby.members.set("#chan", MEMBERS);
    obby.store(TIMED_BANS_KEY, [
      null,
      { serverId: "s1" },
      { ...PLACE, mask: "x!*@*", due: 1 },
    ]);
    await obby.start();
    await obby.settle(MINUTE);
    expect(obby.sent).toEqual(["unban #chan x!*@*"]);
  });
});

describe("a script with timed bans", () => {
  it("cannot fill the list from a channel where we are not op", async () => {
    const obby = await withScript("on *:JOIN:#:ban -u60 # $nick 2");
    obby.members.set("#chan", [{ nick: "me", prefix: "" }]);
    await obby.emit("join", { ...PLACE, nick: "spam", host: "u@evil.example" });
    expect(obby.sent).toEqual([]);
    expect(obby.pageText).not.toContain("Timed bans");
    await obby.settle(1_000);
    expect(obby.pageText).toContain("Get op in #chan");
  });

  it("lifts them on the next connection", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    const servers = obby.servers.splice(0);
    await obby.settle(2 * MINUTE);
    obby.servers.push(...servers);
    await obby.emit("connect", { serverId: "s1" });
    await obby.settle(1_000);
    expect(obby.sent).toEqual([BAN, UNBAN]);
  });

  it("shows them on the page, where the user can forget them", async () => {
    const obby = await withScript("alias go ban -u60 # bob 2");
    await obby.runCommand("go");
    await obby.settle(1_000);
    expect(obby.section("Timed bans")?.rows).toHaveLength(1);
    await obby.press("Forget");
    await obby.settle(DAY);
    expect(obby.sent).toEqual([BAN]);
    expect(obby.section("Timed bans")).toBeUndefined();
  });
});

describe("the person to ban", () => {
  it("knows the host of a nick from what it saw", async () => {
    const obby = await withScript(`
on *:TEXT:bad:#:ban # $nick 2
on *:QUIT:msg #chan $address($nick,2)
alias where echo # $address($1,2) .`);
    obby.members.set("#chan", [
      { nick: "me", prefix: "@" },
      { nick: "spam2", prefix: "" },
    ]);
    const spam = { serverId: "s1", nick: "spam" };
    await obby.emit("join", { ...PLACE, nick: "spam", host: "u@evil.example" });
    await obby.emit("nick", { ...spam, newNick: "spam2" });
    await obby.say("spam2", "bad");
    await obby.runCommand("where", "spam");
    await obby.runCommand("where", "spam2");
    await obby.emit("quit", { serverId: "s1", nick: "spam2", reason: "" });
    await obby.runCommand("where", "spam2");
    expect(obby.sent).toEqual([
      "ban #chan *!*@evil.example",
      "say #chan *!*@evil.example",
    ]);
    expect(obby.lines).toEqual([
      "#chan .",
      "#chan *!*@evil.example .",
      "#chan .",
    ]);

    await obby.emit("join", { ...PLACE, nick: "spam", host: "u@evil.example" });
    await obby.emit("connect", { serverId: "s1" });
    await obby.runCommand("where", "spam");
    expect(obby.lines.at(-1)).toBe("#chan .");
  });

  it("refuses a type of ban it cannot build, and bans nobody else", async () => {
    const obby = await withScript(`
alias typed ban -k # $1 2
alias shifted { ban # $address($1,2) spam from $1 | kick # %nobody spam | mode # %nobody spam }`);
    await obby.runCommand("typed", "ghost");
    await obby.runCommand("shifted", "ghost");
    await obby.settle(1_000);
    expect(obby.sent).toEqual([]);
    for (const problem of [
      "Ban ghost without a ban type",
      "Write the nick or mask to ban",
      "Write the nick to kick",
      "Write the modes to set",
    ])
      expect(obby.pageText).toContain(problem);
  });
});

describe("a long reason", () => {
  it.each([
    ["kick # bob $1-", "kick #chan bob "],
    ["ban -k # bob 2 $1-", "kick #chan bob "],
  ])("is cut in %s", async (command, start) => {
    const obby = await withScript(`alias go ${command}`);
    await obby.runCommand("go", `a${"é".repeat(400)}`);
    const line = obby.sent.find((sent) => sent.startsWith(start)) ?? "";
    const reason = line.slice(start.length);
    expect(reason).toMatch(/^aé+$/);
    const { length } = new TextEncoder().encode(reason);
    expect(length).toBeGreaterThan(LIMITS.messageBytes - 2);
    expect(length).toBeLessThanOrEqual(LIMITS.messageBytes);
  });
});
