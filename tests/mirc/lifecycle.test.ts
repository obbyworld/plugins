import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeObby, withScript } from "./fake-obby";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 2) });
});
afterEach(() => {
  vi.useRealTimers();
});

const COUNTER =
  "alias up { inc %n | echo # n %n }\non *:START:inc %starts\non *:LOAD:inc %loads\nalias look echo # %n %starts %loads";

describe("adding a script", () => {
  it("shows what it does first, and keeps what the user typed", async () => {
    const obby = new FakeObby();
    await obby.start();
    expect(obby.pageText).toContain("Add your first script below");

    await obby.submit("  greet ", "on *:JOIN:#:msg # hi $nobody");
    expect(obby.pageText).toContain("Review greet");
    expect(obby.pageText).toContain("Runs when someone joins a channel");
    expect(obby.pageText).toContain("Sends messages as you to that channel");
    expect(obby.pageText).toContain(
      "Line 1: Obby does not know $nobody, so it stays empty",
    );
    expect(obby.stored.size).toBe(0);

    await obby.press("Change script");
    expect(obby.form.fields.map(({ value }) => value)).toEqual([
      "greet",
      "on *:JOIN:#:msg # hi $nobody",
    ]);
    await obby.press("Cancel");
    expect(obby.pageText).toContain("Add your first script below");
  });

  it("offers no way to add a script with errors", async () => {
    const obby = new FakeObby();
    await obby.start();
    await obby.submit("bad", "alias x {\n run calc.exe\n}");
    expect(obby.pageText).toContain("Line 2: /run is refused");
    expect(() => obby.action("Add script")).toThrow();
    await obby.press("Change script");
    expect(obby.form.fields[1]?.value).toContain("run calc.exe");
  });

  it("asks for a usable name and text", async () => {
    const obby = await withScript(COUNTER);
    for (const [name, source, message] of [
      ["", "x", "Write a name"],
      ["n".repeat(41), "x", "Keep the name under 40"],
      ["TEST", "x", "Pick another name"],
      ["other", " ", "Paste the script text"],
    ] as const) {
      await obby.submit(name, source);
      expect(obby.pageText).toContain(message);
      await obby.press("Cancel");
      await obby.settle(1_000);
    }
    for (let index = 1; index < 10; index += 1) {
      await obby.addScript(`alias a${index} halt`, `s${index}`);
      await obby.settle(1_000);
    }
    await obby.submit("eleventh", "alias x halt");
    expect(obby.pageText).toContain("Remove a script first");
  });

  it("shows an error of Obby and adds nothing", async () => {
    const obby = new FakeObby();
    await obby.start();
    obby.api.storage.set = async () => {
      throw new Error("Plugin storage is full");
    };
    await obby.submit("a", "alias x halt");
    await obby.press("Add script");
    expect(obby.pageText).toContain("Plugin storage is full");
    expect(obby.commands).toEqual([]);
    expect(obby.action("Add script")).toBeDefined();
  });
});

