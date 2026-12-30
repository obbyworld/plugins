import { applyArithmetic } from "./arithmetic";
import type { AssignedValue, Condition, Part, Phrase, Word } from "./ast";
import type { Chat, ChatDirectory } from "./chat";
import { HaltSignal } from "./errors";
import { type IdentifierContext, identifierRule } from "./identifiers";
import { type Budget, checkLength, limitText } from "./limits";
import { isTruthy, operatorRule } from "./operators";
import { formatNumber, toNumber } from "./text";
import type { Variables } from "./variables";

export interface Frame {
  params: readonly string[];
  locals: Variables;
  isCalledAsIdentifier: boolean;
  depth: number;
}

interface ValueSources {
  chat: Chat;
  directory: ChatDirectory;
  globals: Variables;
  budget: Budget;
  callAlias: (
    name: string,
    params: readonly string[],
    caller: Frame,
    isIdentifier: boolean,
  ) => Promise<string>;
}

export class ValueReader {
  constructor(private readonly sources: ValueSources) {}

  async readAssigned(value: AssignedValue, frame: Frame): Promise<string> {
    if (value.kind === "phrase") return this.read(value.phrase, frame);
    const left = await this.readWord(value.left, frame);
    const right = await this.readWord(value.right, frame);
    const leftNumber = toNumber(left);
    const rightNumber = toNumber(right);
    return leftNumber === null || rightNumber === null
      ? limitText(
          [left, value.operator, right].filter((text) => text !== "").join(" "),
        )
      : formatNumber(applyArithmetic(value.operator, leftNumber, rightNumber));
  }

  async test(condition: Condition, frame: Frame): Promise<boolean> {
    this.sources.budget.spend();
    switch (condition.kind) {
      case "all":
        for (const item of condition.items)
          if (!(await this.test(item, frame))) return false;
        return true;
      case "any":
        for (const item of condition.items)
          if (await this.test(item, frame)) return true;
        return false;
      case "not":
        return !(await this.test(condition.item, frame));
      case "truthy":
        return isTruthy(await this.read(condition.value, frame));
      case "compare":
        return operatorRule(condition.operator).test(
          await this.read(condition.left, frame),
          condition.right ? await this.read(condition.right, frame) : "",
          this.contextOf(frame),
        );
    }
  }

  private contextOf({ isCalledAsIdentifier }: Frame): IdentifierContext {
    return {
      chat: this.sources.chat,
      directory: this.sources.directory,
      isCalledAsIdentifier,
      budget: this.sources.budget,
    };
  }

  async readWords(phrase: Phrase, frame: Frame): Promise<string[]> {
    const words: string[] = [];
    let length = 0;
    for (const word of phrase) {
      const text = await this.readWord(word, frame);
      length += text.length + 1;
      checkLength(length - 1);
      words.push(text);
    }
    return words;
  }

  async read(phrase: Phrase, frame: Frame): Promise<string> {
    return (await this.readWords(phrase, frame))
      .filter((word) => word !== "")
      .join(" ");
  }

  async readWord(word: Word, frame: Frame): Promise<string> {
    let text = "";
    for (const part of word)
      text = limitText(text + (await this.readPart(part, frame)));
    return text;
  }

  private async readPart(part: Part, frame: Frame): Promise<string> {
    this.sources.budget.spend();
    switch (part.kind) {
      case "text":
        return part.value;
      case "variable":
        return frame.locals.has(part.name)
          ? frame.locals.get(part.name)
          : this.sources.globals.get(part.name);
      case "parameter":
        return frame.params
          .slice(part.first - 1, part.last === "end" ? undefined : part.last)
          .join(" ");
      case "parameter-count":
        return String(frame.params.length);
      case "required": {
        const value = await this.readPart(part.part, frame);
        if (!value) throw new HaltSignal();
        return value;
      }
      case "choice":
        return this.read(
          (await this.test(part.condition, frame)) ? part.yes : part.no,
          frame,
        );
      case "alias":
        return this.sources.callAlias(
          part.name,
          await this.readAll(part.args, frame),
          frame,
          true,
        );
      case "identifier":
        return identifierRule(part.name).read(
          await this.readAll(part.args, frame),
          this.contextOf(frame),
        );
    }
  }

  private async readAll(
    phrases: readonly Phrase[],
    frame: Frame,
  ): Promise<string[]> {
    const values: string[] = [];
    let length = 0;
    for (const phrase of phrases) {
      const value = await this.read(phrase, frame);
      length += value.length;
      checkLength(length);
      values.push(value);
    }
    return values;
  }
}
