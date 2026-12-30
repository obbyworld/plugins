import type { Condition, Statement } from "./ast";
import { parseCommand } from "./commands";
import {
  nested,
  type ParseScope,
  parseCondition,
  splitCondition,
} from "./expressions";
import type { Token } from "./lexer";
import { SyntaxProblem } from "./report";
import { fold } from "./text";

interface Branch {
  condition: Condition;
  body: Statement[];
}

interface ElseLine {
  keyword: string;
  rest: string;
  line: number;
}

export class StatementParser {
  private position = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly scope: ParseScope,
  ) {}

  parseBody(): Statement[] {
    const statements = this.parseUntilClose(this.scope);
    const extra = this.tokens[this.position];
    if (extra) this.scope.report.error(extra.line, "Remove this extra }");
    return statements;
  }

  private parseUntilClose(scope: ParseScope): Statement[] {
    const statements: Statement[] = [];
    for (;;) {
      const token = this.tokens[this.position];
      if (!token || token.kind === "close") return statements;
      if (token.kind === "separator") {
        this.position += 1;
        continue;
      }
      const parsed = scope.report.attempt(token.line, () =>
        this.parseStatement({ ...scope, line: token.line }),
      );
      if (parsed) {
        statements.push(...parsed);
        continue;
      }
      do this.skipStatement();
      while (this.takeElse());
    }
  }

  private skipStatement(): void {
    let depth = 0;
    for (;;) {
      const token = this.tokens[this.position];
      if (!token) return;
      if (depth === 0 && (token.kind === "separator" || token.kind === "close"))
        return;
      if (token.kind === "open") depth += 1;
      if (token.kind === "close") depth -= 1;
      this.position += 1;
    }
  }

  private parseStatement(scope: ParseScope): Statement[] {
    const token = this.tokens[this.position];
    if (token?.kind === "open") return this.parseBlock(scope);
    if (token?.kind !== "text") return [];
    return this.parseText(token.text, scope);
  }

  private parseText(text: string, scope: ParseScope): Statement[] {
    const [, keyword = "", rest = ""] = /^\/*(\w*) ?(.*)$/.exec(text) ?? [];
    switch (fold(keyword)) {
      case "if":
        return [this.parseIf(rest, scope)];
      case "while": {
        const { condition, body } = this.parseBranch(rest, scope);
        return [{ kind: "while", line: scope.line, condition, body }];
      }
      case "else":
      case "elseif":
        throw new SyntaxProblem(`Write an if before this ${fold(keyword)}`);
      default:
        break;
    }
    const statements = parseCommand(text, scope);
    this.position += 1;
    if (this.tokens[this.position]?.kind === "open")
      throw new SyntaxProblem("Remove the { after this command");
    return statements;
  }

  private parseBlock(scope: ParseScope): Statement[] {
    this.position += 1;
    const statements = nested(scope, (inner) => this.parseUntilClose(inner));
    if (this.tokens[this.position]?.kind !== "close")
      throw new SyntaxProblem("Close this { with a }");
    this.position += 1;
    return statements;
  }

  private parseBranch(text: string, scope: ParseScope): Branch {
    const isBlockNext = this.tokens[this.position + 1]?.kind === "open";
    const { condition, rest } = splitCondition(text, isBlockNext);
    return {
      condition: parseCondition(condition, scope),
      body: this.parseBranchBody(rest, scope),
    };
  }

  private parseBranchBody(text: string, scope: ParseScope): Statement[] {
    if (text) return nested(scope, (inner) => this.parseText(text, inner));
    this.position += 1;
    this.skipSeparators();
    if (this.tokens[this.position]?.kind !== "open")
      throw new SyntaxProblem("Write a command or a { block } here");
    return this.parseBlock(scope);
  }

  private parseIf(text: string, scope: ParseScope): Statement {
    const branches = [this.parseBranch(text, scope)];
    for (;;) {
      const next = this.takeElse();
      if (!next)
        return { kind: "if", line: scope.line, branches, otherwise: [] };
      const inner = { ...scope, line: next.line };
      if (next.keyword === "else")
        return {
          kind: "if",
          line: scope.line,
          branches,
          otherwise: this.parseBranchBody(next.rest, inner),
        };
      branches.push(this.parseBranch(next.rest, inner));
    }
  }

  private skipSeparators(): void {
    while (this.tokens[this.position]?.kind === "separator") this.position += 1;
  }

  private takeElse(): ElseLine | null {
    const start = this.position;
    this.skipSeparators();
    const token = this.tokens[this.position];
    const found =
      token?.kind === "text" && /^(else|elseif)(?: (.*)|)$/i.exec(token.text);
    if (token && found) {
      const [, keyword = "", rest = ""] = found;
      return { keyword: fold(keyword), rest, line: token.line };
    }
    this.position = start;
    return null;
  }
}
