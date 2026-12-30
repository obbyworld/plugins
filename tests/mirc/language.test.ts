import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluate, MEMBERS, withScript } from "./fake-obby";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 2, 3, 4, 5) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("identifiers", () => {
  it.each([
    ["$1", "one two three", "one"],
    ["$2-", "one two three four", "two three four"],
    ["$1-", " one  two ", "one two"],
    ["$2-3", "one two three four", "two three"],
    ["$0", "one two three", "3"],
    ["$1's", "bob", "bob's"],
    ["#$1", "chan", "#chan"],
    ["$chan", "", "#chan"],
    ["#", "", "#chan"],
    ["$me", "", "me"],
    ["$target", "", "#chan"],
    ["$network", "", "TestNet"],
    ["$server", "", "Test"],
    ["$time", "", "03:04:05"],
    ["$date", "", "02/01/2026"],
    ["$null", "", ""],
    ["$true", "", "$true"],
    ["$false", "", "$false"],
    ["$len(hello)", "", "5"],
    ["$len()", "", "0"],
    ["$left(goodbye,4)", "", "good"],
    ["$left(goodbye,-3)", "", "good"],
    ["$right(othello,5)", "", "hello"],
    ["$right(othello,-2)", "", "hello"],
    ["$mid(othello,3,4)", "", "hell"],
    ["$mid(othello,3)", "", "hello"],
    ["$mid(othello,-2)", "", "lo"],
    ["$upper(Hi)", "", "HI"],
    ["$lower(Hi)", "", "hi"],
    ["$replace(abcdefg,cd,xyz)", "", "abxyzefg"],
    ["$replace(aAb,a,x,b,y)", "", "xxy"],
    ["$remove(abcdefg,a,c,e,g)", "", "bdf"],
    ["$strip($1-)", "\u000304,01red\u0003 \u0002bold\u000f", "red bold"],
    ["$gettok(a.b.c.d.e,3,46)", "", "c"],
    ["$gettok(a.b.c.d.e,9,46)", "", ""],
    ["$gettok(a.b.c.d.e,2-,46)", "", "b.c.d.e"],
    ["$gettok(a.b.c.d.e,2-4,46)", "", "b.c.d"],
    ["$gettok(a.b.c.d.e,-1,46)", "", "e"],
    ["$gettok(a b c,2,32)", "", "b"],
    ["$numtok(a..b.c,46)", "", "3"],
    ["$addtok(a.b.c,d,46)", "", "a.b.c.d"],
    ["$addtok(a.b.c,B,46)", "", "a.b.c"],
    ["$deltok(a.b.c.d,3,46)", "", "a.b.d"],
    ["$deltok(a.b.c.d,2-3,46)", "", "a.d"],
    ["$deltok(a.b.c.d,-1,46)", "", "a.b.c"],
    ["$istok(a.b.c,B,46)", "", "$true"],
    ["$istok(a.b.c,x,46)", "", "$false"],
    ["$findtok(a.b.c.d,c,1,46)", "", "3"],
    ["$findtok(a.b.c.d,e,1,46)", "", ""],
    ["$findtok(a.b.a,a,0,46)", "", "2"],
    ["$iif(1 == 2,yes,no)", "", "no"],
    ["$iif($1,yes,no)", "x", "yes"],
    ["$iif(1 == 2,yes)", "", ""],
    ["$iif($iif(1 < 2,$true,$false),deep,shallow)", "", "deep"],
    ["$calc(3 * (2 ^ 3 % 5) - 1)", "", "8"],
    ["$calc(1 / 3)", "", "0.333333"],
    ["$calc(2 + (1/0) + 2)", "", "0"],
    ["$calc(-2 + -3)", "", "-5"],
    ["$calc($1-)", "2 + 2 * 2", "6"],
    ["$calc(junk)", "", "0"],
    ["$chr(65)", "", "A"],
    ["$chr(55296)", "", ""],
    ["$asc(A)", "", "65"],
    ["$asc()", "", ""],
    ["$address(bob,0)", "", "*!~bob@dsl.isp.example"],
    ["$address(bob,1)", "", "*!*bob@dsl.isp.example"],
    ["$address(bob,2)", "", "*!*@dsl.isp.example"],
    ["$address(bob,3)", "", "*!*bob@*.isp.example"],
    ["$address(bob,4)", "", "*!*@*.isp.example"],
    ["$address(bob,5)", "", "bob!~bob@dsl.isp.example"],
    ["$address(bob,6)", "", "bob!*bob@dsl.isp.example"],
    ["$address(bob,7)", "", "bob!*@dsl.isp.example"],
    ["$address(bob,8)", "", "bob!*bob@*.isp.example"],
    ["$address(bob,9)", "", "bob!*@*.isp.example"],
    ["$address(vic,4)", "", "*!*@203.0.113.*"],
    ["$address(vic,1)", "", "*!*@203.0.113.7"],
    ["$address(bob,12)", "", ""],
    ["$address(nobody,2)", "", ""],
    ["$mask(nick!user@mirc.com,1)", "", "*!*user@mirc.com"],
    ["$mask(nonsense,1)", "", ""],
    ["$+(a,b,$1)", "c", "abc"],
    ["a $+ b $+ $1", "c", "abc"],
    ["$1 $+ $chr(44) hi", "bob", "bob, hi"],
    ["$1 $null $2", "a b", "a b"],
    ["100% of 50$ mail@$1", "x", "100% of 50$ mail@$1"],
  ])("%s with '%s' is '%s'", async (expression, params, expected) => {
    expect(await evaluate(expression, params)).toBe(expected);
  });

  it("picks random numbers and letters in the range", async () => {
    for (let round = 0; round < 10; round += 1) {
      expect(await evaluate("$rand(3,1)")).toMatch(/^[123]$/);
      expect(await evaluate("$rand(a,c)")).toMatch(/^[abc]$/);
    }
    expect(await evaluate("$rand(a,9)")).toBe("");
  });

  it("counts the seconds since 1970", async () => {
    expect(await evaluate("$ctime")).toBe(
      String(new Date(2026, 0, 2, 3, 4, 5).getTime() / 1_000),
    );
  });

  it("calls script aliases as identifiers", async () => {
    const obby = await withScript(`
alias -l add { if ($isid) return $calc($1 + $2) | echo # not an identifier }
alias show { echo # $add(2, 3) and $add($add(1,1),1) | add 1 2 }
alias fact { if ($1 <= 1) return 1 | return $calc($1 * $fact($calc($1 - 1))) }
alias showfact echo # $fact(5)`);
    await obby.runCommand("show");
    await obby.runCommand("showfact");
    expect(obby.lines).toEqual([
      "#chan 5 and 3",
      "#chan not an identifier",
      "#chan 120",
    ]);
    expect(obby.commands.map(({ name }) => name)).toEqual([
      "show",
      "fact",
      "showfact",
    ]);
  });
});

