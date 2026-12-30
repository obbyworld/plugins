const UNSAFE = /[\s\p{Cc},*?!@]/u;
const MAX_NICK_LENGTH = 64;
const MAX_HOST_LENGTH = 128;
const UNREAL_MAX_MINUTES = 9999;
const LOOPBACK =
  /^(localhost(\.localdomain)?|(::ffff:)?127(\.\d+){3}|[0:]+:0*1)$/i;

const isToken = (value: string, limit: number): boolean =>
  value.length > 0 &&
  value.length <= limit &&
  !UNSAFE.test(value) &&
  !/^[:$~]/.test(value);

export const isSafeNick = (nick: string): boolean =>
  isToken(nick, MAX_NICK_LENGTH);

// Everyone behind a gateway on the server itself shares its loopback host.
export const isKnownHost = (host: string | undefined): host is string =>
  host !== undefined &&
  host.length <= MAX_HOST_LENGTH &&
  !UNSAFE.test(host) &&
  !LOOPBACK.test(host) &&
  /[\p{L}\p{N}]/u.test(host) &&
  host.toLowerCase() !== "unknown";

export function hostMask(nick: string, host: string | undefined): string {
  if (isKnownHost(host)) return `*!*@${host}`;
  if (isSafeNick(nick)) return `${nick}!*@*`;
  throw new Error(
    "Set this ban by hand, a safe ban mask cannot hold this nick",
  );
}

interface Extban {
  prefix: string;
  letters: string;
}

function parseExtban(isupport: string | null): Extban | null {
  const match = /^([^,]?),([A-Za-z]+)$/.exec(isupport ?? "");
  return match ? { prefix: match[1] ?? "", letters: match[2] ?? "" } : null;
}

export function accountMask(
  isupport: string | null,
  account: string | undefined,
): string | null {
  const extban = parseExtban(isupport);
  if (!extban || !account || account === "0") return null;
  if (!isToken(account, MAX_NICK_LENGTH)) return null;
  const { prefix, letters } = extban;
  // UnrealIRCd and Solanum name the account ban "a", InspIRCd names it "R".
  if ((prefix === "~" || prefix === "$") && letters.includes("a"))
    return `${prefix}a:${account}`;
  if (prefix === "" && letters.includes("R")) return `R:${account}`;
  return null;
}

export function serverTimedMask(
  isupport: string | null,
  minutes: number,
  mask: string,
): string | null {
  const extban = parseExtban(isupport);
  return extban?.prefix === "~" &&
    extban.letters.includes("t") &&
    minutes <= UNREAL_MAX_MINUTES
    ? `~t:${minutes}:${mask}`
    : null;
}
