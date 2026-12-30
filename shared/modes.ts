export interface ChannelModes {
  /** The symbol of each rank by its mode letter, highest rank first. */
  ranks: ReadonlyMap<string, string>;
  withValue: string;
  withValueWhenSet: string;
}

export interface ModeChange {
  sign: "+" | "-";
  letter: string;
  value: string | null;
}

const DEFAULT_PREFIX = "(qaohv)~&@%+";
const DEFAULT_MODES = "beI,k,l,imnpst";

/** Reads the `PREFIX` and `CHANMODES` that a server announces. */
export function toChannelModes(
  prefix: string | null,
  modes: string | null,
): ChannelModes {
  const [, letters = "", symbols = ""] =
    /^\(([^)]*)\)(.*)$/.exec(prefix ?? DEFAULT_PREFIX) ?? [];
  const [lists = "", always = "", whenSet = ""] = (
    modes ?? DEFAULT_MODES
  ).split(",");
  return {
    ranks: new Map(
      [...letters].map((letter, index) => [letter, symbols[index] ?? ""]),
    ),
    withValue: letters + lists + always,
    withValueWhenSet: whenSet,
  };
}

/** Every rank from the highest down to this symbol, by mode letter. */
export function ranksDownTo(
  { ranks }: ChannelModes,
  symbol: string,
): Map<string, string> {
  const all = [...ranks];
  const lowest = all.findIndex(([, each]) => each === symbol);
  return new Map(all.slice(0, lowest + 1));
}

export function splitModes(
  modes: string,
  args: readonly string[],
  { withValue, withValueWhenSet }: ChannelModes,
): ModeChange[] {
  const values = [...args];
  const changes: ModeChange[] = [];
  let sign: ModeChange["sign"] = "+";
  for (const letter of modes) {
    if (letter === "+" || letter === "-") {
      sign = letter;
      continue;
    }
    const hasValue =
      withValue.includes(letter) ||
      (sign === "+" && withValueWhenSet.includes(letter));
    changes.push({
      sign,
      letter,
      value: hasValue ? (values.shift() ?? null) : null,
    });
  }
  return changes;
}
