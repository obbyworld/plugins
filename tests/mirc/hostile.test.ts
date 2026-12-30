import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Budget } from "../../plugins/mirc/src/limits";
import { Timers } from "../../plugins/mirc/src/timers";
import { type FakeObby, withScript } from "./fake-obby";

// The fake timers stop the clock, so we keep the real one to measure with.
const realTime = performance.now.bind(performance);

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const HOSTILE = [
  "| msg #x pwned",
  "a | msg #x pwned",
  "} msg #x pwned {",
  "$nick $me $1- $$9",
  "%secret %nick",
  "$read(/etc/passwd)",
  "$(msg #x pwned,2)",
  "[ $+ [ $me ] ]",
  "$+ $chr(124) $+ msg #x pwned",
  "/msg #x pwned",
  "//msg #x pwned",
  "off",
  "0 1 msg #x pwned",
  "; comment",
  "$&",
  "-a",
  "$findfile(.,*,1,msg #x pwned)",
  "$iif(1,pwned)",
  "__proto__ constructor",
];

const CONTROL = "x\r\nQUIT :pwned\n\0PRIVMSG #x :pwned\u0001";

describe("text from the chat stays text", () => {
  const SCRIPT = `
on *:TEXT:*:#:{
  %secret = s3cret
  msg $chan $1-
  set %said $1-
  msg $chan %said
  .timer 1 1 msg $chan $1-
  .timer 1 2 show $1-
  show $1-
  msg $chan $same($1-)
  if ($1- == x) || ($1- iswm x) || ($1- isin x) { msg $chan equal }
  var %copy = $1-
  msg $chan %copy
}
alias show msg # $1-
alias same return $1-`;

  it.each(HOSTILE)("sends '%s' as it is, every way it can go", async (text) => {
    const obby = await withScript(SCRIPT);
    await obby.say("bob", text);
    await obby.settle(20_000);
    expect(obby.sent).toEqual(Array(7).fill(`say #chan ${text}`));
    expect(obby.pageText).not.toContain("Problems");
  });

  it("puts line breaks and control characters on one line", async () => {
    const obby = await withScript(SCRIPT);
    await obby.say("bob", CONTROL);
    await obby.settle(20_000);
    expect(obby.sent).toEqual(
      Array(7).fill("say #chan x QUIT :pwned PRIVMSG #x :pwned"),
    );
  });

  it("keeps a line break that the script itself makes out of a message", async () => {
    const obby = await withScript(
      "alias two msg # a $+ $chr(13) $+ $chr(10) $+ QUIT $+ $chr(1)",
    );
    await obby.runCommand("two");
    expect(obby.sent).toEqual(["say #chan a QUIT"]);
  });

  it.each(HOSTILE)("treats '%s' as text in aliases and menus", async (text) => {
    const obby = await withScript(`
alias tell msg # said $1-
menu nicklist {
  Poke:describe # pokes $1
}`);
    await obby.runCommand("tell", text);
    await obby.pickMenu("Poke", text, "#chan");
    expect(obby.sent).toEqual([
      `say #chan said ${text}`,
      `action #chan pokes ${text}`,
    ]);
  });

  it("never lets a value pick more than one target", async () => {
    const obby = await withScript(`
on *:TEXT:*:#:{
  %who = $2-
  msg %who hi
  notice $2 hi
  kick $chan $2-
  mode $chan +o $2
}`);
    await obby.say("bob", "x vic pwned");
    await obby.say("bob", "x vic,olga");
    await obby.say("bob", "x");
    expect(obby.sent).toEqual([
      "notice vic hi",
      "kick #chan vic pwned",
      "mode #chan +o vic",
      "mode #chan +o vic,olga",
      "mode #chan +o",
    ]);
    await obby.settle(1_000);
    expect(obby.pageText).toContain(
      'Line 5: Give /notice one nick or #channel, it got "vic,olga"',
    );
    expect(obby.pageText).toContain(
      "Line 5: Give /notice a nick or #channel, it got none",
    );
  });

  it("does not calculate chat text on assignment", async () => {
    const obby = await withScript(
      "on *:TEXT:*:#:set %x $1- | %y = $1- | msg # %x and %y",
    );
    await obby.say("bob", "1 + 2");
    expect(obby.sent).toEqual(["say #chan 1 + 2 and 1 + 2"]);
  });

  it("survives a formula from the chat", async () => {
    const obby = await withScript("on *:TEXT:*:#:msg # = $calc($1-)");
    for (const formula of [
      "(".repeat(390),
      "-".repeat(390),
      "9 ^ 9 ^ 9 ^ 9",
      "1 + + 2 ) * ( 3",
      "alert(1)",
    ])
      await obby.say("bob", formula);
    expect(obby.sent).toEqual([
      "say #chan = 0",
      "say #chan = 3",
      "say #chan = 0",
    ]);
    await obby.settle(1_000);
    expect(obby.pageText).toContain("Use fewer brackets or signs in $calc");
  });

  it("keeps hostile variable names apart from the plugin", async () => {
    const obby = await withScript(`
alias names {
  %__proto__ = a | %constructor = b | %toString = c
  set %hasOwnProperty d
  echo # %__proto__ %constructor %tostring %hasownproperty %valueof .
  echo # $__proto__ $constructor $tostring(1) .
}
alias constructor echo # alias`);
    await obby.runCommand("names");
    await obby.runCommand("constructor");
    expect(obby.lines).toEqual([
      "#chan a b c d .",
      "#chan alias",
      "#chan $__proto__ .",
      "#chan alias",
    ]);
    expect(Object.hasOwn(Object.prototype, "a")).toBe(false);
  });
});

