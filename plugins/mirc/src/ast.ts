import type { ActionName } from "./actions";
import type { ArithmeticOperator } from "./arithmetic";
import type { EventName } from "./events";
import type { IdentifierName } from "./identifiers";
import type { OperatorName } from "./operators";
import type { Pattern } from "./pattern";

export type Part =
  | { kind: "text"; value: string }
  | { kind: "variable"; name: string }
  | { kind: "parameter"; first: number; last: number | "end" }
  | { kind: "parameter-count" }
  | { kind: "identifier"; name: IdentifierName; args: Phrase[] }
  | { kind: "alias"; name: string; args: Phrase[] }
  | { kind: "choice"; condition: Condition; yes: Phrase; no: Phrase }
  | { kind: "required"; part: Part };

export type Word = readonly Part[];

export type Phrase = readonly Word[];

export type Condition =
  | { kind: "all" | "any"; items: Condition[] }
  | { kind: "not"; item: Condition }
  | { kind: "truthy"; value: Phrase }
  | {
      kind: "compare";
      operator: OperatorName;
      left: Phrase;
      right: Phrase | null;
    };

export type Switches = ReadonlyMap<string, number | null>;

export type AssignedValue =
  | { kind: "phrase"; phrase: Phrase }
  | {
      kind: "arithmetic";
      operator: ArithmeticOperator;
      left: Word;
      right: Word;
    };

export type VariableScope = "local" | "global" | "nearest";

export type SimpleCommand = { line: number } & (
  | {
      kind: "action";
      name: ActionName;
      switches: Switches;
      target: Word | "current";
      words: Phrase;
    }
  | { kind: "call"; name: string; words: Phrase }
  | {
      kind: "assign";
      scope: VariableScope;
      variable: string;
      value: AssignedValue;
      seconds: number | null;
    }
  | {
      kind: "adjust";
      variable: string;
      direction: 1 | -1;
      amount: Phrase;
      seconds: number | null;
    }
  | { kind: "unset"; variables: Pattern[] }
);

export type Statement =
  | SimpleCommand
  | {
      kind: "if";
      line: number;
      branches: { condition: Condition; body: Statement[] }[];
      otherwise: Statement[];
    }
  | { kind: "while"; line: number; condition: Condition; body: Statement[] }
  | { kind: "return"; line: number; value: Phrase }
  | { kind: "halt"; line: number }
  | {
      kind: "timer";
      line: number;
      name: Word;
      isMilliseconds: boolean;
      repetitions: Word;
      interval: Word;
      command: SimpleCommand;
    }
  | { kind: "stop-timer"; line: number; name: Word | "all" };

export interface Place {
  channels: "any" | readonly string[];
  isPrivate: boolean;
}

export interface EventHandler {
  line: number;
  event: EventName;
  trigger: "anyone" | "others" | "me";
  needsOp: boolean;
  match: Pattern | null;
  place: Place;
  body: Statement[];
}

export interface Alias {
  line: number;
  name: string;
  isLocal: boolean;
  body: Statement[];
}

export interface MenuEntry {
  line: number;
  label: string;
  body: Statement[];
}

export interface Program {
  handlers: EventHandler[];
  aliases: ReadonlyMap<string, Alias>;
  menu: MenuEntry[];
}
