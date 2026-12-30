# Moderation

Moderation is an [Obby](https://github.com/obbyworld/obby) plugin that adds ready made warnings, kicks and timed bans to the member menu.

![The member menu in Obby with a ban submenu that offers bans for ten minutes, an hour, a day and a week](../../screenshots/moderation-menu.webp)

## Use it

Open **Plugins** in Obby and install **Moderation**. Then right-click someone in a channel where you are an operator.

- **Warn** and **kick** list your ready made reasons.
- **Ban for 10m, 1h, 1d or 1w** kicks the person and bans their host for that time.
- **Ban by account** kicks the person and bans their account until you unban it, so a new nick or host does not help. If the person has no account or the server cannot ban accounts, the plugin bans the host and tells you on its page.

If Obby does not know the person's host, the plugin bans the nick.

Change the reasons and the ban lengths in the settings on the plugin's page.

## Timed bans

Some servers can lift a ban of less than a week on their own, and then the plugin leaves it to the server. The plugin lifts all other bans itself, so Obby has to be open and you need to be an operator at that moment. If you are not, it waits until you are.

The plugin's page lists the bans it still has to lift. You can lift one early there.

## Find other nicks

The plugin remembers which nicks it saw on each host for 90 days. Search for a nick or a host on the plugin's page to see the others. Two people can share a host, so treat a match as a hint. This list stays on your device, and **Forget all hosts** deletes it.
