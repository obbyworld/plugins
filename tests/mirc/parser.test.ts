import { describe, expect, it } from "vitest";
import { SCRIPT_LIMITS } from "../../plugins/mirc/src/limits";
import { parseScript } from "../../plugins/mirc/src/parser";
import {
  compileSimpleRegex,
  compileWildcard,
  isMatch,
} from "../../plugins/mirc/src/pattern";
import { summarize } from "../../plugins/mirc/src/summary";

const errorsOf = (source: string): string[] =>
  parseScript(source).errors.map(({ line, message }) => `${line}: ${message}`);

const warningsOf = (source: string): string[] =>
  parseScript(source).warnings.map(
    ({ line, message }) => `${line}: ${message}`,
  );

describe("refused parts", () => {
  it.each([
    "run calc.exe",
    "exit",
    "dll x.dll y",
    "write f.txt $1-",
    "remove f.txt",
    "load -rs x.mrc",
    "unload -rs x.mrc",
    "sockopen x host 80",
    "sockwrite x y",
    "dialog -m x y",
    "window @x",
    "raw QUIT",
    "quote QUIT",
    "scid 1",
    "scon 1",
    "goto next",
    "haltdef",
    "msg # $read(f.txt)",
    "msg # $dll(x,y,z)",
    "msg # $findfile(.,*,1)",
    "msg # $eval(%x,2)",
    "msg # $(%x,2)",
    "msg # $sockname",
    "msg # %x [ $+ $1 ]",
    "msg # [ $1 ]",
    "msg # $?",
    "timer 1 1 msg # $!me",
    "%cmd foo",
    "$1-",
    "$1 foo",
    "ms $+ g # hi",
    "msg$1 # hi",
    ". $1-",
    "timer 1 1 $1-",
    "timer 1 1 %cmd",
    "timer 1 1 run calc.exe",
    "timer 1 1 timer 1 1 msg # a",
    "timer 1 1 if (1) msg # a",
    "if (1) run calc.exe",
    "while (0) { exit }",
    "set %a $+ $1 5",
    "set $1 5",
    "inc % $+ x",
    "unset $1",
  ])("refuses '%s' with its line", (command) => {
    const errors = errorsOf(`\nalias x {\n  ${command}\n}`);
    expect(errors.length).toBeGreaterThan(0);
    for (const error of errors) expect(error).toMatch(/^3: /);
  });

  it("refuses them in every kind of body", () => {
    expect(
      errorsOf(`on *:TEXT:*:#:run a
menu nicklist {
  A:run b
  B {
    run c
  }
}
alias c { if (1) { msg # a } else { run d } }`),
    ).toHaveLength(4);
  });
});

