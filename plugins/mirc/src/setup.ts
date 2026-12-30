import type { PluginApi } from "@obby/plugin-sdk";
import { TimedBans } from "../../../shared/timed-bans";
import { ChatDirectory } from "./chat";
import { listenToEvents } from "./events";
import { ScriptLibrary } from "./library";
import { Outbox } from "./outbox";
import { ScriptPage } from "./page";
import { Surfaces } from "./surfaces";

export async function setup(obby: PluginApi): Promise<void> {
  const directory = new ChatDirectory(obby.irc);
  const outbox = new Outbox(obby);
  const timedBans: TimedBans = new TimedBans(
    {
      ...obby.irc,
      // Scripts share the same allowance, so an unban waits for its turn.
      unban: (...ban) =>
        outbox.perform(
          "sends",
          () => {},
          ({ irc }) => irc.unban(...ban),
        ),
    },
    obby.storage,
    () => page.refreshSoon(),
  );
  const library: ScriptLibrary = new ScriptLibrary(
    obby.storage,
    { directory, outbox, timedBans },
    () => page.refreshSoon(),
  );
  const surfaces = new Surfaces(obby, directory, library);
  const page = new ScriptPage(obby.page, library, surfaces, timedBans);

  await timedBans.load();
  await library.load();
  listenToEvents(
    obby,
    directory,
    (event) => library.listensTo(event),
    (occurrence) => library.dispatch(occurrence),
  );
  obby.on("mode", (event) => timedBans.onMode(event));
  obby.on("connect", (event) => timedBans.onConnect(event));
  await surfaces.sync();
  await page.draw();
  await library.startAll();
}
