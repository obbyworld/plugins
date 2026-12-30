import type { ChatEvent, PluginApi } from "@obby/plugin-sdk";
import { type ModeChange, splitModes } from "../../../shared/modes";
import type { EventHandler, Place } from "./ast";
import { type Chat, type ChatDirectory, EMPTY_CHAT } from "./chat";
import { isKeyOf } from "./keys";
import { SCRIPT_LIMITS } from "./limits";
import { isMatch } from "./pattern";
import { isSameText, toOneLine } from "./text";

interface EventRule {
  format: "text" | "channel" | "none";
  describe: (who: string) => string;
}

const EVENTS = {
  text: {
    format: "text",
    describe: (who) => `when ${who} says`,
  },
  action: {
    format: "text",
    describe: (who) => `when ${who} sends the action`,
  },
  notice: {
    format: "text",
    describe: (who) => `when ${who} sends the notice`,
  },
  join: {
    format: "channel",
    describe: (who) => `when ${who} joins`,
  },
  part: {
    format: "channel",
    describe: (who) => `when ${who} leaves`,
  },
  kick: {
    format: "channel",
    describe: (who) => `when ${who} kicks a member from`,
  },
  mode: {
    format: "channel",
    describe: (who) => `when ${who} changes the modes of`,
  },
  ban: {
    format: "channel",
    describe: (who) => `when ${who} sets a ban in`,
  },
  op: {
    format: "channel",
    describe: (who) => `when ${who} gives op to a member in`,
  },
  quit: {
    format: "none",
    describe: (who) => `when ${who} disconnects`,
  },
  nick: {
    format: "none",
    describe: (who) => `when ${who} changes nick`,
  },
  connect: {
    format: "none",
    describe: () => "when you connect to a network",
  },
  load: {
    format: "none",
    describe: () => "once when you add the script",
  },
  start: {
    format: "none",
    describe: () => "each time Obby starts the script",
  },
} satisfies Record<string, EventRule>;

export type EventName = keyof typeof EVENTS;

export const isEventName = (name: string): name is EventName =>
  isKeyOf(EVENTS, name);

export const eventRule = (name: EventName): EventRule => EVENTS[name];

export interface Occurrence {
  event: EventName;
  chat: Chat;
  isOwn: boolean;
  text: string;
}

function isInPlace(
  { channels, isPrivate }: Place,
  channel: string | null,
): boolean {
  if (channel === null) return isPrivate;
  return (
    channels === "any" || channels.some((name) => isSameText(name, channel))
  );
}

export function isTriggeredBy(
  handler: EventHandler,
  { event, chat, isOwn, text }: Occurrence,
): boolean {
  if (handler.event !== event) return false;
  if (handler.trigger !== "anyone" && isOwn !== (handler.trigger === "me"))
    return false;
  const { format } = eventRule(event);
  if (format === "none") return true;
  if (!isInPlace(handler.place, chat.channel)) return false;
  return handler.match === null || isMatch(handler.match, text);
}

function joinModes(changes: readonly ModeChange[]): string {
  let sign = "";
  let modes = "";
  for (const change of changes) {
    if (change.sign !== sign) modes += change.sign;
    sign = change.sign;
    modes += change.letter;
  }
  return [modes, ...changes.flatMap(({ value }) => value ?? [])].join(" ");
}

type Emit = (occurrence: Occurrence) => Promise<void>;

export function listenToEvents(
  obby: PluginApi,
  directory: ChatDirectory,
  isWanted: (event: EventName) => boolean,
  emit: Emit,
): void {
  const { roster } = directory;
  let last: Promise<void> = Promise.resolve();
  const inOrder = (
    events: readonly EventName[],
    work: () => Promise<void>,
  ): Promise<void> => {
    if (events.some(isWanted)) last = last.then(work, work);
    return last;
  };

  const report = async (
    event: EventName,
    details: Partial<Chat>,
    rawText = "",
    isOwn?: boolean,
  ): Promise<void> => {
    const chat: Chat = {
      ...EMPTY_CHAT,
      current: details.channel ?? null,
      ...details,
      event,
    };
    const ownNick = isOwn === undefined ? await directory.ownNick(chat) : "";
    const isMine =
      isOwn ??
      (ownNick !== "" &&
        [chat.nick, chat.newNick].some((nick) => isSameText(nick, ownNick)));
    const text = toOneLine(rawText).slice(0, SCRIPT_LIMITS.textLength);
    await emit({ event, chat, isOwn: isMine, text });
  };

  // We note the host now, because the person may be gone when the script runs.
  const personOf = (serverId: string, nick: string) => ({
    serverId,
    nick,
    host: roster.hostOf(serverId, nick),
  });

  const reportText = (
    event: "text" | "action" | "notice",
    { serverId, channel, nick, text, isOwn }: ChatEvent,
  ) => {
    if (isOwn) return;
    const person = personOf(serverId, nick);
    const place = { channel: channel ?? null, current: channel ?? nick };
    return inOrder([event], () =>
      report(event, { ...person, ...place }, text, false),
    );
  };

  obby.on("message", (event) =>
    reportText(event.isAction ? "action" : "text", event),
  );
  obby.on("notice", (event) => reportText("notice", event));
  obby.on("join", ({ serverId, channel, nick, host }) => {
    if (host) roster.set(serverId, nick, host);
    const person = personOf(serverId, nick);
    return inOrder(["join"], () => report("join", { ...person, channel }));
  });
  obby.on("part", ({ serverId, channel, nick, reason }) => {
    const person = personOf(serverId, nick);
    return inOrder(["part"], () =>
      report("part", { ...person, channel }, reason),
    );
  });
  obby.on("kick", ({ serverId, channel, nick, target, reason }) => {
    const person = personOf(serverId, nick);
    return inOrder(["kick"], () =>
      report("kick", { ...person, channel, kickedNick: target }, reason),
    );
  });
  obby.on("quit", ({ serverId, nick, reason }) => {
    const person = personOf(serverId, nick);
    roster.delete(serverId, nick);
    return inOrder(["quit"], () => report("quit", person, reason));
  });
  obby.on("nick", ({ serverId, nick, newNick }) => {
    const person = personOf(serverId, nick);
    roster.rename(serverId, nick, newNick);
    directory.forgetServers();
    return inOrder(["nick"], () => report("nick", { ...person, newNick }));
  });
  obby.on("connect", ({ serverId }) => {
    roster.clear(serverId);
    directory.forgetServers();
    return inOrder(["connect"], async () =>
      report(
        "connect",
        {
          serverId,
          nick: await directory.ownNick({ ...EMPTY_CHAT, serverId }),
        },
        "",
        true,
      ),
    );
  });
  obby.on("mode", ({ serverId, channel, nick, modes, args }) => {
    const place = { ...personOf(serverId, nick), channel };
    directory.forgetMembers();
    return inOrder(["mode", "op", "ban"], async () => {
      const channelModes = await directory.modes(serverId);
      const changes = splitModes(modes, args, channelModes);
      const isMemberMode = ({ letter }: ModeChange) =>
        letter === "b" || channelModes.ranks.has(letter);
      for (const { sign, letter, value } of changes) {
        if (sign === "-" || value === null) continue;
        if (letter === "o") await report("op", { ...place, oppedNick: value });
        if (letter === "b") await report("ban", { ...place, banMask: value });
      }
      const others = changes.filter((change) => !isMemberMode(change));
      if (others.length > 0) await report("mode", place, joinModes(others));
    });
  });
}