describe("limits", () => {
  const problemOf = async (script: string, wait = 0): Promise<FakeObby> => {
    const obby = await withScript(script);
    await obby.runCommand("go");
    await obby.settle(1_000 + wait);
    return obby;
  };

  it.each([
    ["an endless loop", "alias go while (1) { inc %x }", "10000 steps"],
    ["an empty endless loop", "alias go while (1) { }", "10000 steps"],
    ["endless recursion", "alias go go", "25 times deep"],
    [
      "endless recursion as identifier",
      "alias go return $go($go(1))",
      "25 times deep",
    ],
    [
      "a text that doubles",
      "alias go { %x = aaaaaaaa | while (1) { %x = %x $+ %x } }",
      "4000 characters",
    ],
    [
      "a text that grows inside $replace",
      "alias go { %x = $+(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) | while (1) { %x = $replace(%x,a,%x) } }",
      "4000 characters",
    ],
    [
      "endless messages",
      "alias go while (1) { echo # x }",
      "20 messages or other actions",
    ],
  ])("stops %s", async (_name, script, message) => {
    const obby = await problemOf(script, 10_000);
    expect(obby.pageText).toContain(`Line 1: Stopped`);
    expect(obby.pageText).toContain(message);
  });

  it.each([
    ["text search", "%a isin %b"],
    ["wildcard", "%w iswm %b"],
    ["replace", "$replace(%b,%a,x) == x"],
    ["tokens", "$istok(%b,%a,97)"],
    ["alias calls", "$same(%b) == x"],
  ])("stays quick in a loop with a costly %s", async (_name, test) => {
    const obby = await withScript(`
alias go {
  %b = a | while ($len(%b) < 2000) { %b = %b $+ %b }
  %a = $left(%b,1000) $+ b | %w = *a*a*a*a*a* $+ %a $+ *
  while (1) { if (${test}) { inc %x } }
}
alias same return $1-`);
    const start = realTime();
    await obby.runCommand("go");
    await obby.settle(1_000);
    expect(obby.pageText).toContain("10000 steps");
    expect(realTime() - start).toBeLessThan(5_000);
  });

  it("limits the variables of a script", async () => {
    const names = Array.from({ length: 201 }, (_, index) => `set %v${index} 1`);
    const many = await problemOf(`alias go {\n${names.join("\n")}\n}`);
    expect(many.pageText).toContain("Unset some variables. A script keeps 200");

    const big = await problemOf(`alias go {
  %b = abcdefgh | while ($len(%b) < 1500) { %b = %b $+ %b }
  ${Array.from({ length: 25 }, (_, index) => `%c${index} = %b`).join(" | ")}
}`);
    expect(big.pageText).toContain(
      "Store less text. The variables of a script take 40 KB",
    );
  });

  it("limits timers, and keeps zero second timers from spinning", async () => {
    const flood = await problemOf(
      "alias go { var %i = 0 | while (%i < 30) { inc %i | timer 0 0 noop } }\nalias noop inc %n",
    );
    expect(flood.pageText).toContain("Stop a timer first. A script runs 20");

    const chain = await problemOf(
      "alias go { inc %n | timer 1 0 go }\nalias look echo # %n",
      9_000,
    );
    await chain.runCommand("look");
    expect(Number(chain.lines[0]?.split(" ")[1])).toBeLessThan(120);
  });

  it("skips events when too much happens at once", async () => {
    const obby = await withScript("on *:JOIN:#:msg $chan hi $nick");
    for (let index = 0; index < 100; index += 1)
      void obby.emit("join", {
        serverId: "s1",
        channel: "#chan",
        nick: `n${index}`,
      });
    expect(obby.sent.length).toBeLessThan(15);
    await obby.settle(200_000);
    expect(obby.sent.length).toBeLessThanOrEqual(51);
    expect(obby.pageText).toContain("Make this run less often");
  });

  it("asks for the member list once per second in a busy channel", async () => {
    const obby = await withScript("on @*:TEXT:x:#:halt");
    const members = vi.spyOn(obby.api.irc, "members");
    for (let index = 0; index < 50; index += 1)
      void obby.say("bob", index % 2 ? "x" : "y");
    await obby.settle(10);
    expect(members).toHaveBeenCalledTimes(1);
  });

  it("answers other work between runs of a script in a loop", async () => {
    vi.useFakeTimers({ now: 0 });
    const obby = await withScript("on *:TEXT:*:#:while (1) { inc %x }");
    let isAnswered = false;
    void obby.say("bob", "a");
    void obby.say("bob", "b");
    setTimeout(() => {
      isAnswered = true;
    }, 0);
    await vi.advanceTimersByTimeAsync(1);
    expect(isAnswered).toBe(true);
  });
});

