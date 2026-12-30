import { fold, isSameText } from "./text";

export const splitTokens = (text: string, separator: string): string[] =>
  separator === ""
    ? [text]
    : text.split(separator).filter((token) => token !== "");

interface Range {
  first: number;
  last: number;
}

function readRange(text: string, count: number): Range | null {
  const [, start, dash, end] = /^(-?\d+)(-?)(\d*)$/.exec(text.trim()) ?? [];
  if (start === undefined) return null;
  const asked = Number(start);
  const first = asked < 0 ? count + asked + 1 : asked;
  const last = end ? Number(end) : dash ? count : first;
  return first >= 1 && first <= count && last >= first
    ? { first, last: Math.min(last, count) }
    : null;
}

export function getTokens(
  text: string,
  range: string,
  separator: string,
): string {
  const tokens = splitTokens(text, separator);
  const found = readRange(range, tokens.length);
  return found ? tokens.slice(found.first - 1, found.last).join(separator) : "";
}

export function deleteTokens(
  text: string,
  range: string,
  separator: string,
): string {
  const tokens = splitTokens(text, separator);
  const found = readRange(range, tokens.length);
  if (found) tokens.splice(found.first - 1, found.last - found.first + 1);
  return tokens.join(separator);
}

export const hasToken = (
  text: string,
  token: string,
  separator: string,
): boolean =>
  splitTokens(text, separator).some((known) => isSameText(known, token));

export function addToken(
  text: string,
  token: string,
  separator: string,
): string {
  const tokens = splitTokens(text, separator);
  return (hasToken(text, token, separator) ? tokens : [...tokens, token]).join(
    separator,
  );
}

export function findToken(
  text: string,
  token: string,
  wanted: number,
  separator: string,
): string {
  const folded = fold(token);
  const places = splitTokens(text, separator).flatMap((candidate, index) =>
    fold(candidate) === folded ? [index + 1] : [],
  );
  return wanted === 0
    ? String(places.length)
    : String(places[wanted - 1] ?? "");
}