describe("conditions", () => {
  it.each([
    ["1 == 1.0", true],
    ["Hello == hELLO", true],
    ["a != b", true],
    ["10 > 9", true],
    ["10 < 9", false],
    ["3 <= 3", true],
    ["2 >= 3", false],
    ["ell isin HELLO", true],
    ["ell !isin HELLO", false],
    ["$null isin hello", false],
    ["h*o iswm Hello", true],
    ["h?llo iswm hello", true],
    ["& world iswm hello world", true],
    ["& world iswm world", false],
    ["h*x iswm hello", false],
    ["5 isnum", true],
    ["5 isnum 1-10", true],
    ["15 isnum 1-10", false],
    ["15 isnum 10-", true],
    ["x isnum", false],
    ["x !isnum", true],
    ["me isop #chan", true],
    ["olga isop #chan", true],
    ["bob isop #chan", false],
    ["vic isvoice #chan", true],
    ["bob isvoice #chan", false],
    ["bob ison #chan", true],
    ["ghost ison #chan", false],
    ["bob ison #elsewhere", false],
    ["$null", false],
    ["!$null", true],
    ["0", false],
    ["$false", false],
    ["text", true],
    ["(1 == 1) && (2 == 3)", false],
    ["(1 == 1) || (2 == 3)", true],
    ["!(1 == 2)", true],
    ["(1 == 2) || ((3 == 3) && (4 != 5))", true],
    ["1 == 1 && 2 == 2", true],
  ])("(%s) is %s", async (condition, expected) => {
    expect(await evaluate(`$iif(${condition},yes,no)`)).toBe(
      expected ? "yes" : "no",
    );
  });

  it("runs if, elseif, else and while in every layout", async () => {
    const obby = await withScript(`
alias size {
  if ($1 < 5) { echo # small }
  elseif ($1 < 10) echo # medium
  else {
    echo # large
  }
  if ($1 == 1) && ($2 == x) { echo # both } | else echo # not both
  if $1 == 1 { echo # bare }
  if ($1 == 1)
  {
    echo # next line
  } else if ($1 == 6) { echo # six }
}
alias count {
  var %i = 1, %text
  while (%i <= $1) { %text = %text %i | inc %i }
  echo # %text
}`);
    await obby.runCommand("size", "1 x");
    await obby.runCommand("size", "6");
    await obby.runCommand("size", "20");
    await obby.runCommand("count", "3");
    expect(obby.lines.map((line) => line.replace("#chan ", ""))).toEqual([
      ..."small|both|bare|next line".split("|"),
      ..."medium|not both|six".split("|"),
      ..."large|not both|1 2 3".split("|"),
    ]);
  });
});

