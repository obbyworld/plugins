import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withScript } from "./fake-obby";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 0, 2, 13, 4, 5) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("real world scripts", () => {
  it("slaps from chat, from a slash command and from nested menus", async () => {
    const obby = await withScript(`
; classic slap
on *:TEXT:!slap *:#:{
  if ($2 == $me) { msg $chan Nice try, $nick $+ ! | halt }
  describe $chan slaps $2 around a bit with a large trout
}
alias slap { me slaps $$1 around with $iif($2,$2-,a large trout) }
menu nicklist,channel {
  Slap
  .Trout:/me slaps $$1 with a trout
  .More
  ..Haddock:{
    me prods $1 with a haddock
    if ($1 isop #) echo -a careful, $1 is op
  }
  -
  Whois ?:msg $1 who are you
}`);
    await obby.say("bob", "!slap vic");
    await obby.say("bob", "!slap me");
    await obby.say("bob", "!slap");
    expect(obby.sent).toEqual([
      "action #chan slaps vic around a bit with a large trout",
      "say #chan Nice try, bob!",
    ]);

    obby.sent.length = 0;
    await obby.runCommand("slap", "bob");
    await obby.runCommand("slap", "bob a wet noodle");
    await obby.runCommand("slap", "");
    expect(obby.sent).toEqual([
      "action #chan slaps bob around with a large trout",
      "action #chan slaps bob around with a wet noodle",
    ]);

    obby.sent.length = 0;
    expect(obby.menu.map(({ label }) => label)).toEqual([
      "Slap > Trout",
      "Slap > More > Haddock",
      "Whois ?",
    ]);
    await obby.pickMenu("Slap > More > Haddock", "olga", "#chan");
    await obby.pickMenu("Whois ?", "vic");
    expect(obby.sent).toEqual([
      "action #chan prods olga with a haddock",
      "say vic who are you",
    ]);
    expect(obby.lines).toEqual(["#chan careful, olga is op"]);
  });

  it("greets on join, but not itself, and only in its channel", async () => {
    const obby = await withScript(
      "on !*:JOIN:#chan,#other:/msg $chan Welcome to $chan $nick $+ , it is $time on $date",
    );
    await obby.emit("join", { serverId: "s1", channel: "#Chan", nick: "bob" });
    await obby.emit("join", { serverId: "s1", channel: "#chan", nick: "me" });
    await obby.emit("join", { serverId: "s1", channel: "#third", nick: "bob" });
    expect(obby.sent).toEqual([
      "say #Chan Welcome to #Chan bob, it is 13:04:05 on 02/01/2026",
    ]);
  });

  it("counts kicks", async () => {
    const obby = await withScript(`
on *:KICK:#:{
  inc %kicks
  if ($knick == $me) join $chan
  msg $chan $nick kicked $knick ( $+ $1- $+ ). That makes %kicks kicks $&
    so far
}`);
    const kick = { serverId: "s1", channel: "#chan", nick: "olga" };
    await obby.emit("kick", { ...kick, target: "bob", reason: "bad  words" });
    await obby.emit("kick", { ...kick, target: "me", reason: "" });
    expect(obby.sent).toEqual([
      "say #chan olga kicked bob (bad words). That makes 1 kicks so far",
      "join #chan",
      "say #chan olga kicked me (). That makes 2 kicks so far",
    ]);
  });

  it("answers while away, at most once per minute", async () => {
    const obby = await withScript(`
alias goaway { set %away $1- | echo -a Away: %away }
alias goback { unset %away }
on *:TEXT:*:?:{
  if ((%away) && (!%told)) {
    set -u60 %told 1
    msg $nick I am away: %away
  }
}`);
    const inPrivate = { channel: undefined };
    await obby.say("bob", "hi", inPrivate);
    await obby.runCommand("goaway", "gone fishing");
    await obby.say("bob", "hi", inPrivate);
    await obby.say("bob", "hello?", inPrivate);
    await obby.settle(60_000);
    await obby.say("bob", "still there?", inPrivate);
    await obby.runCommand("goback");
    await obby.settle(60_000);
    await obby.say("bob", "?", inPrivate);
    expect(obby.sent).toEqual([
      "say bob I am away: gone fishing",
      "say bob I am away: gone fishing",
    ]);
  });

  it("protects a channel with modes, kicks and timed bans", async () => {
    const obby = await withScript(`
on @*:TEXT:*badword*:#:{
  if ($nick isop $chan || $nick isvoice $chan) return
  ban -ku30 $chan $nick 3 Mind your language
}
on @!*:OP:#:if ($opnick == bob) mode $chan -o $opnick
on @*:BAN:#:if ($me iswm $banmask) || ($banmask == *!*@*) { mode $chan -b $banmask | kick # $nick no }
on *:MODE:#:echo $chan $nick set $1-`);
    await obby.say("vic", "a badword");
    await obby.say("bob", "a BADWORD here");
    expect(obby.sent).toEqual([
      "ban #chan *!*bob@*.isp.example",
      "kick #chan bob Mind your language",
    ]);
    await obby.settle(30_000);
    expect(obby.sent.at(-1)).toBe("unban #chan *!*bob@*.isp.example");

    obby.sent.length = 0;
    await obby.emit("mode", {
      serverId: "s1",
      channel: "#chan",
      nick: "olga",
      modes: "+lob-v+b",
      args: ["5", "bob", "*!*@*", "vic", "x!*@*"],
    });
    expect(obby.sent).toEqual([
      "mode #chan -o bob",
      "mode #chan -b *!*@*",
      "kick #chan olga no",
    ]);
    expect(obby.lines).toEqual(["#chan olga set +l 5"]);
  });

  it("runs the other events with their own values", async () => {
    const obby = await withScript(`
on *:ACTION:*waves*:#:echo $chan $event $nick $1-
on *:NOTICE:*:*:echo #log $event $nick to $target $+ : $1-
on *:PART:#:echo $chan $nick left: $1-
on *:QUIT:echo #log $nick quit: $1-
on *:NICK:echo #log $nick is now $newnick
on *:CONNECT:echo #log $nick on $network via $server
on *:LOAD:set %loads 1
on *:START:inc %starts | echo #log start %loads %starts`);
    const place = { serverId: "s1", channel: "#chan", nick: "bob" };
    const text = { ...place, isAction: false, isOwn: false };
    await obby.say("bob", "waves hello", { isAction: true });
    await obby.emit("notice", { ...text, text: "psst" });
    await obby.emit("notice", { ...text, channel: undefined, text: "psst" });
    await obby.emit("part", { ...place, reason: "bye all" });
    await obby.emit("quit", { serverId: "s1", nick: "bob", reason: "Ping" });
    await obby.emit("nick", { serverId: "s1", nick: "bob", newNick: "rob" });
    await obby.emit("connect", { serverId: "s1" });
    expect(obby.lines).toEqual([
      "#log start 1 1",
      "#chan action bob waves hello",
      "#log notice bob to #chan: psst",
      "#log notice bob to me: psst",
      "#chan bob left: bye all",
      "#log bob quit: Ping",
      "#log bob is now rob",
      "#log me on TestNet via Test",
    ]);
  });

  it("never fires for our own messages and only runs the first match", async () => {
    const obby = await withScript(`
on *:TEXT:hello*:#:msg # first
on *:TEXT:*:#:msg # second
on me:*:JOIN:#:msg # I am here
on 5:TEXT:*:#:msg # never`);
    await obby.say("me", "hello", { isOwn: true });
    await obby.say("bob", "hello you");
    await obby.say("bob", "bye");
    await obby.emit("join", { serverId: "s1", channel: "#chan", nick: "bob" });
    await obby.emit("join", { serverId: "s1", channel: "#chan", nick: "me" });
    expect(obby.sent).toEqual([
      "say #chan first",
      "say #chan second",
      "say #chan I am here",
    ]);
  });

  it("needs op for the @ prefix", async () => {
    const obby = await withScript("on @*:TEXT:*:#:msg # I am op");
    obby.members.set("#chan", [{ nick: "me", prefix: "+" }]);
    await obby.settle(1_000);
    await obby.say("bob", "hi");
    expect(obby.sent).toEqual([]);
  });
});