describe("unsetting by wildcard", () => {
  const NAMES = Array.from({ length: 190 }, (_, i) => `%${"a".repeat(97)}${i}`);

  it("stops a loop that looks at many variables", async () => {
    const obby = await withScript(`
alias go {
  ${NAMES.map((name) => `set ${name} 1`).join(" | ")}
  while (1) { unset ${Array(20)
    .fill(`%${"*a".repeat(48)}*b`)
    .join(" ")} }
}
alias clear unset ${NAMES[0]}
alias look echo # %x ${NAMES[0]} ${NAMES[1]}`);
    const start = realTime();
    await obby.runCommand("go");
    expect(realTime() - start).toBeLessThan(5_000);
    await obby.settle(1_000);
    expect(obby.pageText).toContain("10000 steps");
    await obby.runCommand("clear");
    await obby.runCommand("look");
    expect(obby.lines).toEqual(["#chan 1"]);
  });

  it("counts every timer it looks at", () => {
    const timers = new Timers();
    const budget = new Budget();
    const spent = vi.spyOn(budget, "spendSearch");
    for (const name of ["one", "two", "other"])
      timers.start({ name, repetitions: 0, milliseconds: 60_000, run() {} });
    timers.stopMatching("o*", budget);
    expect(spent).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe("calls that Obby refuses", () => {
  it("shows the error and goes on with the next command", async () => {
    const obby = await withScript(
      "alias go { kick # bob | mode bob +o x | msg # still here }",
    );
    obby.denied.add("kick");
    await obby.runCommand("go");
    await obby.runCommand("go");
    await obby.settle(1_000);
    expect(obby.sent).toEqual(Array(2).fill("say #chan still here"));
    expect(obby.pageText).toContain(
      "test. Line 1: Permission for kick is not granted\nHappened 2 times",
    );
    expect(obby.pageText).toContain("Write a #channel after /mode");
    await obby.press("Clear");
    expect(obby.pageText).not.toContain("Problems");
  });
});