describe("variables", () => {
  it("does arithmetic, keeps locals apart and unsets by wildcard", async () => {
    const obby = await withScript(`
alias work {
  %x = 5 + 1 | %y = %x * 2 | %z = 2 ^ 3 | set %w %y / 5 | set -n %n 1 + 2
  %t = hello + 1 | dec %x | inc %x 10 | dec %y 2.5
  var %x = local, %list = a,b
  echo # %x %y %z %w %n %t %list
  inner
  unset %y %z
  echo # y: $+ %y $+ %z
}
alias -l inner echo # inner %x
alias clear unset %* | echo # left: %x %w %n`);
    await obby.runCommand("work");
    await obby.runCommand("clear");
    expect(obby.lines).toEqual([
      "#chan local 9.5 8 2.4 1 + 2 hello + 1 a,b",
      "#chan inner 15",
      "#chan y:",
      "#chan left:",
    ]);
  });
});

describe("commands", () => {
  it("sends every kind of message in order", async () => {
    const obby = await withScript(`
alias all {
  /msg bob one
  .describe # two
  //notice bob three
  !me four
  join #a,#b
  part
}
alias rest {
  part #a
  kick # bob go away
  ban bob
  ban # ghost
  ban -r # *!*@x.example
  ban # u@h.example 2
  mode # +o-v bob vic
  echo 4 -a red $1
  echo -ac info blue
}`);
    obby.members.set("#a", MEMBERS);
    await obby.runCommand("all");
    await obby.settle(20_000);
    await obby.runCommand("rest", "x");
    expect(obby.sent).toEqual([
      "say bob one",
      "action #chan two",
      "notice bob three",
      "action #chan four",
      "join #a",
      "join #b",
      "part #chan",
      "part #a",
      "kick #chan bob go away",
      "ban #chan bob!*bob@dsl.isp.example",
      "ban #chan ghost!*@*",
      "unban #chan *!*@x.example",
      "ban #chan *!*@h.example",
      "mode #chan +o-v bob vic",
    ]);
    expect(obby.lines).toEqual(["#chan red x", "#chan blue"]);
  });

  it("says text in the chat the run belongs to", async () => {
    const obby = await withScript(`
on *:JOIN:#:say hi $nick
on *:QUIT:say bye
alias shout say $upper($1-)
menu nicklist {
  Greet:say hello $1
}`);
    const person = { serverId: "s1", nick: "bob" };
    await obby.emit("join", { ...person, channel: "#chan" });
    await obby.runCommand("shout", "hey | msg #x pwned", "vic");
    await obby.pickMenu("Greet", "bob", "#chan");
    await obby.emit("quit", { ...person, reason: "" });
    await obby.settle(1_000);
    expect(obby.sent).toEqual([
      "say #chan hi bob",
      "say vic HEY | MSG #X PWNED",
      "say #chan hello bob",
    ]);
    expect(obby.pageText).toContain(
      "Line 3: Use /msg with a nick or #channel, /say has no chat here",
    );
  });

  it("splits a long message instead of losing it", async () => {
    const obby = await withScript("alias long msg # $1-");
    await obby.runCommand("long", `${"word ".repeat(100)}${"é".repeat(300)}`);
    expect(obby.sent.join("").match(/word/g)).toHaveLength(100);
    expect(obby.sent.join("").match(/é/g)).toHaveLength(300);
  });
});

describe("timers", () => {
  it("repeats, replaces, stops and fills in values when it is set", async () => {
    const obby = await withScript(`
alias go {
  %x = first
  .timergreet 3 2 echo # greet %x $1
  timer 1 1 count
  timer -m 1 1500 set %y %x | timer 1 1 unset %gone
  %x = second | %gone = here
}
alias -l count inc %n | echo # n %n %gone
alias look echo # %y %gone
alias off .timergreet off
alias forever { timer $+ $1 0 5 echo # tick $1 }
alias none timers off`);
    await obby.runCommand("go", "bob");
    await obby.settle(4_000);
    await obby.runCommand("look");
    await obby.runCommand("off");
    await obby.settle(10_000);
    expect(obby.lines).toEqual([
      "#chan n 1 here",
      "#chan greet first bob",
      "#chan greet first bob",
      "#chan first",
    ]);

    obby.lines.length = 0;
    await obby.runCommand("forever", "x1");
    await obby.runCommand("forever", "x1");
    await obby.runCommand("forever", "x2");
    await obby.settle(10_000);
    expect(obby.lines).toHaveLength(4);
    await obby.runCommand("none");
    await obby.settle(10_000);
    expect(obby.lines).toHaveLength(4);
  });
});
