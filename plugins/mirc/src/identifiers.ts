import { calculate } from "./arithmetic";
import type { Chat, ChatDirectory } from "./chat";
import { CommandError } from "./errors";
import { isKeyOf } from "./keys";
import { type Budget, checkLength } from "./limits";
import { maskOf, parseAddress, toAddress } from "./masks";
import { fold, formatNumber, toNumber } from "./text";
import {
  addToken,
  deleteTokens,
  findToken,
  getTokens,
  hasToken,
  splitTokens,
} from "./tokens";

export interface IdentifierContext {
  chat: Chat;
  directory: ChatDirectory;
  isCalledAsIdentifier: boolean;
  budget: Budget;
}

type Arguments = readonly string[];

interface IdentifierRule {
  minArgs: number;
  maxArgs: number;
  read: (
    args: Arguments,
    context: IdentifierContext,
  ) => string | Promise<string>;
}

const constant = (read: IdentifierRule["read"]): IdentifierRule => ({
  minArgs: 0,
  maxArgs: 0,
  read,
});

const withArgs = (
  count: number | [number, number],
  read: IdentifierRule["read"],
): IdentifierRule => {
  const [minArgs, maxArgs] = typeof count === "number" ? [count, count] : count;
  return { minArgs, maxArgs, read };
};

const twoDigits = (value: number): string => String(value).padStart(2, "0");
const truth = (value: boolean): string => (value ? "$true" : "$false");

function wholeNumber(text: string, name: string): number {
  const value = toNumber(text);
  if (value === null)
    throw new CommandError(`Give ${name} a number, it got "${text}"`);
  return Math.trunc(value);
}

function characterOf(code: string, name: string): string {
  const value = wholeNumber(code, name);
  const isCharacter =
    value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff);
  return isCharacter ? String.fromCodePoint(value) : "";
}

function replaceAll(
  text: string,
  search: string,
  replacement: string,
  { budget }: IdentifierContext,
): string {
  if (!search) return text;
  budget.spendSearch(search.length, text.length);
  const folded = fold(text);
  const wanted = fold(search);
  let result = "";
  let from = 0;
  for (;;) {
    const found = folded.indexOf(wanted, from);
    if (found === -1) return result + text.slice(from);
    result += text.slice(from, found) + replacement;
    checkLength(result.length);
    from = found + wanted.length;
  }
}

function replacePairs(
  [text = "", ...pairs]: Arguments,
  context: IdentifierContext,
): string {
  if (pairs.length % 2 !== 0)
    throw new CommandError("Give $replace a new text for every old text");
  let result = text;
  for (let index = 0; index < pairs.length; index += 2)
    result = replaceAll(
      result,
      pairs[index] ?? "",
      pairs[index + 1] ?? "",
      context,
    );
  return result;
}

function random(low: string, high: string): string {
  const first = toNumber(low);
  const last = toNumber(high);
  if (first !== null && last !== null) {
    const start = Math.trunc(Math.min(first, last));
    const end = Math.trunc(Math.max(first, last));
    return formatNumber(start + Math.floor(Math.random() * (end - start + 1)));
  }
  if (!/^[a-z]$/i.test(low) || !/^[a-z]$/i.test(high)) return "";
  const codes = [low.charCodeAt(0), high.charCodeAt(0)];
  const start = Math.min(...codes);
  const size = Math.max(...codes) - start + 1;
  return String.fromCharCode(start + Math.floor(Math.random() * size));
}

function middle(text: string, start: number, length: number | null): string {
  const from = start < 0 ? Math.max(0, text.length + start) : start - 1;
  if (from < 0) return "";
  if (!length) return text.slice(from);
  return length < 0
    ? text.slice(from, Math.max(from, text.length + length))
    : text.slice(from, from + length);
}

const CONTROL_CODES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the IRC formatting codes
  /\x03(?:\d{1,2}(?:,\d{1,2})?)?|\x04(?:[0-9a-f]{6}(?:,[0-9a-f]{6})?)?|[\x02\x0f\x11\x16\x1d\x1e\x1f]/gi;

async function addressOf(
  { chat, directory }: IdentifierContext,
  nick: string,
  type: number | null,
): Promise<string> {
  const host = await directory.hostOf(chat, nick);
  if (!host) return "";
  const address = toAddress(nick, host);
  return type === null
    ? `${address.user}@${address.host}`
    : (maskOf(address, type) ?? "");
}

