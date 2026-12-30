/** One command of a script failed. The script goes on with the next one. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandError";
  }
}

/** A script went over a limit, which ends the run. */
export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LimitError";
  }
}

/** Ends a run without a problem, as /halt does. */
export class HaltSignal extends Error {
  constructor() {
    super("Halted");
    this.name = "HaltSignal";
  }
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
