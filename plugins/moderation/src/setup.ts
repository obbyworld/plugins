import type { PluginApi, PluginEvents, SettingValue } from "@obby/plugin-sdk";
import { TimedBans } from "../../../shared/timed-bans";
import { timedBanRows } from "../../../shared/timed-bans-page";
import type { BanDeps } from "./ban";
import { coalesce } from "./coalesce";
import { readConfig } from "./config";
import { setMenus } from "./menus";
import { buildPage } from "./page";
import { Roster } from "./roster";
import { SeenIndex } from "./seen";
import { shorten } from "./text";

const SEEN_PREFIX = "seen:";
export const SAVE_DELAY = 5_000;
export const RENDER_DELAY = 500;
const MAX_QUERY_LENGTH = 128;

export async function setup(api: PluginApi): Promise<void> {
  const roster = new Roster();
  const seen = new SeenIndex();
  const unsaved = new Set<string>();
  let query = "";
  let notice: string | undefined;

  const render = (): Promise<void> =>
    api.page.set(
      buildPage({
        timedBans: timedBanRows(timedBans),
        query,
        results: seen.search(query, Date.now()),
        notice,
        forgetHosts,
        search: (value) => {
          query = shorten(value.trim(), MAX_QUERY_LENGTH);
          return render();
        },
      }),
    );
  // Many bans can change at once, so we draw the page once for all of them.
  const refresh = coalesce(render, RENDER_DELAY);

  const timedBans = new TimedBans(api.irc, api.storage, refresh);
  const deps: BanDeps = {
    api,
    roster,
    timedBans,
    notify: (text) => {
      notice = text;
      refresh();
    },
  };

  const saveSeen = (serverId: string): Promise<void> => {
    const sightings = seen.pruneAndList(serverId, Date.now());
    const key = SEEN_PREFIX + serverId;
    return sightings.length > 0
      ? api.storage.set(key, sightings)
      : api.storage.delete(key);
  };
  const loadSeen = async () => {
    for (const key of await api.storage.list(SEEN_PREFIX)) {
      const serverId = key.slice(SEEN_PREFIX.length);
      seen.restore(serverId, await api.storage.get(key));
      await saveSeen(serverId);
    }
  };
  const loaded = loadSeen();

  const save = async () => {
    await loaded;
    const servers = [...unsaved];
    unsaved.clear();
    for (const serverId of servers) await saveSeen(serverId);
  };
  const scheduleSave = coalesce(save, SAVE_DELAY);
  const forgetHosts = async () => {
    seen.clear();
    unsaved.clear();
    for (const key of await api.storage.list(SEEN_PREFIX))
      await api.storage.delete(key);
    await render();
  };
  const recordSighting = (
    serverId: string,
    nick: string,
    host: string | undefined,
  ) => {
    if (!host || !seen.record(serverId, [host, nick, Date.now()])) return;
    unsaved.add(serverId);
    scheduleSave();
  };

  const onJoin = ({ serverId, nick, host, account }: PluginEvents["join"]) => {
    roster.set(serverId, nick, { host, account });
    recordSighting(serverId, nick, host);
  };
  const onNick = ({ serverId, nick, newNick }: PluginEvents["nick"]) => {
    const identity = roster.get(serverId, nick);
    roster.delete(serverId, nick);
    // The new nick may still have the host of whoever used it before.
    roster.delete(serverId, newNick);
    if (!identity) return;
    roster.set(serverId, newNick, identity);
    recordSighting(serverId, nick, identity.host);
    recordSighting(serverId, newNick, identity.host);
  };
  const applySettings = (values: Record<string, SettingValue>) =>
    setMenus(deps, readConfig(values));

  api.on("join", onJoin);
  api.on("nick", onNick);
  api.on("quit", ({ serverId, nick }) => roster.delete(serverId, nick));
  api.on("mode", (event) => timedBans.onMode(event));
  api.on("connect", (event) => {
    roster.clear(event.serverId);
    timedBans.onConnect(event);
  });
  api.on("settings", applySettings);

  await timedBans.load();
  await loaded;
  await render();
  // We leave this promise alone, so Obby reports a refused menu and our timers keep running.
  void api.settings.get().then(applySettings);
}
