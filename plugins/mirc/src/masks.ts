const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

function widenHost(host: string): string {
  if (IPV4.test(host)) return `${host.slice(0, host.lastIndexOf("."))}.*`;
  if (host.includes(":")) return `${host.slice(0, host.lastIndexOf(":"))}:*`;
  const labels = host.split(".");
  return labels.length > 2 ? `*.${labels.slice(1).join(".")}` : host;
}

interface Address {
  nick: string;
  user: string;
  host: string;
}

export function toAddress(nick: string, rawHost: string): Address {
  const at = rawHost.lastIndexOf("@");
  return at === -1
    ? { nick, user: "*", host: rawHost }
    : { nick, user: rawHost.slice(0, at), host: rawHost.slice(at + 1) };
}

export function parseAddress(text: string): Address | null {
  const bang = text.indexOf("!");
  const at = text.lastIndexOf("@");
  return bang > 0 && at > bang
    ? toAddress(text.slice(0, bang), text.slice(bang + 1))
    : null;
}

export function maskOf(
  { nick, user, host }: Address,
  type: number,
): string | null {
  const anyUser = `*${user.replace(/^[~*]/, "")}`;
  const wideHost = widenHost(host);
  const masks = [
    `*!${user}@${host}`,
    `*!${anyUser}@${host}`,
    `*!*@${host}`,
    `*!${anyUser}@${wideHost}`,
    `*!*@${wideHost}`,
    `${nick}!${user}@${host}`,
    `${nick}!${anyUser}@${host}`,
    `${nick}!*@${host}`,
    `${nick}!${anyUser}@${wideHost}`,
    `${nick}!*@${wideHost}`,
  ];
  return masks[type] ?? null;
}
