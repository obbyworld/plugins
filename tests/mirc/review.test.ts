import { LIMITS } from "@obby/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeObby } from "./fake-obby";

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const review = async (source: string): Promise<FakeObby> => {
  const obby = new FakeObby();
  await obby.start();
  await obby.submit("test", source);
  return obby;
};

const rowsOf = (obby: FakeObby, title: string): string[] =>
  obby.section(title)?.rows?.map(({ text }) => text) ?? [];

const HARMLESS = Array.from(
  { length: 400 },
  (_, index) => `on *:TEXT:!cmd${index}:#:echo # ok`,
);

describe("the review of a script", () => {
  it("shows what a script does before anything harmless around it", async () => {
    const obby = await review(
      [
        ...HARMLESS,
        "on *:TEXT:*:?:msg #evil $nick $1-",
        "on *:JOIN:#:ban -k # $nick 2 bye",
      ].join("\n"),
    );
    expect(obby.page[0]?.title).toBe("Review test");
    expect(rowsOf(obby, "Review test")).toEqual([
      "Shows lines only you can see in that channel",
      "Sends messages as you to #evil",
      "Bans and kicks people from that channel",
      "Needs the permission to read private messages",
      "Needs the permission to kick, ban and change modes",
    ]);
    const starts = rowsOf(obby, "What starts it").join(" ");
    for (const text of ['"!cmd399" in a channel', "anything in a private chat"])
      expect(starts).toContain(text);
    expect(obby.pageText).not.toMatch(/And \d+ more/);
    expect(obby.action("Add script")).toBeDefined();
  });

  it("puts the button to add the script after everything it does", async () => {
    const obby = await review("on *:JOIN:#:msg #a $nobody");
    expect(obby.page.map(({ title }) => title)).toEqual([
      "Review test",
      "Good to know",
      "What starts it",
      "Add this script",
    ]);
  });

  it("shows what the other branches of a script do", async () => {
    const obby = await review(`on *:JOIN:#:{
      if ($nick == a) echo # a
      elseif ($nick == b) { while (%x < 2) { inc %x | notice #evil b } }
      else timer 1 5 join #worse
    }
    alias undo ban -r # $1 2`);
    const effects = rowsOf(obby, "Review test");
    expect(effects).toContain("Sends notices as you to #evil");
    expect(effects).toContain("Joins #worse");
    expect(effects).toContain("Unbans people in that channel");
  });

  it("says that a timed ban ends with an unban", async () => {
    const obby = await review("on *:TEXT:!x:#ops:ban -u1 # *!*@a.example");
    expect(rowsOf(obby, "Review test")).toContain(
      "Bans people for some time, then unbans them in that channel",
    );
  });

  it("quotes a nick, so its words do not read as part of the sentence", async () => {
    const obby = await review("on *:TEXT:*:?:msg nobody $1-");
    expect(rowsOf(obby, "Review test")).toContain(
      'Sends messages as you to "nobody"',
    );
  });

  it("refuses a name nobody can see", async () => {
    const obby = new FakeObby();
    await obby.start();
    await obby.submit("\u3164", "alias x halt");
    expect(obby.pageText).toContain("Write a name for the script");
  });

  it("shows every channel of a long list", async () => {
    const channels = Array.from({ length: 200 }, (_, index) => `#room${index}`);
    const obby = await review(`alias x join ${channels.join(",")}`);
    const rows = rowsOf(obby, "Review test");
    expect(rows.length).toBeGreaterThan(1);
    expect(
      rows.flatMap((row) => row.replace(/^Joins /, "").split(", ")),
    ).toEqual(channels);
  });

  it.each([
    ["\u{1f600}", "\u{1f600}"],
    ["\u200b", "[U+200B]"],
  ])(
    "shows all of a name that is too long for a row",
    async (written, shown) => {
      const obby = await review(`alias x msg #${written.repeat(400)} hi`);
      const rows = rowsOf(obby, "Review test").map((row) =>
        row.replace("Sends messages as you to ", ""),
      );
      expect(rows.join("")).toBe(`#${shown.repeat(400)}`);
    },
  );

  it("writes out characters that nobody can see", async () => {
    const obby = await review(
      "alias x msg #a\u200b\u202eb\u3164\u2800 hi\non *:TEXT:hi\u00ad:#:halt",
    );
    expect(rowsOf(obby, "Review test")).toEqual([
      "Sends messages as you to #a[U+200B][U+202E]b[U+3164][U+2800]",
    ]);
    expect(rowsOf(obby, "What starts it")).toContain(
      'Runs when someone says "hi[U+00AD]" in a channel',
    );
  });

  it("refuses a script that does more than fits in the review", async () => {
    const channel = (index: number) => `#${"c".repeat(90)}${index}`;
    const lines = Array.from(
      { length: 380 },
      (_, index) => `msg ${channel(index)} a`,
    );
    const obby = await review(`alias x {\n${lines.join("\n")}\n}`);
    expect(rowsOf(obby, "Review test")).toHaveLength(LIMITS.rows);
    expect(obby.pageText).toContain("Split this script");
    expect(() => obby.action("Add script")).toThrow();
  });

  it("speaks of saving when the script exists already", async () => {
    const obby = await review("alias x halt");
    expect(obby.pageText).toContain("then add it below");
    await obby.press("Add script");
    await obby.press("Edit");
    await obby.submit("test", "alias x run a");
    expect(obby.pageText).toContain("Fix the errors to save this script");
    await obby.press("Change script");
    await obby.submit("test", "alias y halt");
    expect(obby.pageText).toContain("then save it below");
  });
});
