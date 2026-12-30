import { describe, expect, it } from "vitest";
import { parseDuration, readConfig } from "../../plugins/moderation/src/config";
import {
  accountMask,
  hostMask,
  serverTimedMask,
} from "../../plugins/moderation/src/mask";
import { SEEN_LIMITS, SeenIndex } from "../../plugins/moderation/src/seen";
import { ERGO, INSPIRCD, SOLANUM, UNREAL } from "./fake";

describe("durations", () => {
  it("parses minutes, hours, days and weeks", () => {
    expect(
      ["10m", "2h", "1d", "1w"].map((value) => parseDuration(value)?.minutes),
    ).toEqual([10, 120, 1440, 10080]);
  });

  it.each([
    "",
    "10",
    "0m",
    "-1h",
    "1.5h",
    "1y",
    "1h30m",
    "1e3m",
    "9999999m",
    "999w",
  ])("rejects %s", (value) => expect(parseDuration(value)).toBeNull());

  it("ignores invalid settings and cleans reasons", () => {
    const config = readConfig({
      kickReasons: [" a\r\nQUIT ", "", "a QUIT"],
      banLengths: ["soon", "1h"],
      banReason: true,
    });
    expect(config.kickReasons).toEqual(["a QUIT"]);
    expect(config.banLengths).toEqual([{ label: "1h", minutes: 60 }]);
    expect(config.warnReasons).toEqual([]);
    expect(config.banReason).toBe("");
  });
});

describe("masks", () => {
  it("bans by host when the host is known", () => {
    expect(hostMask("bob", "a.example")).toBe("*!*@a.example");
    expect(hostMask("bob", "2001:db8::1")).toBe("*!*@2001:db8::1");
  });

  it.each([
    undefined,
    "",
    "*",
    "?",
    "*.*",
    "a b",
    "u@h",
    "unknown",
    "...",
    "localhost",
    "127.0.0.1",
    "127.1.2.3",
    "::1",
    "0::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
  ])("falls back to the nick for host %s", (host) =>
    expect(hostMask("bob", host)).toBe("bob!*@*"),
  );

  it.each(["", "*", "b?b", "a!b", "a@b", "a b", "a,b", "$a", "~a:x", "a\r\n"])(
    "never builds a mask from the nick %j",
    (nick) => expect(() => hostMask(nick, undefined)).toThrow(),
  );

  it("writes the account ban each server understands", () => {
    expect(accountMask(UNREAL, "bob")).toBe("~a:bob");
    expect(accountMask(SOLANUM, "bob")).toBe("$a:bob");
    expect(accountMask(INSPIRCD, "bob")).toBe("R:bob");
    for (const extban of [ERGO, null, "", "garbage"])
      expect(accountMask(extban, "bob")).toBeNull();
    for (const account of [undefined, "", "0", "*", "a b"])
      expect(accountMask(UNREAL, account)).toBeNull();
  });

  it("uses server timed bans only on UnrealIRCd within the maximum", () => {
    expect(serverTimedMask(UNREAL, 9999, "*!*@h")).toBe("~t:9999:*!*@h");
    expect(serverTimedMask(UNREAL, 10000, "*!*@h")).toBeNull();
    expect(serverTimedMask("~,acj", 10, "*!*@h")).toBeNull();
    expect(serverTimedMask(SOLANUM, 10, "*!*@h")).toBeNull();
  });
});

describe("seen index", () => {
  it("groups nicks by host regardless of case", () => {
    const seen = new SeenIndex();
    seen.record("s", ["Host.example", "Alice", 1]);
    seen.record("s", ["host.example", "alice", 2]);
    seen.record("s", ["HOST.EXAMPLE", "Eve", 3]);
    expect(seen.search("ALICE", 4)[0]?.nicks).toEqual(["Eve", "alice"]);
    expect(seen.search("host.example", 4)).toHaveLength(1);
    expect(seen.search("nobody", 4)).toEqual([]);
  });

  it("skips unknown, loopback and gateway hosts", () => {
    const seen = new SeenIndex();
    expect(seen.record("s", ["*", "a", 1])).toBe(false);
    expect(seen.record("s", ["localhost", "a", 1])).toBe(false);
    for (let index = 0; index <= SEEN_LIMITS.nicksPerHost; index++)
      seen.record("s", ["gateway.example", `n${index}`, 1]);
    const [result] = seen.search("n0", 2);
    expect(result?.isShared).toBe(true);
    expect(result?.nicks).toHaveLength(SEEN_LIMITS.nicksPerHost);
  });

  it("caps entries, size and age", () => {
    const seen = new SeenIndex();
    for (let index = 0; index < 3000; index++)
      seen.record("s", [`host-${index}.example`, `n${index}`, index]);
    const stored = seen.pruneAndList("s", 3000);
    expect(stored.length).toBeLessThanOrEqual(SEEN_LIMITS.entries);
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(
      SEEN_LIMITS.characters,
    );
    expect(stored.at(-1)?.[1]).toBe("n2999");
    expect(seen.pruneAndList("s", SEEN_LIMITS.age + 3000)).toEqual([]);
  });

  it("merges stored sightings and ignores broken ones", () => {
    const seen = new SeenIndex();
    seen.record("s", ["h.example", "new", 5]);
    seen.restore("s", [["h.example", "old", 1], ["bad"], 7]);
    seen.restore("t", "nonsense");
    expect(seen.search("old", 6)[0]?.nicks).toEqual(["new", "old"]);
  });
});