const IDENTIFIERS = {
  nick: constant((_args, { chat }) => chat.nick),
  chan: constant((_args, { chat }) => chat.channel ?? ""),
  me: constant((_args, { chat, directory }) => directory.ownNick(chat)),
  target: constant(
    (_args, { chat, directory }) =>
      chat.channel ??
      (chat.event ? directory.ownNick(chat) : (chat.current ?? "")),
  ),
  knick: constant((_args, { chat }) => chat.kickedNick),
  newnick: constant((_args, { chat }) => chat.newNick),
  opnick: constant((_args, { chat }) => chat.oppedNick),
  banmask: constant((_args, { chat }) => chat.banMask),
  event: constant((_args, { chat }) => chat.event),
  network: constant((_args, { chat, directory }) => directory.network(chat)),
  server: constant(
    async (_args, { chat, directory }) =>
      (await directory.server(chat))?.name ?? "",
  ),
  isid: constant((_args, { isCalledAsIdentifier }) =>
    truth(isCalledAsIdentifier),
  ),
  null: constant(() => ""),
  true: constant(() => "$true"),
  false: constant(() => "$false"),
  time: constant(() => {
    const now = new Date();
    return [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(twoDigits)
      .join(":");
  }),
  date: constant(() => {
    const now = new Date();
    return [
      twoDigits(now.getDate()),
      twoDigits(now.getMonth() + 1),
      now.getFullYear(),
    ].join("/");
  }),
  ctime: constant(() => String(Math.floor(Date.now() / 1_000))),
  address: withArgs([0, 2], ([nick, type], context) =>
    nick === undefined
      ? addressOf(context, context.chat.nick, null)
      : addressOf(
          context,
          nick,
          type === undefined ? null : wholeNumber(type, "$address"),
        ),
  ),
  mask: withArgs(2, ([text = "", type = ""]) => {
    const address = parseAddress(text);
    return address ? (maskOf(address, wholeNumber(type, "$mask")) ?? "") : "";
  }),
  rand: withArgs(2, ([low = "", high = ""]) => random(low, high)),
  len: withArgs(1, ([text = ""]) => String(text.length)),
  left: withArgs(2, ([text = "", length = ""]) =>
    text.slice(0, wholeNumber(length, "$left")),
  ),
  right: withArgs(2, ([text = "", length = ""]) => {
    const count = wholeNumber(length, "$right");
    if (count === 0) return "";
    return count < 0
      ? text.slice(-count)
      : text.slice(Math.max(0, text.length - count));
  }),
  mid: withArgs([2, 3], ([text = "", start = "", length]) =>
    middle(
      text,
      wholeNumber(start, "$mid"),
      length === undefined ? null : wholeNumber(length, "$mid"),
    ),
  ),
  upper: withArgs(1, ([text = ""]) => text.toUpperCase()),
  lower: withArgs(1, ([text = ""]) => text.toLowerCase()),
  replace: withArgs([3, Number.POSITIVE_INFINITY], replacePairs),
  remove: withArgs(
    [2, Number.POSITIVE_INFINITY],
    ([text = "", ...removed], context) =>
      removed.reduce(
        (rest, search) => replaceAll(rest, search, "", context),
        text,
      ),
  ),
  strip: withArgs(1, ([text = ""]) => text.replace(CONTROL_CODES, "")),
  gettok: withArgs(3, ([text = "", range = "", code = ""]) =>
    getTokens(text, range, characterOf(code, "$gettok")),
  ),
  numtok: withArgs(2, ([text = "", code = ""]) =>
    String(splitTokens(text, characterOf(code, "$numtok")).length),
  ),
  addtok: withArgs(3, ([text = "", token = "", code = ""]) =>
    addToken(text, token, characterOf(code, "$addtok")),
  ),
  deltok: withArgs(3, ([text = "", range = "", code = ""]) =>
    deleteTokens(text, range, characterOf(code, "$deltok")),
  ),
  istok: withArgs(3, ([text = "", token = "", code = ""]) =>
    truth(hasToken(text, token, characterOf(code, "$istok"))),
  ),
  findtok: withArgs(4, ([text = "", token = "", wanted = "", code = ""]) =>
    findToken(
      text,
      token,
      wholeNumber(wanted, "$findtok"),
      characterOf(code, "$findtok"),
    ),
  ),
  calc: withArgs(1, ([formula = ""]) => formatNumber(calculate(formula))),
  chr: withArgs(1, ([code = ""]) => characterOf(code, "$chr")),
  asc: withArgs(1, ([text = ""]) => String(text.codePointAt(0) ?? "")),
  "+": withArgs([1, Number.POSITIVE_INFINITY], (args) => args.join("")),
} satisfies Record<string, IdentifierRule>;

export type IdentifierName = keyof typeof IDENTIFIERS;

export const isIdentifierName = (name: string): name is IdentifierName =>
  isKeyOf(IDENTIFIERS, name);

export const identifierRule = (name: IdentifierName): IdentifierRule =>
  IDENTIFIERS[name];

const REFUSED = new Map(
  Object.entries({
    "Scripts cannot read files or run programs":
      "read readini readn findfile finddir dll dllcall com comcall dde file fread exists isfile",
    "Obby never runs text as script, so evaluation identifiers are refused":
      "eval evalnext submenu",
    "Obby has no script windows or dialogs": "dialog did window line input",
  }).flatMap(([reason, names]) =>
    names.split(" ").map((name): [string, string] => [name, reason]),
  ),
);

export const refusedIdentifier = (name: string): string | undefined =>
  name.startsWith("sock")
    ? "Scripts cannot open network connections"
    : REFUSED.get(name);
