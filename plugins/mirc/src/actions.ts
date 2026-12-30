import { LIMITS, type PluginApi } from "@obby/plugin-sdk";
import type { TimedBans } from "../../../shared/timed-bans";
import type { Switches } from "./ast";
import type { Chat, ChatDirectory } from "./chat";
import { CommandError } from "./errors";
import { isKeyOf } from "./keys";
import { maskOf, parseAddress, toAddress } from "./masks";
import { cutToBytes, splitMessage, splitWords, toNumber } from "./text";

export type SendKind = "sends" | "lines";

interface ActionContext {
  chat: Chat;
  serverId: string;
  switches: Switches;
  directory: ChatDirectory;
  timedBans: TimedBans;
  perform: (
    kind: SendKind,
    call: (obby: PluginApi) => Promise<void>,
  ) => Promise<void>;
}

type Run = (
  target: string,
  words: readonly string[],
  context: ActionContext,
) => Promise<void>;

interface ActionRule {
  usage: string;
  target: "first" | "first-or-current" | "channel-or-current" | "current";
  minWords: number;
  switches: string;
  ignoredWords?: string;
  needsModeration: boolean;
  acceptsList: boolean;
  /** What the review says, right before the names of the chats. */
  describe: (switches: Switches) => string;
  run: Run;
}

const BASE = {
  minWords: 1,
  switches: "",
  needsModeration: false,
  acceptsList: false,
} as const;

const sendText =
  (method: "say" | "action" | "notice"): Run =>
  async (target, words, { serverId, perform }) => {
    const parts = splitMessage(joinWords(words));
    if (parts.length === 0) throw new CommandError("Write the text to send");
    for (const part of parts)
      await perform("sends", ({ irc }) => irc[method](serverId, target, part));
  };

const reasonOf = (words: readonly string[]): string | undefined =>
  cutToBytes(words.join(" "), LIMITS.messageBytes) || undefined;

// An empty first value must not make the next word the person to kick or ban.
const argumentsOf = (words: readonly string[]): string[] =>
  words[0]?.trim() ? splitWords(words.join(" ")) : [];

const joinWords = (words: readonly string[]): string =>
  splitWords(words.join(" ")).join(" ");

const forEachChannel =
  (method: "join" | "part"): Run =>
  async (target, _words, { serverId, perform }) => {
    for (const channel of target.split(",").filter(Boolean))
      await perform("sends", ({ irc }) => irc[method](serverId, channel));
  };

async function banMaskOf(
  who: string,
  type: number | null,
  channel: string,
  { chat, directory }: ActionContext,
): Promise<string> {
  if (/[!@]/.test(who)) {
    const full = who.includes("!") ? who : `*!${who}`;
    const address = /[*?]/.test(who) ? null : parseAddress(full);
    return (address && type !== null && maskOf(address, type)) || full;
  }
  const host = await directory.hostOf({ ...chat, channel }, who);
  if (!host && type !== null)
    throw new CommandError(
      `Ban ${who} without a ban type, Obby has not seen the host of that nick`,
    );
  if (!host) return `${who}!*@*`;
  const mask = maskOf(toAddress(who, host), type ?? 6);
  if (!mask) throw new CommandError("Use a ban type from 0 to 9");
  return mask;
}

const ban: Run = async (channel, words, context) => {
  const { serverId, switches, perform, timedBans } = context;
  const [who, ...rest] = argumentsOf(words);
  const type = toNumber(rest[0] ?? "");
  const seconds = switches.get("u");
  if (!who)
    throw new CommandError(
      "Write the nick or mask to ban, as in /ban #channel nick",
    );
  if (await context.directory.isChannel(serverId, who))
    throw new CommandError("Write the channel of /ban as #name, # or $chan");
  const mask = await banMaskOf(who, type, channel, context);
  if (switches.has("r"))
    return perform("sends", ({ irc }) => irc.unban(serverId, channel, mask));
  await perform("sends", () =>
    timedBans.place(
      { serverId, channel, mask },
      seconds ? seconds * 1_000 : null,
    ),
  );
  if (switches.has("k"))
    await perform("sends", ({ irc }) =>
      irc.kick(
        serverId,
        channel,
        who,
        reasonOf(rest.slice(type === null ? 0 : 1)),
      ),
    );
};

