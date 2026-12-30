import { LIMITS } from "@obby/plugin-sdk";

const encoder = new TextEncoder();

export const byteLength = (text: string): number => encoder.encode(text).length;

// We keep the length, so an index in the folded text also fits the original.
export function fold(text: string): string {
  const lower = text.toLowerCase();
  return lower.length === text.length
    ? lower
    : text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export const isSameText = (a: string, b: string): boolean =>
  fold(a) === fold(b);

// We drop these so a script cannot send a second IRC command or a CTCP.
export const toOneLine = (text: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters IRC cannot carry
  text.replace(/[\0\x01\r\n]+/g, " ").trim();

export const splitWords = (text: string): string[] =>
  toOneLine(text)
    .split(" ")
    .filter((word) => word !== "");

export function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  const push = () => {
    if (part.trim()) parts.push(part.trim());
    part = "";
  };
  for (const word of text.split(" ")) {
    if (byteLength(`${part} ${word}`) > LIMITS.messageBytes) push();
    if (byteLength(word) <= LIMITS.messageBytes) {
      part = part ? `${part} ${word}` : word;
      continue;
    }
    for (const character of word) {
      if (byteLength(part + character) > LIMITS.messageBytes) push();
      part += character;
    }
  }
  push();
  return parts;
}

/** The start of the text that fits, with every character whole. */
export function cutToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += byteLength(character);
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return text.slice(0, end).trimEnd();
}

export const truncate = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;

function piecesOf(text: string, maxLength: number): string[] {
  const pieces: string[] = [];
  let piece = "";
  for (const character of text) {
    if (piece.length + character.length > maxLength) {
      pieces.push(piece);
      piece = "";
    }
    piece += character;
  }
  return [...pieces, piece];
}

/** Every item after the lead, on as many lines as that takes. */
export function listOnLines(
  lead: string,
  items: readonly string[],
  maxLength: number,
): string[] {
  if (items.length === 0) return [lead];
  const room = maxLength - lead.length - 1;
  const lines: string[] = [];
  let line = "";
  for (const piece of items.flatMap((item) => piecesOf(item, room))) {
    const longer = line ? `${line}, ${piece}` : piece;
    if (longer.length > room) lines.push(line);
    line = longer.length > room ? piece : longer;
  }
  return [...lines, line].map((list) => `${lead} ${list}`);
}

const HIDDEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Writes out the characters nobody can see, such as [U+200B]. */
export const showHidden = (text: string): string =>
  text.replace(HIDDEN, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
  });

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export const toNumber = (text: string): number | null =>
  NUMBER.test(text) ? Number(text) : null;

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1e6) / 1e6;
  return Number.isInteger(rounded)
    ? BigInt(rounded).toString()
    : String(rounded);
}

// Obby strips invisible characters from a label and refuses an empty one.
export const isReadable = (label: string): boolean =>
  /[\p{L}\p{N}\p{P}\p{S}]/u.test(label.replace(HIDDEN, ""));

export function closingBracket(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

export function splitOutsideBrackets(
  text: string,
  separator: string,
): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && text.startsWith(separator, index)) {
      pieces.push(text.slice(start, index));
      start = index + separator.length;
      index = start - 1;
    }
  }
  pieces.push(text.slice(start));
  return pieces;
}
