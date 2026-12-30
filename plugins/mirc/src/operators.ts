import type { IdentifierContext } from "./identifiers";
import { isKeyOf } from "./keys";
import { compileWildcard, isMatch } from "./pattern";
import { fold, toNumber } from "./text";

interface OperatorRule {
  needsRight: boolean;
  test: (
    left: string,
    right: string,
    context: IdentifierContext,
  ) => boolean | Promise<boolean>;
}

function compare(left: string, right: string): number {
  const leftNumber = toNumber(left);
  const rightNumber = toNumber(right);
  if (leftNumber !== null && rightNumber !== null)
    return leftNumber - rightNumber;
  const [foldedLeft, foldedRight] = [fold(left), fold(right)];
  if (foldedLeft === foldedRight) return 0;
  return foldedLeft < foldedRight ? -1 : 1;
}

const comparison = (accepts: (order: number) => boolean): OperatorRule => ({
  needsRight: true,
  test: (left, right) => accepts(compare(left, right)),
});

function isNumberIn(text: string, range: string): boolean {
  const value = toNumber(text);
  if (value === null) return false;
  if (!range) return true;
  const [, low, dash, high] =
    /^(-?[\d.]+)(-?)(-?[\d.]*)$/.exec(range.trim()) ?? [];
  if (low === undefined) return false;
  const first = Number(low);
  const last = high ? Number(high) : dash ? Number.POSITIVE_INFINITY : first;
  return value >= first && value <= last;
}

export const OPERATORS = {
  "==": comparison((order) => order === 0),
  "!=": comparison((order) => order !== 0),
  "<": comparison((order) => order < 0),
  ">": comparison((order) => order > 0),
  "<=": comparison((order) => order <= 0),
  ">=": comparison((order) => order >= 0),
  isin: {
    needsRight: true,
    test: (left, right, { budget }) => {
      budget.spendSearch(left.length, right.length);
      return left !== "" && fold(right).includes(fold(left));
    },
  },
  iswm: {
    needsRight: true,
    test: (left, right, { budget }) => {
      budget.spendSearch(left.length, right.length);
      return isMatch(compileWildcard(left), right);
    },
  },
  isnum: { needsRight: false, test: isNumberIn },
  ison: {
    needsRight: true,
    test: async (nick, channel, { chat, directory }) =>
      (await directory.member(chat, nick, channel)) !== null,
  },
  isop: {
    needsRight: true,
    test: (nick, channel, { chat, directory }) =>
      directory.isOp(chat, nick, channel),
  },
  isvoice: {
    needsRight: true,
    test: async (nick, channel, { chat, directory }) =>
      (await directory.member(chat, nick, channel))?.prefix.includes("+") ??
      false,
  },
} satisfies Record<string, OperatorRule>;

export type OperatorName = keyof typeof OPERATORS;

export const isOperatorName = (name: string): name is OperatorName =>
  isKeyOf(OPERATORS, name);

export const operatorRule = (name: OperatorName): OperatorRule =>
  OPERATORS[name];

export const isTruthy = (value: string): boolean =>
  !["", "0", "$false"].includes(fold(value));
