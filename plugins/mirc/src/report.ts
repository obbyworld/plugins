export interface Finding {
  line: number;
  message: string;
}

export class SyntaxProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyntaxProblem";
  }
}

export class Report {
  readonly errors: Finding[] = [];
  readonly warnings: Finding[] = [];

  error(line: number, message: string): void {
    this.errors.push({ line, message });
  }

  warn(line: number, message: string): void {
    const isKnown = this.warnings.some(
      (known) => known.line === line && known.message === message,
    );
    if (!isKnown) this.warnings.push({ line, message });
  }

  attempt<T>(line: number, work: () => T): T | null {
    try {
      return work();
    } catch (error) {
      if (!(error instanceof SyntaxProblem)) throw error;
      this.error(line, error.message);
      return null;
    }
  }
}