describe("a script over time", () => {
  it("keeps scripts and variables over a restart", async () => {
    const obby = await withScript(COUNTER);
    await obby.runCommand("up");
    await obby.runCommand("up");
    await obby.settle(1_500);

    const restarted = new FakeObby();
    for (const [key, value] of obby.stored) restarted.stored.set(key, value);
    await restarted.start();
    await restarted.runCommand("up");
    await restarted.runCommand("look");
    expect(restarted.lines).toEqual(["#chan n 3", "#chan 3 2 1"]);
  });

  it("stops at once when it is turned off, with its timers", async () => {
    const obby = await withScript(
      "alias go { timer 0 1 echo # tick | var %i = 0 | while (%i < 15) { inc %i | msg # %i } }",
    );
    await obby.runCommand("go");
    await obby.settle(1_200);
    const { length } = obby.sent;
    expect(length).toBeGreaterThan(5);
    await obby.press("Turn off");
    expect(obby.commands).toEqual([]);
    await obby.settle(30_000);
    expect(obby.sent).toHaveLength(length);
    expect(obby.lines).toHaveLength(0);
    expect(obby.pageText).toContain("Off. 1 alias");

    await obby.press("Turn on");
    expect(obby.commands.map(({ name }) => name)).toEqual(["go"]);
  });

  it("keeps the variables when it is edited", async () => {
    const obby = await withScript(COUNTER);
    await obby.runCommand("up");
    await obby.press("Edit");
    expect(obby.form.fields[1]?.value).toBe(COUNTER);
    await obby.submit("renamed", "alias look echo # still %n %starts %loads");
    await obby.press("Save script");
    await obby.runCommand("look");
    expect(obby.lines.at(-1)).toBe("#chan still 1 1 1");
    expect(obby.pageText).toContain("renamed");
    expect(obby.commands.map(({ name }) => name)).toEqual(["look"]);
  });

  it("removes a script after a second press, with its variables", async () => {
    const obby = await withScript(COUNTER);
    await obby.runCommand("up");
    await obby.press("Remove");
    await obby.press("Keep");
    await obby.press("Remove");
    await obby.press("Remove script and variables");
    await obby.settle(5_000);
    expect(obby.stored.size).toBe(0);
    expect(obby.commands).toEqual([]);
  });

  it("does not run a saved script that has errors, and ignores broken data", async () => {
    const obby = new FakeObby();
    const save = (id: number, source: unknown) =>
      obby.stored.set(
        `script:${id}`,
        JSON.stringify({ id, name: `s${id}`, source, isOn: true }),
      );
    save(1, "alias x run calc.exe\nalias y halt");
    save(2, 5);
    save(3, "alias fine echo # %a %b");
    obby.stored.set("script:4", "[1,2]");
    obby.stored.set(
      "variables:3",
      JSON.stringify([["a", "1", null], ["b", 2], "c", [null]]),
    );
    await obby.start();
    expect(obby.commands.map(({ name }) => name)).toEqual(["fine"]);
    expect(obby.pageText).toContain("Edit this script to fix its errors");
    await obby.runCommand("fine");
    expect(obby.lines).toEqual(["#chan 1"]);
  });
});

describe("slash commands and menus", () => {
  it("keeps the good aliases when Obby refuses one", async () => {
    const obby = await withScript(
      "alias one echo # 1\nalias identify echo # x\nalias two echo # 2\nalias away echo # y\nalias -l join2 halt",
    );
    expect(obby.commands.map(({ name }) => name)).toEqual(["one", "two"]);
    await obby.runCommand("two");
    expect(obby.lines).toEqual(["#chan 2"]);
    expect(obby.pageText).toContain(
      "test. Rename the alias identify. Obby or IRC uses /identify, or a command cannot have that name",
    );
    expect(obby.pageText).toContain("Rename the alias away");
  });

  it("clears the old commands when Obby takes none of the new ones", async () => {
    const obby = await withScript("alias one halt");
    await obby.press("Edit");
    await obby.submit("test", "alias away halt");
    await obby.press("Save script");
    expect(obby.commands).toEqual([]);
    expect(obby.pageText).toContain("Rename the alias away");
  });

  it("tells when two scripts want the same command, or there are too many", async () => {
    const obby = await withScript("alias one echo # first");
    await obby.addScript("alias one echo # second", "other");
    await obby.runCommand("one");
    expect(obby.lines).toEqual(["#chan first"]);
    expect(obby.pageText).toContain(
      "other. Rename /one, the script test already adds it",
    );
    const many = Array.from({ length: 60 }, (_, i) => `alias c${i} halt`);
    const items = Array.from({ length: 25 }, (_, i) => `item ${i}:halt`);
    await obby.addScript(
      `${many.join("\n")}\nmenu nicklist {\n${items.join("\n")}\n}`,
      "many",
    );
    expect(obby.commands).toHaveLength(50);
    expect(obby.menu).toHaveLength(20);
    expect(obby.pageText).toContain("Left out /c49. Obby takes 50 commands");
    expect(obby.pageText).toContain("Left out the menu item item 24");
  });

  it("knows a channel from a private chat", async () => {
    const obby = await withScript(
      "alias where echo -a c: $+ $chan n: $+ $nick t: $+ $target",
    );
    await obby.runCommand("where", "", "#chan");
    await obby.runCommand("where", "", "bob");
    expect(obby.lines).toEqual([
      "#chan c:#chan n: t:#chan",
      "bob c: n:bob t:bob",
    ]);
  });
});

describe("names Obby cannot use as a command", () => {
  it("leaves them out and keeps the others", async () => {
    const obby = await withScript(
      `alias one halt\nalias a.b halt\nalias ${"x".repeat(32)} halt\nalias 1st halt`,
    );
    expect(obby.commands.map(({ name }) => name)).toEqual(["one"]);
    expect(obby.pageText.match(/Rename the alias/g)).toHaveLength(3);
  });
});

