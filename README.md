# Obby plugins

This is the plugin catalog of [Obby](https://github.com/obbyworld/obby), an IRC client for the web, desktop and phones. A plugin adds menu items, slash commands and pages to Obby, or reacts to what happens in your channels.

![The member menu in Obby with a ban submenu, where the Moderation plugin adds bans for ten minutes, an hour, a day and a week](screenshots/moderation-menu.webp)

## Install a plugin

1. [Open Obby in your browser](https://hello.obby.world) or [download the desktop app](https://github.com/obbyworld/obby/releases/latest). The phone apps have no plugins.
2. Click the Obby logo at the top left, then **Plugins**. The page lists the plugins in this repo.
3. Click **Install** next to the one you want. Obby shows what it can do before you agree, and it runs right away.

To install a plugin from another repo, paste its GitHub address on the same page. Obby marks it as unreviewed, so install it only if you trust its author.

Click an installed plugin to open its page. There you can use it, take back a permission, see what it sent as you, turn it off or remove it.

## Write your own

A plugin is a GitHub repo with two files at its root. `obby-plugin.json` describes the plugin and lists the permissions it needs:

```json
{
  "id": "example.dice",
  "name": "Dice",
  "description": "Roll a die with /roll.",
  "author": "Example",
  "version": "1.0.0",
  "sdk": 1,
  "main": "plugin.js",
  "permissions": ["ui:commands", "send:message"]
}
```

`plugin.js` is the code, and `main` above points to it:

```js
obbyDefinePlugin((obby) =>
  obby.commands.set([
    {
      name: "roll",
      description: "Roll a die",
      run: ({ serverId, target }) => {
        if (!target) return;
        const number = Math.ceil(Math.random() * 6);
        return obby.irc.say(serverId, target, `rolled ${number}`);
      },
    },
  ]),
);
```

Push both files, paste the address of your repo on the **Plugins** page in Obby and click **Add**. When you push a change, raise `version` too, and Obby offers the update to everyone who installed the plugin.

For full examples, read [Moderation](plugins/moderation), which adds menus, settings and timed bans, and [mIRC Scripts](plugins/mirc), which runs a scripting language. The [SDK types](sdk/index.d.ts) list every permission, event and call.

A plugin runs in a sandbox and can only use those calls, so it cannot open a website, send data to a server of its own or read your passwords. Read the [threat model](https://github.com/obbyworld/obby/blob/main/ARCHITECTURE.md#plugins) to see how that works and which risks remain.

## Add a plugin to the catalog

Start from the [template](template), a small plugin in TypeScript with its own README:

```sh
cp -r template plugins/dice
```

1. Name the folder after your plugin, and change the `id`, `name`, `description` and `author` in its `obby-plugin.json`.
2. Write the plugin in `src/plugin.ts`, and describe it in its `README.md`. Obby links to that folder from the plugin's page.
3. Add the folder to `obby-plugins.json`.

Then run these and open a pull request. We read all of the code before we merge it.

```sh
npm install
npm run build
npm run typecheck
npm run lint
npm test
```

The build writes `dist/plugin.js` for each plugin, and `main` in its `obby-plugin.json` points there. Commit that file too, because Obby downloads it.

## License

[GPL-3.0](LICENSE)