const ACTIONS = {
  msg: {
    ...BASE,
    usage: "/msg <nick or #channel> <text>",
    target: "first",
    describe: () => "Sends messages as you to",
    run: sendText("say"),
  },
  say: {
    ...BASE,
    usage: "/say <text>",
    target: "current",
    describe: () => "Sends messages as you to",
    run: sendText("say"),
  },
  me: {
    ...BASE,
    usage: "/me <text>",
    target: "current",
    describe: () => "Sends actions as you to",
    run: sendText("action"),
  },
  describe: {
    ...BASE,
    usage: "/describe <nick or #channel> <text>",
    target: "first",
    describe: () => "Sends actions as you to",
    run: sendText("action"),
  },
  notice: {
    ...BASE,
    usage: "/notice <nick or #channel> <text>",
    target: "first",
    describe: () => "Sends notices as you to",
    run: sendText("notice"),
  },
  join: {
    ...BASE,
    usage: "/join <#channel>",
    target: "first",
    minWords: 0,
    ignoredWords: "Obby joins without the channel key",
    acceptsList: true,
    describe: () => "Joins",
    run: forEachChannel("join"),
  },
  part: {
    ...BASE,
    usage: "/part [#channel]",
    target: "first-or-current",
    minWords: 0,
    ignoredWords: "Obby leaves without the message",
    acceptsList: true,
    describe: () => "Leaves",
    run: forEachChannel("part"),
  },
  kick: {
    ...BASE,
    usage: "/kick <#channel> <nick> [reason]",
    target: "first",
    needsModeration: true,
    describe: () => "Kicks people from",
    run: async (channel, words, { serverId, perform }) => {
      const [nick, ...reason] = argumentsOf(words);
      if (!nick)
        throw new CommandError(
          "Write the nick to kick, as in /kick #channel nick",
        );
      await perform("sends", ({ irc }) =>
        irc.kick(serverId, channel, nick, reasonOf(reason)),
      );
    },
  },
  ban: {
    ...BASE,
    usage: "/ban [-kruN] [#channel] <nick or mask> [type] [reason]",
    target: "channel-or-current",
    switches: "kru",
    needsModeration: true,
    describe: (switches) => {
      if (switches.has("r")) return "Unbans people in";
      const verb = switches.has("k") ? "Bans and kicks" : "Bans";
      // The unban also lifts an older ban on the same mask.
      return switches.has("u")
        ? `${verb} people for some time, then unbans them in`
        : `${verb} people from`;
    },
    run: ban,
  },
  mode: {
    ...BASE,
    usage: "/mode <#channel> <modes> [values]",
    target: "first",
    needsModeration: true,
    describe: () => "Changes modes in",
    run: async (channel, words, { serverId, directory, perform }) => {
      const [modes, ...values] = argumentsOf(words);
      if (!(await directory.isChannel(serverId, channel)))
        throw new CommandError("Write a #channel after /mode");
      if (!modes)
        throw new CommandError(
          "Write the modes to set, as in /mode #channel +v nick",
        );
      await perform("sends", ({ irc }) =>
        irc.mode(serverId, channel, modes, ...values),
      );
    },
  },
  echo: {
    ...BASE,
    usage: "/echo [color] [-a] [#channel] <text>",
    target: "channel-or-current",
    switches: "abcdefghilmnqrst",
    describe: () => "Shows lines only you can see in",
    run: async (target, words, { serverId, perform }) => {
      for (const part of splitMessage(joinWords(words)))
        await perform("lines", ({ lines }) =>
          lines.show(serverId, target, part),
        );
    },
  },
} satisfies Record<string, ActionRule>;

export type ActionName = keyof typeof ACTIONS;

export const isActionName = (name: string): name is ActionName =>
  isKeyOf(ACTIONS, name);

export const actionRule = (name: ActionName): ActionRule => ACTIONS[name];

const REFUSALS = new Map(
  Object.entries({
    "Scripts cannot touch files or programs":
      "run exit dll write writeini remini remove rename copy load unload reload save saveini fopen fwrite fclose mkdir rmdir com comopen dde play splay url filter loadbuf savebuf",
    "Scripts cannot open network connections":
      "sockopen socklisten sockwrite sockread sockudp sockclose sockaccept dcc server connect disconnect",
    "Scripts cannot send raw IRC lines. Use /msg, /mode, /kick and the other commands":
      "raw quote",
    "A script runs only on the network that started it": "scid scon amsg ame",
    "Obby has no script windows or dialogs": "dialog did window",
    "Obby always shows the original line. Remove this command": "haltdef",
    "Use while instead": "goto",
  }).flatMap(([reason, names]) =>
    names.split(" ").map((name): [string, string] => [name, reason]),
  ),
);

export const refusedCommand = (name: string): string | undefined =>
  REFUSALS.get(name);