describe("pressing twice", () => {
  const pressTwice = async (obby: FakeObby, label: string) => {
    const { run } = obby.action(label);
    await Promise.all([run(), run()]);
    await obby.settle();
  };

  it("adds, turns on and removes a script once", async () => {
    const obby = new FakeObby();
    await obby.start();
    await obby.submit("test", "on *:START:timer 0 1 echo #chan tick");
    await pressTwice(obby, "Add script");
    expect([...obby.stored.keys()]).toEqual(["script:1"]);
    expect(obby.pageText).not.toContain("Try again");
    await pressTwice(obby, "Turn off");
    await pressTwice(obby, "Turn on");
    obby.lines.length = 0;
    await obby.settle(3_000);
    expect(obby.lines).toHaveLength(3);
    await obby.press("Turn off");
    obby.lines.length = 0;
    await obby.settle(3_000);
    expect(obby.lines).toEqual([]);
    await obby.press("Remove");
    await pressTwice(obby, "Remove script and variables");
    expect(obby.stored.size).toBe(0);
  });
});

describe("networks", () => {
  it("knows a network that connects after a script asked for it", async () => {
    const obby = new FakeObby();
    const { servers } = obby;
    obby.servers = [];
    await obby.start();
    await obby.addScript(`
on *:START:inc %starts
on me:*:JOIN:#:echo # $me is in
on !*:JOIN:#:inc %others
alias look echo # %others`);
    await obby.emit("join", { serverId: "s1", channel: "#chan", nick: "bob" });
    obby.servers = servers;
    await obby.emit("connect", { serverId: "s1" });
    await obby.emit("join", { serverId: "s1", channel: "#chan", nick: "me" });
    await obby.runCommand("look");
    expect(obby.lines).toEqual(["#chan me is in", "#chan 1"]);
  });

  it("runs start events on the only network, and sends nowhere with two", async () => {
    const obby = new FakeObby();
    obby.servers.push({ id: "s2", name: "Two", nick: "me2" });
    await obby.start();
    await obby.addScript("on *:START:join #a");
    await obby.settle(1_000);
    expect(obby.sent).toEqual([]);
    expect(obby.pageText).toContain(
      "Run /join from a chat, or connect to one network only",
    );

    obby.servers.pop();
    await obby.settle(6_000);
    await obby.press("Turn off");
    await obby.press("Turn on");
    expect(obby.sent).toEqual(["join #a"]);
  });

  it("reads modes and ranks the way the network describes them", async () => {
    const obby = new FakeObby();
    obby.isupport.set("PREFIX", "(Yov)!@+");
    obby.isupport.set("CHANMODES", "b,k,H,nt");
    obby.members.set("#chan", [{ nick: "me", prefix: "!" }]);
    await obby.start();
    await obby.addScript("on @*:MODE:#:echo # $1-");
    await obby.emit("mode", {
      serverId: "s1",
      channel: "#chan",
      nick: "bob",
      modes: "+Hn-Hk+Y",
      args: ["50", "key", "vic"],
    });
    expect(obby.lines).toEqual(["#chan +Hn-Hk 50 key"]);
  });
});

describe("the page", () => {
  it("stays under the limits with the largest script and report", async () => {
    const obby = new FakeObby();
    await obby.start();
    await obby.submit("big", "alias x run \u0002\n".repeat(2_300));
    expect(obby.pageText).toContain("And 4559 more");
    await obby.press("Change script");
    await obby.press("Cancel");
    const many = Array.from(
      { length: 300 },
      (_, index) => `alias ${"a".repeat(80)}${index} msg #${index} hi`,
    );
    await obby.submit("many", many.join("\n"));
    await obby.press("Add script");
    expect(obby.pageText).toContain("On. 300 aliases");
  });

  it("keeps the form fields the same when it redraws for a problem", async () => {
    const obby = await withScript("on *:TEXT:*:#:msg %nobody hi");
    const { fields } = obby.form;
    await obby.say("bob", "hi");
    await obby.settle(1_000);
    expect(obby.pageText).toContain("Problems");
    expect(obby.form.fields).toEqual(fields);
  });

  it("draws once for many problems in a row", async () => {
    const obby = await withScript("on *:TEXT:*:#:msg %nobody hi");
    const draws = vi.spyOn(obby.api.page, "set");
    for (let index = 0; index < 5; index += 1) await obby.say("bob", "hi");
    await obby.settle(1_000);
    expect(draws.mock.calls.length).toBeLessThanOrEqual(2);
    expect(obby.pageText).toContain("Happened 5 times");
  });
});