describe("mistakes", () => {
  it.each([
    ["alias x {\n  msg # hi", "1: Close the { of this part with a }"],
    [
      "alias x {\n  msg # hi\nalias y { msg # a }",
      "1: Close the { of this part with a }",
    ],
    ["alias x { msg # hi } }", "1: Remove this extra }"],
    ["alias x msg #", "1: Write /msg <nick or #channel> <text>"],
    ["alias x kick # ", "1: Write /kick <#channel> <nick> [reason]"],
    ["alias x if (1 == 2 { msg # a }", "1: Close the bracket of this test"],
    ["alias x if (1 == ) msg # a", "1: Write a value after =="],
    ["alias x if () msg # a", "1: Write a test between the brackets"],
    ["alias x if (1)", "1: Write a command or a { block } here"],
    ["alias x else msg # a", "1: Write an if before this else"],
    ["alias x echo $left(a", "1: Close the bracket after $left("],
    ["alias x echo $left(a)", "1: Give $left 2 values, it has 1"],
    ["alias x echo $time(HH)", "1: Obby reads $time without brackets only"],
    ["alias x if ($1 isreg #) msg # a", "1: Write a test such as"],
    [
      "alias x if (1 == 1 && 2 == 2 || 3 == 3) msg # a",
      "1: Put brackets around",
    ],
    ["alias x frobnicate", "1: Obby does not know /frobnicate"],
    ["alias x timer 1 5", "1: Write /timer"],
    ["alias x timer off", "1: Name the timer to stop"],
    ["alias x set -u %x 1", "1: Add the seconds to /set -u"],
    ["alias x set -z %x 1", "1: Remove -z from /set"],
    ["alias x ban -u # bob", "1: Add the seconds to /ban -u"],
    ["alias x ban -ku0 # bob", "1: Add the seconds to /ban -u"],
    ["alias x ban -ku2592001 # bob", "1: Set /ban -u to 30 days or less"],
    [`alias x unset %${"n".repeat(101)}`, "1: Write the variables to unset"],
    ["alias x msg # a\nalias X msg # b", "2: Rename this alias"],
    ["alias", "1: Name the alias"],
    ["on *:TEXT:hello", "1: Write the event as"],
    ["on *:TEXT::#:msg # a", "1: Write the text to match"],
    ["on *:TEXT:*:here:msg # a", "1: Write the place as"],
    ["on *:JOIN:?:msg # a", "1: Write the place as"],
    ["on *:TEXT:%match:#:msg # a", "1: Write the match text out"],
    ["on $*:TEXT:/(a+)+$/:#:msg # a", "1: Obby runs only simple patterns"],
    ["on @*:QUIT:msg # a", "1: Remove the @"],
    ["menu nicklist {\n  A:msg # a", "1: Close the { of this menu"],
    ["menu nicklist {\n  $$1:msg # a\n}", "2: Write the menu label"],
    ["/* open", "1: Close this comment"],
    ["#group on", "1: Obby has no script groups"],
    ["[script]", "1: Paste the script as mIRC shows it"],
    ["n0=on *:TEXT:*:#:msg # a", "1: Paste the script as mIRC shows it"],
    ["hello there", "1: Start each part with on, alias or menu"],
    ["", "1: Write an on event, an alias or a menu"],
    [
      "x".repeat(SCRIPT_LIMITS.scriptBytes + 1),
      "1: Keep the script under 40 KB",
    ],
  ])("'%s' says where and what", (source, message) => {
    expect(errorsOf(source).join("\n")).toContain(message);
  });

  it("finds every mistake in one go, without follow-up errors", () => {
    expect(
      errorsOf(`alias a {
  if ($1 {
    msg # a
  }
  else { msg # b }
  frob
  msg # fine
}
on *:TEXT:*:#:nope`),
    ).toEqual([
      "2: Close the bracket of this test",
      "6: Obby does not know /frob, and this script has no alias with that name",
      "9: Obby does not know /nope, and this script has no alias with that name",
    ]);
  });

  it("warns about parts that do less than in mIRC", () => {
    expect(
      warningsOf(`on ^*:TEXT:*:#:msg # $foo a$nick
on 10:JOIN:#:run anything
on *:INPUT:#:{
  haltdef
}
ctcp *:PING:*:msg # a
menu channel,status {
  A:join #a key
}
alias msg return $chan(#).topic`).map((warning) =>
        warning.replace(/(,| so| In a).*/, ""),
      ),
    ).toEqual([
      "1: Obby always shows the original line",
      "1: Obby does not know $foo",
      "1: $nick stays plain text here. Write $+ with spaces before it to fill it in",
      "2: Obby has no user levels",
      "3: Obby has no on INPUT event",
      "6: Obby has no ctcp events",
      "7: Obby has no plugin menu on a channel",
      "7: Obby has no status menu",
      "8: Obby joins without the channel key",
      "10: Obby does not know $chan().topic",
      "10: Rename this alias.",
    ]);
  });

  it("never throws or hangs on garbage", () => {
    const pieces = [
      ..."{ } ( ) | $ % # $+ $( $$ && || ! ; /* */ $& : . , [ ] = == \n".split(
        " ",
      ),
      ..."on *:TEXT:*:#: alias x menu nicklist { if while else msg timer 1 set %x $iif( $left(a,".split(
        " ",
      ),
    ];
    let seed = 7;
    const random = (size: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % size;
    };
    for (let round = 0; round < 3_000; round += 1) {
      const source = Array.from(
        { length: random(40) },
        () => pieces[random(pieces.length)],
      ).join(random(2) ? " " : "");
      const { program, errors } = parseScript(source);
      summarize(program);
      for (const { line } of errors) expect(line).toBeGreaterThan(0);
    }
  });

  it.each([
    ["brackets", `alias x if ${"(".repeat(39_000)}`],
    ["closed brackets", `alias x if ${"(".repeat(9_000)}1${")".repeat(9_000)}`],
    [
      "identifiers",
      `alias x echo ${"$len(".repeat(7_000)}${")".repeat(4_000)}`,
    ],
    ["ifs", `alias x ${"if (1) ".repeat(5_000)} msg # a`],
    ["blocks", `alias x ${"{ ".repeat(15_000)}${"} ".repeat(4_000)}`],
    ["tests", `alias x if ${"(1)&&".repeat(7_900)}(1) msg # a`],
    ["broken parts", "alias {\n".repeat(4_900)],
    ["open identifiers", `alias x echo ${"$len( ".repeat(6_600)}`],
    ["a long pattern", `on *:TEXT:${"*a".repeat(19_000)}:#:msg # a`],
    ["regex slashes", `on $*:TEXT:${"/a".repeat(19_000)}:#:msg # a`],
  ])("reads hostile %s quickly", (_name, source) => {
    const start = performance.now();
    parseScript(source);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("comments and continued lines", () => {
  it("keeps line numbers right", () => {
    expect(
      errorsOf(`; note\r
/* a
   b */
alias x { ; note { here
  echo # one $&
    two $&
    three
  ; msg # hidden | run a
  bad
}`),
    ).toEqual([expect.stringMatching(/^9: /)]);
  });
});

describe("patterns", () => {
  it.each([
    ["*", "", true],
    ["hello", "HELLO", true],
    ["hello", "hello there", false],
    ["*lo*", "hello there", true],
    ["a*b*c", "aXbXbc", true],
    ["a*b*c", "aXcXb", false],
    ["& &", "two words", true],
    ["& &", "three little words", false],
    ["*(a+)+$*", "x(a+)+$x", true],
    ["?", "", false],
  ])("wildcard '%s' on '%s'", (pattern, text, expected) => {
    expect(isMatch(compileWildcard(pattern), text)).toBe(expected);
  });

  it.each([
    ["/^!slap/i", "!SLAP bob", true],
    ["/^!slap/i", "a !slap", false],
    ["/^!slap .+$/", "!slap b", true],
    ["/^!slap .+$/", "!slap ", false],
    ["m/bye$/i", "good BYE", true],
    ["/a\\.b/", "a.b", true],
    ["/a\\.b/", "axb", false],
    ["/Hello/", "hello", false],
    ["/what\\?/", "what?", true],
  ])("simple regex %s on '%s'", (pattern, text, expected) => {
    expect(isMatch(compileSimpleRegex(pattern), text)).toBe(expected);
  });

  it("does not slow down on a hostile text", () => {
    const start = performance.now();
    isMatch(compileWildcard(`${"*a".repeat(50)}*b`), "a".repeat(4_000));
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe("summary", () => {
  it("says everything a script can do, in plain words", () => {
    const { program, errors } = parseScript(`
on *:TEXT:!slap *:#:describe $chan slaps $2
on @!*:JOIN:#a,#b:.timer 1 5 mode $chan +v $nick
on *:NOTICE:*:?:msg $nick hi | msg #log $1- | msg %who x
on me:*:PART:#:echo hm
on *:TEXT:bye:#a,?:halt
on *:START:halt
alias slap { if ($1) { while (0) { join #x,#y } } | hidden }
alias -l hidden kick # $1 | ban -k $1
menu query { 
  Ask.me:notice $1 hi
}`);
    expect(errors).toEqual([]);
    const summary = summarize(program);
    expect(summary.effects).toEqual([
      { lead: "Sends actions as you to", items: ["that channel"] },
      { lead: "Changes modes in", items: ["that channel"] },
      {
        lead: "Sends messages as you to",
        items: [
          "the person it is about",
          "#log",
          "a chat the script picks while it runs",
        ],
      },
      { lead: "Shows lines only you can see in", items: ["that chat"] },
      { lead: "Joins", items: ["#x", "#y"] },
      { lead: "Kicks people from", items: ["that channel"] },
      { lead: "Bans and kicks people from", items: ["that chat"] },
      {
        lead: "Sends notices as you to",
        items: ["a chat the script picks while it runs"],
      },
      { lead: "Runs commands later with a timer", items: [] },
      { lead: "Needs the permission to read private messages", items: [] },
      {
        lead: "Needs the permission to kick, ban and change modes",
        items: [],
      },
    ]);
    expect(summary.starts).toEqual([
      {
        lead: "Runs when someone says",
        items: ['"!slap *" in a channel', '"bye" in #a or a private chat'],
      },
      {
        lead: "While you are op there, runs when someone else joins",
        items: ["#a or #b"],
      },
      {
        lead: "Runs when someone sends the notice",
        items: ["anything in a private chat"],
      },
      { lead: "Runs when your own nick leaves", items: ["a channel"] },
      { lead: "Runs each time Obby starts the script", items: [] },
      { lead: "Adds", items: ["/slap"] },
      { lead: "Adds to the member menu", items: ['"Ask.me"'] },
    ]);
  });
});
