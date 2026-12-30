# Obby plugins

This is the plugin catalog of [Obby](https://github.com/obbyworld/obby), an IRC client for the web, desktop and phones. A plugin adds menu items, slash commands and pages to Obby, or reacts to what happens in your channels.

![The member menu in Obby with a ban submenu, where the Moderation plugin adds bans for ten minutes, an hour, a day and a week](screenshots/moderation-menu.webp)

## Install a plugin

1. [Open Obby in your browser](https://hello.obby.world) or [download the desktop app](https://github.com/obbyworld/obby/releases/latest). The phone apps have no plugins.
2. Click the Obby logo at the top left, then **Plugins**. The page lists the plugins in this repo.
3. Click **Install** next to the one you want. Obby shows what it can do before you agree, and it runs right away.

To install a plugin from another repo, paste its GitHub address on the same page. Obby marks it as unreviewed, so install it only if you trust its author.

Click an installed plugin to open its page. There you can use it, take back a permission, see what it sent as you, turn it off or remove it.

## Plugins in this repo

### [Moderation](plugins/moderation)

Right-click someone in a channel where you are an operator to warn, kick or ban them with a ready made reason. A ban can last ten minutes, an hour, a day or a week. The plugin lifts it when the time is up, or as soon as you are back online and an operator again. On the plugin's page you can look up which other nicks it has seen on the same host.

### [mIRC Scripts](plugins/mirc)

Open the plugin's page and paste a script written for [mIRC](https://www.mirc.com). Obby shows you what the script does before you add it. It supports `on` events, aliases as slash commands, nicklist menus, timers and variables. Files, sockets, dialogs and `/run` are not supported.

![The page of the mIRC Scripts plugin, reviewing a script before it is added](screenshots/mirc-review.webp)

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
      run: ({ serverId, target }) =>
        obby.irc.say(serverId, target, `rolled ${Math.ceil(Math.random() * 6)}`),
    },
  ]),
);
```

Push both files, paste the address of your repo on the **Plugins** page in Obby and click **Add**. When you push a change, raise `version` too, and Obby offers the update to everyone who installed the plugin.

The [SDK types](sdk/index.d.ts) list every permission, event and call. A plugin runs in a sandbox and can only use those calls, so it cannot open a website, send data to a server of its own or read your passwords. Read the [threat model](https://github.com/obbyworld/obby/blob/main/ARCHITECTURE.md#plugins) to see how that works and which risks remain.

## Add a plugin to the catalog

Open a pull request that puts your plugin in `plugins/` and adds its folder to `obby-plugins.json`. Plugins here are written in TypeScript in `src/plugin.ts`. We read all of the code before we merge it.

Run these before you open the pull request:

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
