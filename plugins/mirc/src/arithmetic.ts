import { CommandError } from "./errors";
import { isKeyOf } from "./keys";
import { SCRIPT_LIMITS } from "./limits";
import { toNumber } from "./text";

const OPERATORS = {
  "+": { precedence: 1, apply: (a: number, b: number) => a + b },
  "-": { precedence: 1, apply: (a: number, b: number) => a - b },
  "*": { precedence: 2, apply: (a: number, b: number) => a * b },
  "/": { precedence: 2, apply: (a: number, b: number) => a / b },
  "%": { precedence: 2, apply: (a: number, b: number) => a % b },
  "^": { precedence: 3, apply: (a: number, b: number) => a ** b },
};

export type ArithmeticOperator = keyof typeof OPERATORS;

export const isArithmeticOperator = (
  text: string,
): text is ArithmeticOperator => isKeyOf(OPERATORS, text);

export const applyArithmetic = (
  operator: ArithmeticOperator,
  left: number,
  right: number,
): number => OPERATORS[operator].apply(left, right);

const TOKEN = /\d+(?:\.\d*)?|\.\d+|[-+*/%^()]|[^\s\d.+*/%^()-]+|\./g;

export function calculate(formula: string): number {
  const tokens = formula.match(TOKEN) ?? [];
  let position = 0;
  let depth = 0;

  const readValue = (): number => {
    const token = tokens[position];
    position += 1;
    if (token === "-") return -readOperation(3);
    if (token === "+") return readOperation(3);
    if (token !== "(") return toNumber(token ?? "") ?? 0;
    const value = readOperation(1);
    if (tokens[position] === ")") position += 1;
    return value;
  };

  const readOperation = (lowest: number): number => {
    depth += 1;
    if (depth > SCRIPT_LIMITS.nesting)
      throw new CommandError("Use fewer brackets or signs in $calc");
    let value = readValue();
    for (;;) {
      const token = tokens[position] ?? "";
      if (!isArithmeticOperator(token)) break;
      const { precedence, apply } = OPERATORS[token];
      if (precedence < lowest) break;
      position += 1;
      value = apply(value, readOperation(precedence + 1));
    }
    depth -= 1;
    return value;
  };

  const result = readOperation(1);
  return Number.isFinite(result) ? result : 0;
}
