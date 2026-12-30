"use strict";
(() => {
  // sdk/index.js
  var definePlugin = (setup2) => globalThis.obbyDefinePlugin(setup2);
  var LIMITS = Object.freeze({
    label: 60,
    text: 300,
    menuItems: 20,
    commands: 50,
    sections: 10,
    rows: 100,
    pageRows: 300,
    actions: 5,
    fields: 10,
    fieldValue: 4e4,
    messageBytes: 400,
    sendBurst: 10,
    sendsPerSecond: 1,
    lineBurst: 30,
    linesPerSecond: 5,
    surfaceBurst: 20,
    surfacesPerSecond: 4,
    callLength: 128 * 1024,
    callBurst: 1e3,
    callsPerSecond: 300,
    storageKey: 100,
    storageValue: 1e5,
    storageTotal: 1e6
  });

  // shared/modes.ts
  var DEFAULT_PREFIX = "(qaohv)~&@%+";
  var DEFAULT_MODES = "beI,k,l,imnpst";
  function toChannelModes(prefix, modes) {
    const [, letters = "", symbols = ""] = /^\(([^)]*)\)(.*)$/.exec(prefix ?? DEFAULT_PREFIX) ?? [];
    const [lists = "", always = "", whenSet = ""] = (modes ?? DEFAULT_MODES).split(",");
    return {
      ranks: new Map(
        [...letters].map((letter, index) => [letter, symbols[index] ?? ""])
      ),
      withValue: letters + lists + always,
      withValueWhenSet: whenSet
    };
  }
  function ranksDownTo({ ranks }, symbol) {
    const all = [...ranks];
    const lowest = all.findIndex(([, each]) => each === symbol);
    return new Map(all.slice(0, lowest + 1));
  }
  function splitModes(modes, args, { withValue, withValueWhenSet }) {
    const values = [...args];
    const changes = [];
    let sign = "+";
    for (const letter of modes) {
      if (letter === "+" || letter === "-") {
        sign = letter;
        continue;
      }
      const hasValue = withValue.includes(letter) || sign === "+" && withValueWhenSet.includes(letter);
      changes.push({
        sign,
        letter,
        value: hasValue ? values.shift() ?? null : null
      });
    }
    return changes;
  }

  // shared/timed-bans.ts
  var TIMED_BANS_KEY = "timed-bans";
  var MAX_TIMED_BANS = LIMITS.rows;
  var DAY = 864e5;
  var FIRST_RETRY = 5e3;
  var LAST_RETRY = 36e5;
  var ECHO_WAIT = 3e4;
  var LIFT_EVERY = 2e3 / LIMITS.sendsPerSecond;
  var isSame = (a, b) => a.toLowerCase() === b.toLowerCase();
  var keyOf = ({ serverId, channel, mask }) => JSON.stringify([serverId, channel.toLowerCase(), mask.toLowerCase()]);
  function readSavedBan(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    const { serverId, channel, mask, due } = value;
    return typeof serverId === "string" && typeof channel === "string" && typeof mask === "string" && typeof due === "number" ? { serverId, channel, mask, due } : null;
  }
  var newEntry = (ban2, isSeen) => ({
    ban: ban2,
    tryAt: ban2.due,
    refusals: 0,
    unanswered: 0,
    isSeen
  });
  var ranksThatBan = (modes) => ranksDownTo(modes, [...modes.ranks.values()].includes("%") ? "%" : "@");
  var TimedBans = class {
    constructor(irc, storage, onChange) {
      this.irc = irc;
      this.storage = storage;
      this.onChange = onChange;
    }
    irc;
    storage;
    onChange;
    entries = /* @__PURE__ */ new Map();
    queue = Promise.resolve();
    timer;
    lastLiftAt = Number.NEGATIVE_INFINITY;
    list() {
      return [...this.entries.values()].map(({ ban: ban2, problem }) => ({ ...ban2, problem })).sort((a, b) => a.due - b.due);
    }
    async load() {
      const saved = await this.storage.get(TIMED_BANS_KEY);
      for (const value of Array.isArray(saved) ? saved : []) {
        const ban2 = readSavedBan(value);
        if (ban2) this.entries.set(keyOf(ban2), newEntry(ban2, true));
      }
      this.schedule();
    }
    /** `null` bans for good, also when the mask was banned for some time before. */
    place(ban2, durationMs) {
      return this.inTurn(async () => {
        const { serverId, channel, mask } = ban2;
        const previous = this.entries.get(keyOf(ban2));
        if (durationMs === null) {
          await this.irc.ban(serverId, channel, mask);
          if (previous) await this.replace(ban2, void 0);
          return;
        }
        if (!await this.canLift(ban2))
          throw new Error(`Get op in ${channel} to ban for some time`);
        if (!previous && this.entries.size >= MAX_TIMED_BANS)
          throw new Error(
            `Lift some timed bans first, ${MAX_TIMED_BANS} of them fit`
          );
        const due = Math.max(Date.now() + durationMs, previous?.ban.due ?? 0);
        try {
          await this.replace(ban2, newEntry({ ...ban2, due }, false));
          await this.irc.ban(serverId, channel, mask);
        } catch (error) {
          await this.replace(ban2, previous);
          throw error;
        }
      });
    }
    liftNow(ban2) {
      return this.inTurn(async () => {
        const entry = this.entries.get(keyOf(ban2));
        if (!entry) return;
        const due = Math.min(entry.ban.due, Date.now());
        await this.replace(ban2, newEntry({ ...entry.ban, due }, entry.isSeen));
      });
    }
    /** Leaves the ban in place for good. */
    forget(ban2) {
      return this.inTurn(async () => {
        if (this.entries.has(keyOf(ban2))) await this.replace(ban2, void 0);
      });
    }
    onConnect({ serverId }) {
      this.retryNow((ban2) => ban2.serverId === serverId);
    }
    onMode(event) {
      const { serverId, channel, modes, args } = event;
      return this.inTurn(async () => {
        const isHere = (ban2) => ban2.serverId === serverId && isSame(ban2.channel, channel);
        if (![...this.entries.values()].some(({ ban: ban2 }) => isHere(ban2))) return;
        const channelModes = await this.modesOf(serverId);
        const lifters = ranksThatBan(channelModes);
        for (const change of splitModes(modes, args, channelModes)) {
          const { sign, letter, value } = change;
          if (value === null) continue;
          if (letter === "b") {
            const ban2 = { serverId, channel, mask: value };
            await this.onBanChange(ban2, sign === "+");
          } else if (sign === "+" && lifters.has(letter)) {
            if (isSame(value, await this.ownNick(serverId)))
              this.retryNow(isHere);
          }
        }
      });
    }
    async onBanChange(ban2, isBanned) {
      const entry = this.entries.get(keyOf(ban2));
      if (!entry) return;
      if (isBanned) entry.isSeen = true;
      else if (entry.isSeen || entry.unanswered > 0)
        await this.replace(ban2, void 0);
    }
    retryNow(isWanted) {
      for (const entry of this.entries.values()) {
        if (!isWanted(entry.ban)) continue;
        entry.tryAt = entry.ban.due;
        entry.refusals = 0;
        entry.unanswered = Math.min(entry.unanswered, 1);
      }
      this.schedule();
    }
    async replace(ban2, entry) {
      if (entry) this.entries.set(keyOf(ban2), entry);
      else this.entries.delete(keyOf(ban2));
      this.schedule();
      this.onChange();
      if (this.entries.size === 0) await this.storage.delete(TIMED_BANS_KEY);
      else
        await this.storage.set(
          TIMED_BANS_KEY,
          [...this.entries.values()].map(({ ban: saved }) => ({ ...saved }))
        );
    }
    schedule() {
      clearTimeout(this.timer);
      if (this.entries.size === 0) return;
      const next = Math.max(
        Math.min(...[...this.entries.values()].map(({ tryAt }) => tryAt)),
        this.lastLiftAt + LIFT_EVERY
      );
      const wait = Math.min(Math.max(next - Date.now(), 0), DAY);
      this.timer = setTimeout(() => this.inTurn(() => this.liftFirstDue()), wait);
    }
    async liftFirstDue() {
      const now = Date.now();
      const entry = [...this.entries.values()].filter(({ tryAt }) => tryAt <= now).sort((a, b) => a.tryAt - b.tryAt)[0];
      if (entry) await this.lift(entry);
      this.schedule();
    }
    async lift(entry) {
      const problem = await this.tryToLift(entry.ban);
      const now = Date.now();
      if (problem === null) {
        this.lastLiftAt = now;
        entry.tryAt = now + Math.min(ECHO_WAIT * 2 ** entry.unanswered, DAY);
        entry.unanswered += 1;
        entry.problem = "Waiting for the server to lift this ban. Forget it if it is gone.";
      } else {
        entry.tryAt = now + Math.min(FIRST_RETRY * 2 ** entry.refusals, LAST_RETRY);
        entry.refusals += 1;
        entry.problem = problem;
      }
      this.onChange();
    }
    async tryToLift(ban2) {
      const { serverId, channel, mask } = ban2;
      try {
        if (!await this.canLift(ban2))
          return `Get op in ${channel} to lift this ban`;
        await this.irc.unban(serverId, channel, mask);
        return null;
      } catch (error) {
        if (error instanceof Error) return `Retrying: ${error.message}`;
        throw error;
      }
    }
    async canLift({ serverId, channel }) {
      const [nick, members, modes] = await Promise.all([
        this.ownNick(serverId),
        this.irc.members(serverId, channel),
        this.modesOf(serverId)
      ]);
      const prefix = members.find((each) => isSame(each.nick, nick))?.prefix ?? "";
      return [...ranksThatBan(modes).values()].some(
        (symbol) => prefix.includes(symbol)
      );
    }
    async ownNick(serverId) {
      const servers = await this.irc.servers();
      return servers.find(({ id }) => id === serverId)?.nick ?? "";
    }
    async modesOf(serverId) {
      const [prefix, modes] = await Promise.all([
        this.irc.isupport(serverId, "PREFIX"),
        this.irc.isupport(serverId, "CHANMODES")
      ]);
      return toChannelModes(prefix, modes);
    }
    inTurn(task) {
      const done = this.queue.then(task);
      this.queue = Promise.allSettled([done]);
      return done;
    }
  };

  // plugins/mirc/src/text.ts
  var encoder = new TextEncoder();
  var byteLength = (text) => encoder.encode(text).length;
  function fold(text) {
    const lower = text.toLowerCase();
    return lower.length === text.length ? lower : text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  }
  var isSameText = (a, b) => fold(a) === fold(b);
  var toOneLine = (text) => (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters IRC cannot carry
    text.replace(/[\0\x01\r\n]+/g, " ").trim()
  );
  var splitWords = (text) => toOneLine(text).split(" ").filter((word) => word !== "");
  function splitMessage(text) {
    const parts = [];
    let part = "";
    const push = () => {
      if (part.trim()) parts.push(part.trim());
      part = "";
    };
    for (const word of text.split(" ")) {
      if (byteLength(`${part} ${word}`) > LIMITS.messageBytes) push();
      if (byteLength(word) <= LIMITS.messageBytes) {
        part = part ? `${part} ${word}` : word;
        continue;
      }
      for (const character of word) {
        if (byteLength(part + character) > LIMITS.messageBytes) push();
        part += character;
      }
    }
    push();
    return parts;
  }
  function cutToBytes(text, maxBytes) {
    let bytes = 0;
    let end = 0;
    for (const character of text) {
      bytes += byteLength(character);
      if (bytes > maxBytes) break;
      end += character.length;
    }
    return text.slice(0, end).trimEnd();
  }
  var truncate = (text, maxLength) => text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
  function piecesOf(text, maxLength) {
    const pieces = [];
    let piece = "";
    for (const character of text) {
      if (piece.length + character.length > maxLength) {
        pieces.push(piece);
        piece = "";
      }
      piece += character;
    }
    return [...pieces, piece];
  }
  function listOnLines(lead, items, maxLength) {
    if (items.length === 0) return [lead];
    const room = maxLength - lead.length - 1;
    const lines = [];
    let line = "";
    for (const piece of items.flatMap((item) => piecesOf(item, room))) {
      const longer = line ? `${line}, ${piece}` : piece;
      if (longer.length > room) lines.push(line);
      line = longer.length > room ? piece : longer;
    }
    return [...lines, line].map((list) => `${lead} ${list}`);
  }
  var HIDDEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
  var showHidden = (text) => text.replace(HIDDEN, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
  });
  var NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
  var toNumber = (text) => NUMBER.test(text) ? Number(text) : null;
  function formatNumber(value) {
    if (!Number.isFinite(value)) return "0";
    const rounded = Math.round(value * 1e6) / 1e6;
    return Number.isInteger(rounded) ? BigInt(rounded).toString() : String(rounded);
  }
  var isReadable = (label) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(label.replace(HIDDEN, ""));
  function closingBracket(text, start) {
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")") {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
    return -1;
  }
  function splitOutsideBrackets(text, separator) {
    const pieces = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")") depth = Math.max(0, depth - 1);
      else if (depth === 0 && text.startsWith(separator, index)) {
        pieces.push(text.slice(start, index));
        start = index + separator.length;
        index = start - 1;
      }
    }
    pieces.push(text.slice(start));
    return pieces;
  }

  // plugins/mirc/src/roster.ts
  var MAX_NICKS = 2e4;
  var Roster = class {
    servers = /* @__PURE__ */ new Map();
    hostOf(serverId, nick) {
      return this.servers.get(serverId)?.get(fold(nick)) ?? null;
    }
    set(serverId, nick, host) {
      const hosts = this.servers.get(serverId) ?? /* @__PURE__ */ new Map();
      this.servers.set(serverId, hosts.set(fold(nick), host));
      const [oldest] = hosts.keys();
      if (hosts.size > MAX_NICKS && oldest !== void 0) hosts.delete(oldest);
    }
    rename(serverId, nick, newNick) {
      const host = this.hostOf(serverId, nick);
      this.delete(serverId, nick);
      this.delete(serverId, newNick);
      if (host) this.set(serverId, newNick, host);
    }
    delete(serverId, nick) {
      this.servers.get(serverId)?.delete(fold(nick));
    }
    clear(serverId) {
      this.servers.delete(serverId);
    }
  };

  // plugins/mirc/src/chat.ts
  var EMPTY_CHAT = {
    event: "",
    serverId: null,
    channel: null,
    current: null,
    nick: "",
    host: null,
    kickedNick: "",
    newNick: "",
    oppedNick: "",
    banMask: ""
  };
  var SERVERS_MS = 5e3;
  var MEMBERS_MS = 1e3;
  var SUPPORT_MS = 5e3;
  var ShortCache = class {
    constructor(lifetimeMs) {
      this.lifetimeMs = lifetimeMs;
    }
    lifetimeMs;
    entries = /* @__PURE__ */ new Map();
    get(key, load) {
      const known = this.entries.get(key);
      if (known && known.expiresAt > performance.now()) return known.value;
      const value = load();
      this.entries.set(key, {
        value,
        expiresAt: performance.now() + this.lifetimeMs
      });
      return value;
    }
    clear() {
      this.entries.clear();
    }
  };
  var DEFAULT_CHANNEL_TYPES = "#&";
  var ChatDirectory = class {
    constructor(irc) {
      this.irc = irc;
    }
    irc;
    roster = new Roster();
    servers = new ShortCache(SERVERS_MS);
    channels = new ShortCache(MEMBERS_MS);
    members = new ShortCache(MEMBERS_MS);
    support = new ShortCache(SUPPORT_MS);
    forgetServers() {
      this.servers.clear();
      this.support.clear();
      this.channels.clear();
      this.members.clear();
    }
    forgetMembers() {
      this.members.clear();
    }
    async onlyServerId() {
      const servers = await this.listServers();
      return servers.length === 1 ? servers[0]?.id ?? null : null;
    }
    async server(chat) {
      if (chat.serverId === null) return null;
      const servers = await this.listServers();
      return servers.find(({ id }) => id === chat.serverId) ?? null;
    }
    async ownNick(chat) {
      return (await this.server(chat))?.nick ?? "";
    }
    async network(chat) {
      if (chat.serverId === null) return "";
      return await this.isupport(chat.serverId, "NETWORK") ?? (await this.server(chat))?.name ?? "";
    }
    async isChannel(serverId, name) {
      const types = await this.isupport(serverId, "CHANTYPES") ?? DEFAULT_CHANNEL_TYPES;
      return name !== "" && types.includes(name.charAt(0));
    }
    async modes(serverId) {
      const [prefix, modes] = await Promise.all([
        this.isupport(serverId, "PREFIX"),
        this.isupport(serverId, "CHANMODES")
      ]);
      return toChannelModes(prefix, modes);
    }
    async member(chat, nick, channel = chat.channel) {
      const { serverId } = chat;
      if (serverId === null || !channel) return null;
      const joined = await this.channels.get(
        serverId,
        () => this.irc.channels(serverId)
      );
      if (!joined.some((name) => isSameText(name, channel))) return null;
      const members = await this.members.get(
        `${serverId} ${fold(channel)}`,
        () => this.loadMembers(serverId, channel)
      );
      return members.find((member) => isSameText(member.nick, nick)) ?? null;
    }
    async isOp(chat, nick, channel) {
      const member = await this.member(chat, nick, channel);
      if (!member || chat.serverId === null) return false;
      const ranks = ranksDownTo(await this.modes(chat.serverId), "@");
      return [...ranks.values()].some((symbol) => member.prefix.includes(symbol));
    }
    async hostOf(chat, nick) {
      if (chat.serverId === null) return null;
      if (chat.host && isSameText(nick, chat.nick)) return chat.host;
      return (await this.member(chat, nick))?.host || this.roster.hostOf(chat.serverId, nick);
    }
    async loadMembers(serverId, channel) {
      const members = await this.irc.members(serverId, channel);
      for (const { nick, host } of members)
        if (host) this.roster.set(serverId, nick, host);
      return members;
    }
    listServers() {
      return this.servers.get("", () => this.irc.servers());
    }
    isupport(serverId, key) {
      return this.support.get(
        `${serverId} ${key}`,
        () => this.irc.isupport(serverId, key)
      );
    }
  };

  // plugins/mirc/src/keys.ts
  var isKeyOf = (table, name) => Object.hasOwn(table, name);

  // plugins/mirc/src/errors.ts
  var CommandError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "CommandError";
    }
  };
  var LimitError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "LimitError";
    }
  };
  var HaltSignal = class extends Error {
    constructor() {
      super("Halted");
      this.name = "HaltSignal";
    }
  };
  var messageOf = (error) => error instanceof Error ? error.message : String(error);

  // plugins/mirc/src/limits.ts
  var SCRIPT_LIMITS = {
    scripts: 10,
    scriptBytes: 4e4,
    scriptNameLength: 40,
    nesting: 25,
    stepsPerRun: 1e4,
    actionsPerRun: 20,
    aliasDepth: 25,
    textLength: 4e3,
    nameLength: 100,
    variables: 200,
    variableBytes: 4e4,
    timers: 20,
    repeatingTimerMs: 1e3,
    singleTimerMs: 100,
    timerMs: 24 * 60 * 60 * 1e3,
    banDays: 30,
    queuedRuns: 50
  };
  function checkLength(length) {
    if (length > SCRIPT_LIMITS.textLength)
      throw new LimitError(
        `Stopped: a text grew over ${SCRIPT_LIMITS.textLength} characters`
      );
  }
  function limitText(text) {
    checkLength(text.length);
    return text;
  }
  var COMPARISONS_PER_STEP = 2e3;
  var Budget = class {
    steps = 0;
    actions = 0;
    spend(steps = 1) {
      this.steps += steps;
      if (this.steps > SCRIPT_LIMITS.stepsPerRun)
        throw new LimitError(
          `Stopped after ${SCRIPT_LIMITS.stepsPerRun} steps. Check the while loops`
        );
    }
    spendSearch(wanted, length) {
      this.spend(
        Math.min(
          SCRIPT_LIMITS.stepsPerRun,
          Math.ceil(wanted * length / COMPARISONS_PER_STEP)
        )
      );
    }
    spendAction() {
      this.actions += 1;
      if (this.actions > SCRIPT_LIMITS.actionsPerRun)
        throw new LimitError(
          `Stopped after ${SCRIPT_LIMITS.actionsPerRun} messages or other actions in one run`
        );
    }
  };

  // plugins/mirc/src/report.ts
  var SyntaxProblem = class extends Error {
    constructor(message) {
      super(message);
      this.name = "SyntaxProblem";
    }
  };
  var Report = class {
    errors = [];
    warnings = [];
    error(line, message) {
      this.errors.push({ line, message });
    }
    warn(line, message) {
      const isKnown = this.warnings.some(
        (known) => known.line === line && known.message === message
      );
      if (!isKnown) this.warnings.push({ line, message });
    }
    attempt(line, work) {
      try {
        return work();
      } catch (error) {
        if (!(error instanceof SyntaxProblem)) throw error;
        this.error(line, error.message);
        return null;
      }
    }
  };

  // plugins/mirc/src/pattern.ts
  function compileWildcard(source) {
    const tokens = [];
    const folded = fold(source);
    for (let index = 0; index < folded.length; index += 1) {
      const character = folded[index] ?? "";
      const isAlone = (folded[index - 1] ?? " ") === " " && (folded[index + 1] ?? " ") === " ";
      if (character === "*") {
        if (tokens.at(-1)?.kind !== "many") tokens.push({ kind: "many" });
      } else if (character === "?") tokens.push({ kind: "one" });
      else if (character === "&" && isAlone) tokens.push({ kind: "word" });
      else tokens.push({ kind: "text", character });
    }
    return { source, tokens, isCaseSensitive: false };
  }
  var REGEX = /^\s*m?\/(\^?)(.*?)(\$?)\/([a-z]*)\s*$/i;
  var REFUSED_REGEX = "Obby runs only simple patterns such as /^!slap .*/i here. Use a wildcard such as *word*";
  function compileSimpleRegex(source) {
    const [, start, body = "", end, flags = ""] = REGEX.exec(source) ?? [];
    if (!body || /[^i]/i.test(flags)) throw new SyntaxProblem(REFUSED_REGEX);
    const isCaseSensitive = flags === "";
    const tokens = start ? [] : [{ kind: "many" }];
    const text = isCaseSensitive ? body : fold(body);
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index] ?? "";
      const next = text[index + 1] ?? "";
      if (character === "\\" && /[^a-z0-9\s]/i.test(next)) {
        tokens.push({ kind: "text", character: next });
        index += 1;
      } else if (character === ".") {
        if (next === "*") tokens.push({ kind: "many" });
        else if (next === "+") tokens.push({ kind: "one" }, { kind: "many" });
        else tokens.push({ kind: "one" });
        if (next === "*" || next === "+") index += 1;
      } else if ("\\^$|?*+()[]{}".includes(character)) {
        throw new SyntaxProblem(REFUSED_REGEX);
      } else tokens.push({ kind: "text", character });
    }
    if (!end) tokens.push({ kind: "many" });
    return { source, tokens, isCaseSensitive };
  }
  function step(token, text, index) {
    switch (token.kind) {
      case "text":
        return text[index] === token.character ? index + 1 : -1;
      case "one":
        return index < text.length ? index + 1 : -1;
      case "word": {
        const space = text.indexOf(" ", index);
        const end = space === -1 ? text.length : space;
        return end > index ? end : -1;
      }
      case "many":
        return index;
    }
  }
  function isMatch(pattern, rawText) {
    const text = pattern.isCaseSensitive ? rawText : fold(rawText);
    const { tokens } = pattern;
    let token = 0;
    let index = 0;
    let retry = null;
    while (index < text.length || token < tokens.length) {
      const current = tokens[token];
      if (current?.kind === "many") {
        retry = { token: token + 1, index };
        token += 1;
        continue;
      }
      const next = current ? step(current, text, index) : -1;
      if (next !== -1) {
        token += 1;
        index = next;
        continue;
      }
      if (!retry || retry.index >= text.length) return false;
      retry = { token: retry.token, index: retry.index + 1 };
      token = retry.token;
      index = retry.index;
    }
    return true;
  }

  // plugins/mirc/src/events.ts
  var EVENTS = {
    text: {
      format: "text",
      describe: (who) => `when ${who} says`
    },
    action: {
      format: "text",
      describe: (who) => `when ${who} sends the action`
    },
    notice: {
      format: "text",
      describe: (who) => `when ${who} sends the notice`
    },
    join: {
      format: "channel",
      describe: (who) => `when ${who} joins`
    },
    part: {
      format: "channel",
      describe: (who) => `when ${who} leaves`
    },
    kick: {
      format: "channel",
      describe: (who) => `when ${who} kicks a member from`
    },
    mode: {
      format: "channel",
      describe: (who) => `when ${who} changes the modes of`
    },
    ban: {
      format: "channel",
      describe: (who) => `when ${who} sets a ban in`
    },
    op: {
      format: "channel",
      describe: (who) => `when ${who} gives op to a member in`
    },
    quit: {
      format: "none",
      describe: (who) => `when ${who} disconnects`
    },
    nick: {
      format: "none",
      describe: (who) => `when ${who} changes nick`
    },
    connect: {
      format: "none",
      describe: () => "when you connect to a network"
    },
    load: {
      format: "none",
      describe: () => "once when you add the script"
    },
    start: {
      format: "none",
      describe: () => "each time Obby starts the script"
    }
  };
  var isEventName = (name) => isKeyOf(EVENTS, name);
  var eventRule = (name) => EVENTS[name];
  function isInPlace({ channels, isPrivate }, channel) {
    if (channel === null) return isPrivate;
    return channels === "any" || channels.some((name) => isSameText(name, channel));
  }
  function isTriggeredBy(handler, { event, chat, isOwn, text }) {
    if (handler.event !== event) return false;
    if (handler.trigger !== "anyone" && isOwn !== (handler.trigger === "me"))
      return false;
    const { format } = eventRule(event);
    if (format === "none") return true;
    if (!isInPlace(handler.place, chat.channel)) return false;
    return handler.match === null || isMatch(handler.match, text);
  }
  function joinModes(changes) {
    let sign = "";
    let modes = "";
    for (const change of changes) {
      if (change.sign !== sign) modes += change.sign;
      sign = change.sign;
      modes += change.letter;
    }
    return [modes, ...changes.flatMap(({ value }) => value ?? [])].join(" ");
  }
  function listenToEvents(obby, directory, isWanted, emit) {
    const { roster } = directory;
    let last = Promise.resolve();
    const inOrder = (events, work) => {
      if (events.some(isWanted)) last = last.then(work, work);
      return last;
    };
    const report = async (event, details, rawText = "", isOwn) => {
      const chat = {
        ...EMPTY_CHAT,
        current: details.channel ?? null,
        ...details,
        event
      };
      const ownNick = isOwn === void 0 ? await directory.ownNick(chat) : "";
      const isMine = isOwn ?? (ownNick !== "" && [chat.nick, chat.newNick].some((nick) => isSameText(nick, ownNick)));
      const text = toOneLine(rawText).slice(0, SCRIPT_LIMITS.textLength);
      await emit({ event, chat, isOwn: isMine, text });
    };
    const personOf = (serverId, nick) => ({
      serverId,
      nick,
      host: roster.hostOf(serverId, nick)
    });
    const reportText = (event, { serverId, channel, nick, text, isOwn }) => {
      if (isOwn) return;
      const person = personOf(serverId, nick);
      const place = { channel: channel ?? null, current: channel ?? nick };
      return inOrder(
        [event],
        () => report(event, { ...person, ...place }, text, false)
      );
    };
    obby.on(
      "message",
      (event) => reportText(event.isAction ? "action" : "text", event)
    );
    obby.on("notice", (event) => reportText("notice", event));
    obby.on("join", ({ serverId, channel, nick, host }) => {
      if (host) roster.set(serverId, nick, host);
      const person = personOf(serverId, nick);
      return inOrder(["join"], () => report("join", { ...person, channel }));
    });
    obby.on("part", ({ serverId, channel, nick, reason }) => {
      const person = personOf(serverId, nick);
      return inOrder(
        ["part"],
        () => report("part", { ...person, channel }, reason)
      );
    });
    obby.on("kick", ({ serverId, channel, nick, target, reason }) => {
      const person = personOf(serverId, nick);
      return inOrder(
        ["kick"],
        () => report("kick", { ...person, channel, kickedNick: target }, reason)
      );
    });
    obby.on("quit", ({ serverId, nick, reason }) => {
      const person = personOf(serverId, nick);
      roster.delete(serverId, nick);
      return inOrder(["quit"], () => report("quit", person, reason));
    });
    obby.on("nick", ({ serverId, nick, newNick }) => {
      const person = personOf(serverId, nick);
      roster.rename(serverId, nick, newNick);
      directory.forgetServers();
      return inOrder(["nick"], () => report("nick", { ...person, newNick }));
    });
    obby.on("connect", ({ serverId }) => {
      roster.clear(serverId);
      directory.forgetServers();
      return inOrder(
        ["connect"],
        async () => report(
          "connect",
          {
            serverId,
            nick: await directory.ownNick({ ...EMPTY_CHAT, serverId })
          },
          "",
          true
        )
      );
    });
    obby.on("mode", ({ serverId, channel, nick, modes, args }) => {
      const place = { ...personOf(serverId, nick), channel };
      directory.forgetMembers();
      return inOrder(["mode", "op", "ban"], async () => {
        const channelModes = await directory.modes(serverId);
        const changes = splitModes(modes, args, channelModes);
        const isMemberMode = ({ letter }) => letter === "b" || channelModes.ranks.has(letter);
        for (const { sign, letter, value } of changes) {
          if (sign === "-" || value === null) continue;
          if (letter === "o") await report("op", { ...place, oppedNick: value });
          if (letter === "b") await report("ban", { ...place, banMask: value });
        }
        const others = changes.filter((change) => !isMemberMode(change));
        if (others.length > 0) await report("mode", place, joinModes(others));
      });
    });
  }

  // plugins/mirc/src/masks.ts
  var IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
  function widenHost(host) {
    if (IPV4.test(host)) return `${host.slice(0, host.lastIndexOf("."))}.*`;
    if (host.includes(":")) return `${host.slice(0, host.lastIndexOf(":"))}:*`;
    const labels = host.split(".");
    return labels.length > 2 ? `*.${labels.slice(1).join(".")}` : host;
  }
  function toAddress(nick, rawHost) {
    const at = rawHost.lastIndexOf("@");
    return at === -1 ? { nick, user: "*", host: rawHost } : { nick, user: rawHost.slice(0, at), host: rawHost.slice(at + 1) };
  }
  function parseAddress(text) {
    const bang = text.indexOf("!");
    const at = text.lastIndexOf("@");
    return bang > 0 && at > bang ? toAddress(text.slice(0, bang), text.slice(bang + 1)) : null;
  }
  function maskOf({ nick, user, host }, type) {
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
      `${nick}!*@${wideHost}`
    ];
    return masks[type] ?? null;
  }

  // plugins/mirc/src/actions.ts
  var BASE = {
    minWords: 1,
    switches: "",
    needsModeration: false,
    acceptsList: false
  };
  var sendText = (method) => async (target, words, { serverId, perform }) => {
    const parts = splitMessage(joinWords(words));
    if (parts.length === 0) throw new CommandError("Write the text to send");
    for (const part of parts)
      await perform("sends", ({ irc }) => irc[method](serverId, target, part));
  };
  var reasonOf = (words) => cutToBytes(words.join(" "), LIMITS.messageBytes) || void 0;
  var argumentsOf = (words) => words[0]?.trim() ? splitWords(words.join(" ")) : [];
  var joinWords = (words) => splitWords(words.join(" ")).join(" ");
  var forEachChannel = (method) => async (target, _words, { serverId, perform }) => {
    for (const channel of target.split(",").filter(Boolean))
      await perform("sends", ({ irc }) => irc[method](serverId, channel));
  };
  async function banMaskOf(who, type, channel, { chat, directory }) {
    if (/[!@]/.test(who)) {
      const full = who.includes("!") ? who : `*!${who}`;
      const address = /[*?]/.test(who) ? null : parseAddress(full);
      return address && type !== null && maskOf(address, type) || full;
    }
    const host = await directory.hostOf({ ...chat, channel }, who);
    if (!host && type !== null)
      throw new CommandError(
        `Ban ${who} without a ban type, Obby has not seen the host of that nick`
      );
    if (!host) return `${who}!*@*`;
    const mask = maskOf(toAddress(who, host), type ?? 6);
    if (!mask) throw new CommandError("Use a ban type from 0 to 9");
    return mask;
  }
  var ban = async (channel, words, context) => {
    const { serverId, switches, perform, timedBans } = context;
    const [who, ...rest] = argumentsOf(words);
    const type = toNumber(rest[0] ?? "");
    const seconds = switches.get("u");
    if (!who)
      throw new CommandError(
        "Write the nick or mask to ban, as in /ban #channel nick"
      );
    if (await context.directory.isChannel(serverId, who))
      throw new CommandError("Write the channel of /ban as #name, # or $chan");
    const mask = await banMaskOf(who, type, channel, context);
    if (switches.has("r"))
      return perform("sends", ({ irc }) => irc.unban(serverId, channel, mask));
    await perform(
      "sends",
      () => timedBans.place(
        { serverId, channel, mask },
        seconds ? seconds * 1e3 : null
      )
    );
    if (switches.has("k"))
      await perform(
        "sends",
        ({ irc }) => irc.kick(
          serverId,
          channel,
          who,
          reasonOf(rest.slice(type === null ? 0 : 1))
        )
      );
  };
  var ACTIONS = {
    msg: {
      ...BASE,
      usage: "/msg <nick or #channel> <text>",
      target: "first",
      describe: () => "Sends messages as you to",
      run: sendText("say")
    },
    say: {
      ...BASE,
      usage: "/say <text>",
      target: "current",
      describe: () => "Sends messages as you to",
      run: sendText("say")
    },
    me: {
      ...BASE,
      usage: "/me <text>",
      target: "current",
      describe: () => "Sends actions as you to",
      run: sendText("action")
    },
    describe: {
      ...BASE,
      usage: "/describe <nick or #channel> <text>",
      target: "first",
      describe: () => "Sends actions as you to",
      run: sendText("action")
    },
    notice: {
      ...BASE,
      usage: "/notice <nick or #channel> <text>",
      target: "first",
      describe: () => "Sends notices as you to",
      run: sendText("notice")
    },
    join: {
      ...BASE,
      usage: "/join <#channel>",
      target: "first",
      minWords: 0,
      ignoredWords: "Obby joins without the channel key",
      acceptsList: true,
      describe: () => "Joins",
      run: forEachChannel("join")
    },
    part: {
      ...BASE,
      usage: "/part [#channel]",
      target: "first-or-current",
      minWords: 0,
      ignoredWords: "Obby leaves without the message",
      acceptsList: true,
      describe: () => "Leaves",
      run: forEachChannel("part")
    },
    kick: {
      ...BASE,
      usage: "/kick <#channel> <nick> [reason]",
      target: "first",
      needsModeration: true,
      describe: () => "Kicks people from",
      run: async (channel, words, { serverId, perform }) => {
        const [nick, ...reason] = argumentsOf(words);
        if (!nick)
          throw new CommandError(
            "Write the nick to kick, as in /kick #channel nick"
          );
        await perform(
          "sends",
          ({ irc }) => irc.kick(serverId, channel, nick, reasonOf(reason))
        );
      }
    },
    ban: {
      ...BASE,
      usage: "/ban [-kruN] [#channel] <nick or mask> [type] [reason]",
      target: "channel-or-current",
      switches: "kru",
      needsModeration: true,
      describe: (switches) => {
        if (switches.has("r")) return "Unbans people in";
        const verb = switches.has("k") ? "Bans and kicks" : "Bans";
        return switches.has("u") ? `${verb} people for some time, then unbans them in` : `${verb} people from`;
      },
      run: ban
    },
    mode: {
      ...BASE,
      usage: "/mode <#channel> <modes> [values]",
      target: "first",
      needsModeration: true,
      describe: () => "Changes modes in",
      run: async (channel, words, { serverId, directory, perform }) => {
        const [modes, ...values] = argumentsOf(words);
        if (!await directory.isChannel(serverId, channel))
          throw new CommandError("Write a #channel after /mode");
        if (!modes)
          throw new CommandError(
            "Write the modes to set, as in /mode #channel +v nick"
          );
        await perform(
          "sends",
          ({ irc }) => irc.mode(serverId, channel, modes, ...values)
        );
      }
    },
    echo: {
      ...BASE,
      usage: "/echo [color] [-a] [#channel] <text>",
      target: "channel-or-current",
      switches: "abcdefghilmnqrst",
      describe: () => "Shows lines only you can see in",
      run: async (target, words, { serverId, perform }) => {
        for (const part of splitMessage(joinWords(words)))
          await perform(
            "lines",
            ({ lines }) => lines.show(serverId, target, part)
          );
      }
    }
  };
  var isActionName = (name) => isKeyOf(ACTIONS, name);
  var actionRule = (name) => ACTIONS[name];
  var REFUSALS = new Map(
    Object.entries({
      "Scripts cannot touch files or programs": "run exit dll write writeini remini remove rename copy load unload reload save saveini fopen fwrite fclose mkdir rmdir com comopen dde play splay url filter loadbuf savebuf",
      "Scripts cannot open network connections": "sockopen socklisten sockwrite sockread sockudp sockclose sockaccept dcc server connect disconnect",
      "Scripts cannot send raw IRC lines. Use /msg, /mode, /kick and the other commands": "raw quote",
      "A script runs only on the network that started it": "scid scon amsg ame",
      "Obby has no script windows or dialogs": "dialog did window",
      "Obby always shows the original line. Remove this command": "haltdef",
      "Use while instead": "goto"
    }).flatMap(
      ([reason, names]) => names.split(" ").map((name) => [name, reason])
    )
  );
  var refusedCommand = (name) => REFUSALS.get(name);

  // plugins/mirc/src/arithmetic.ts
  var OPERATORS = {
    "+": { precedence: 1, apply: (a, b) => a + b },
    "-": { precedence: 1, apply: (a, b) => a - b },
    "*": { precedence: 2, apply: (a, b) => a * b },
    "/": { precedence: 2, apply: (a, b) => a / b },
    "%": { precedence: 2, apply: (a, b) => a % b },
    "^": { precedence: 3, apply: (a, b) => a ** b }
  };
  var isArithmeticOperator = (text) => isKeyOf(OPERATORS, text);
  var applyArithmetic = (operator, left, right) => OPERATORS[operator].apply(left, right);
  var TOKEN = /\d+(?:\.\d*)?|\.\d+|[-+*/%^()]|[^\s\d.+*/%^()-]+|\./g;
  function calculate(formula) {
    const tokens = formula.match(TOKEN) ?? [];
    let position = 0;
    let depth = 0;
    const readValue = () => {
      const token = tokens[position];
      position += 1;
      if (token === "-") return -readOperation(3);
      if (token === "+") return readOperation(3);
      if (token !== "(") return toNumber(token ?? "") ?? 0;
      const value = readOperation(1);
      if (tokens[position] === ")") position += 1;
      return value;
    };
    const readOperation = (lowest) => {
      depth += 1;
      if (depth > SCRIPT_LIMITS.nesting)
        throw new CommandError("Use fewer brackets or signs in $calc");
      let value = readValue();
      for (; ; ) {
        const token = tokens[position] ?? "";
        if (!isArithmeticOperator(token)) break;
        const { precedence, apply } = OPERATORS[token];
        if (precedence < lowest) break;
        position += 1;
        value = apply(value, readOperation(precedence + 1));
      }
      depth -= 1;
      return value;
    };
    const result = readOperation(1);
    return Number.isFinite(result) ? result : 0;
  }

  // plugins/mirc/src/tokens.ts
  var splitTokens = (text, separator) => separator === "" ? [text] : text.split(separator).filter((token) => token !== "");
  function readRange(text, count2) {
    const [, start, dash, end] = /^(-?\d+)(-?)(\d*)$/.exec(text.trim()) ?? [];
    if (start === void 0) return null;
    const asked = Number(start);
    const first = asked < 0 ? count2 + asked + 1 : asked;
    const last = end ? Number(end) : dash ? count2 : first;
    return first >= 1 && first <= count2 && last >= first ? { first, last: Math.min(last, count2) } : null;
  }
  function getTokens(text, range, separator) {
    const tokens = splitTokens(text, separator);
    const found = readRange(range, tokens.length);
    return found ? tokens.slice(found.first - 1, found.last).join(separator) : "";
  }
  function deleteTokens(text, range, separator) {
    const tokens = splitTokens(text, separator);
    const found = readRange(range, tokens.length);
    if (found) tokens.splice(found.first - 1, found.last - found.first + 1);
    return tokens.join(separator);
  }
  var hasToken = (text, token, separator) => splitTokens(text, separator).some((known) => isSameText(known, token));
  function addToken(text, token, separator) {
    const tokens = splitTokens(text, separator);
    return (hasToken(text, token, separator) ? tokens : [...tokens, token]).join(
      separator
    );
  }
  function findToken(text, token, wanted, separator) {
    const folded = fold(token);
    const places = splitTokens(text, separator).flatMap(
      (candidate, index) => fold(candidate) === folded ? [index + 1] : []
    );
    return wanted === 0 ? String(places.length) : String(places[wanted - 1] ?? "");
  }

  // plugins/mirc/src/identifiers.ts
  var constant = (read) => ({
    minArgs: 0,
    maxArgs: 0,
    read
  });
  var withArgs = (count2, read) => {
    const [minArgs, maxArgs] = typeof count2 === "number" ? [count2, count2] : count2;
    return { minArgs, maxArgs, read };
  };
  var twoDigits = (value) => String(value).padStart(2, "0");
  var truth = (value) => value ? "$true" : "$false";
  function wholeNumber(text, name) {
    const value = toNumber(text);
    if (value === null)
      throw new CommandError(`Give ${name} a number, it got "${text}"`);
    return Math.trunc(value);
  }
  function characterOf(code, name) {
    const value = wholeNumber(code, name);
    const isCharacter = value > 0 && value <= 1114111 && !(value >= 55296 && value <= 57343);
    return isCharacter ? String.fromCodePoint(value) : "";
  }
  function replaceAll(text, search, replacement, { budget }) {
    if (!search) return text;
    budget.spendSearch(search.length, text.length);
    const folded = fold(text);
    const wanted = fold(search);
    let result = "";
    let from = 0;
    for (; ; ) {
      const found = folded.indexOf(wanted, from);
      if (found === -1) return result + text.slice(from);
      result += text.slice(from, found) + replacement;
      checkLength(result.length);
      from = found + wanted.length;
    }
  }
  function replacePairs([text = "", ...pairs], context) {
    if (pairs.length % 2 !== 0)
      throw new CommandError("Give $replace a new text for every old text");
    let result = text;
    for (let index = 0; index < pairs.length; index += 2)
      result = replaceAll(
        result,
        pairs[index] ?? "",
        pairs[index + 1] ?? "",
        context
      );
    return result;
  }
  function random(low, high) {
    const first = toNumber(low);
    const last = toNumber(high);
    if (first !== null && last !== null) {
      const start2 = Math.trunc(Math.min(first, last));
      const end = Math.trunc(Math.max(first, last));
      return formatNumber(start2 + Math.floor(Math.random() * (end - start2 + 1)));
    }
    if (!/^[a-z]$/i.test(low) || !/^[a-z]$/i.test(high)) return "";
    const codes = [low.charCodeAt(0), high.charCodeAt(0)];
    const start = Math.min(...codes);
    const size = Math.max(...codes) - start + 1;
    return String.fromCharCode(start + Math.floor(Math.random() * size));
  }
  function middle(text, start, length) {
    const from = start < 0 ? Math.max(0, text.length + start) : start - 1;
    if (from < 0) return "";
    if (!length) return text.slice(from);
    return length < 0 ? text.slice(from, Math.max(from, text.length + length)) : text.slice(from, from + length);
  }
  var CONTROL_CODES = (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the IRC formatting codes
    /\x03(?:\d{1,2}(?:,\d{1,2})?)?|\x04(?:[0-9a-f]{6}(?:,[0-9a-f]{6})?)?|[\x02\x0f\x11\x16\x1d\x1e\x1f]/gi
  );
  async function addressOf({ chat, directory }, nick, type) {
    const host = await directory.hostOf(chat, nick);
    if (!host) return "";
    const address = toAddress(nick, host);
    return type === null ? `${address.user}@${address.host}` : maskOf(address, type) ?? "";
  }
  var IDENTIFIERS = {
    nick: constant((_args, { chat }) => chat.nick),
    chan: constant((_args, { chat }) => chat.channel ?? ""),
    me: constant((_args, { chat, directory }) => directory.ownNick(chat)),
    target: constant(
      (_args, { chat, directory }) => chat.channel ?? (chat.event ? directory.ownNick(chat) : chat.current ?? "")
    ),
    knick: constant((_args, { chat }) => chat.kickedNick),
    newnick: constant((_args, { chat }) => chat.newNick),
    opnick: constant((_args, { chat }) => chat.oppedNick),
    banmask: constant((_args, { chat }) => chat.banMask),
    event: constant((_args, { chat }) => chat.event),
    network: constant((_args, { chat, directory }) => directory.network(chat)),
    server: constant(
      async (_args, { chat, directory }) => (await directory.server(chat))?.name ?? ""
    ),
    isid: constant(
      (_args, { isCalledAsIdentifier }) => truth(isCalledAsIdentifier)
    ),
    null: constant(() => ""),
    true: constant(() => "$true"),
    false: constant(() => "$false"),
    time: constant(() => {
      const now = /* @__PURE__ */ new Date();
      return [now.getHours(), now.getMinutes(), now.getSeconds()].map(twoDigits).join(":");
    }),
    date: constant(() => {
      const now = /* @__PURE__ */ new Date();
      return [
        twoDigits(now.getDate()),
        twoDigits(now.getMonth() + 1),
        now.getFullYear()
      ].join("/");
    }),
    ctime: constant(() => String(Math.floor(Date.now() / 1e3))),
    address: withArgs(
      [0, 2],
      ([nick, type], context) => nick === void 0 ? addressOf(context, context.chat.nick, null) : addressOf(
        context,
        nick,
        type === void 0 ? null : wholeNumber(type, "$address")
      )
    ),
    mask: withArgs(2, ([text = "", type = ""]) => {
      const address = parseAddress(text);
      return address ? maskOf(address, wholeNumber(type, "$mask")) ?? "" : "";
    }),
    rand: withArgs(2, ([low = "", high = ""]) => random(low, high)),
    len: withArgs(1, ([text = ""]) => String(text.length)),
    left: withArgs(
      2,
      ([text = "", length = ""]) => text.slice(0, wholeNumber(length, "$left"))
    ),
    right: withArgs(2, ([text = "", length = ""]) => {
      const count2 = wholeNumber(length, "$right");
      if (count2 === 0) return "";
      return count2 < 0 ? text.slice(-count2) : text.slice(Math.max(0, text.length - count2));
    }),
    mid: withArgs(
      [2, 3],
      ([text = "", start = "", length]) => middle(
        text,
        wholeNumber(start, "$mid"),
        length === void 0 ? null : wholeNumber(length, "$mid")
      )
    ),
    upper: withArgs(1, ([text = ""]) => text.toUpperCase()),
    lower: withArgs(1, ([text = ""]) => text.toLowerCase()),
    replace: withArgs([3, Number.POSITIVE_INFINITY], replacePairs),
    remove: withArgs(
      [2, Number.POSITIVE_INFINITY],
      ([text = "", ...removed], context) => removed.reduce(
        (rest, search) => replaceAll(rest, search, "", context),
        text
      )
    ),
    strip: withArgs(1, ([text = ""]) => text.replace(CONTROL_CODES, "")),
    gettok: withArgs(
      3,
      ([text = "", range = "", code = ""]) => getTokens(text, range, characterOf(code, "$gettok"))
    ),
    numtok: withArgs(
      2,
      ([text = "", code = ""]) => String(splitTokens(text, characterOf(code, "$numtok")).length)
    ),
    addtok: withArgs(
      3,
      ([text = "", token = "", code = ""]) => addToken(text, token, characterOf(code, "$addtok"))
    ),
    deltok: withArgs(
      3,
      ([text = "", range = "", code = ""]) => deleteTokens(text, range, characterOf(code, "$deltok"))
    ),
    istok: withArgs(
      3,
      ([text = "", token = "", code = ""]) => truth(hasToken(text, token, characterOf(code, "$istok")))
    ),
    findtok: withArgs(
      4,
      ([text = "", token = "", wanted = "", code = ""]) => findToken(
        text,
        token,
        wholeNumber(wanted, "$findtok"),
        characterOf(code, "$findtok")
      )
    ),
    calc: withArgs(1, ([formula = ""]) => formatNumber(calculate(formula))),
    chr: withArgs(1, ([code = ""]) => characterOf(code, "$chr")),
    asc: withArgs(1, ([text = ""]) => String(text.codePointAt(0) ?? "")),
    "+": withArgs([1, Number.POSITIVE_INFINITY], (args) => args.join(""))
  };
  var isIdentifierName = (name) => isKeyOf(IDENTIFIERS, name);
  var identifierRule = (name) => IDENTIFIERS[name];
  var REFUSED = new Map(
    Object.entries({
      "Scripts cannot read files or run programs": "read readini readn findfile finddir dll dllcall com comcall dde file fread exists isfile",
      "Obby never runs text as script, so evaluation identifiers are refused": "eval evalnext submenu",
      "Obby has no script windows or dialogs": "dialog did window line input"
    }).flatMap(
      ([reason, names]) => names.split(" ").map((name) => [name, reason])
    )
  );
  var refusedIdentifier = (name) => name.startsWith("sock") ? "Scripts cannot open network connections" : REFUSED.get(name);

  // plugins/mirc/src/lexer.ts
  function readLines(source, report) {
    const lines = [];
    let commentStart = 0;
    let unfinished = null;
    for (const [index, raw] of source.split(/\r\n|\r|\n/).entries()) {
      const number = index + 1;
      let text = raw.replace(/\s+/g, " ").trim();
      if (commentStart || !unfinished && text.startsWith("/*")) {
        commentStart ||= number;
        const end = text.indexOf("*/", commentStart === number ? 2 : 0);
        if (end === -1) continue;
        commentStart = 0;
        text = text.slice(end + 2).trim();
      }
      if (unfinished) {
        unfinished.text += ` ${text}`;
        text = unfinished.text;
      } else if (text.startsWith(";")) continue;
      const line = unfinished ?? { number, text };
      const isContinued = text === "$&" || text.endsWith(" $&");
      line.text = isContinued ? text.slice(0, -2).trim() : text;
      unfinished = isContinued ? line : null;
      if (!isContinued && line.text) lines.push(line);
    }
    if (commentStart) report.error(commentStart, "Close this comment with */");
    if (unfinished?.text) lines.push(unfinished);
    return lines;
  }
  function tokenize({ number: line, text }) {
    const tokens = [];
    let words = [];
    const finishText = () => {
      if (words.length > 0)
        tokens.push({ kind: "text", line, text: words.join(" ") });
      words = [];
    };
    for (const word of text.split(" ")) {
      if (words.length === 0 && word.startsWith(";")) break;
      if (word === "{" || word === "}" || word === "|") {
        finishText();
        tokens.push({
          kind: word === "{" ? "open" : word === "}" ? "close" : "separator",
          line
        });
      } else if (word) words.push(word);
    }
    finishText();
    tokens.push({ kind: "separator", line });
    return tokens;
  }

  // plugins/mirc/src/operators.ts
  function compare(left, right) {
    const leftNumber = toNumber(left);
    const rightNumber = toNumber(right);
    if (leftNumber !== null && rightNumber !== null)
      return leftNumber - rightNumber;
    const [foldedLeft, foldedRight] = [fold(left), fold(right)];
    if (foldedLeft === foldedRight) return 0;
    return foldedLeft < foldedRight ? -1 : 1;
  }
  var comparison = (accepts) => ({
    needsRight: true,
    test: (left, right) => accepts(compare(left, right))
  });
  function isNumberIn(text, range) {
    const value = toNumber(text);
    if (value === null) return false;
    if (!range) return true;
    const [, low, dash, high] = /^(-?[\d.]+)(-?)(-?[\d.]*)$/.exec(range.trim()) ?? [];
    if (low === void 0) return false;
    const first = Number(low);
    const last = high ? Number(high) : dash ? Number.POSITIVE_INFINITY : first;
    return value >= first && value <= last;
  }
  var OPERATORS2 = {
    "==": comparison((order) => order === 0),
    "!=": comparison((order) => order !== 0),
    "<": comparison((order) => order < 0),
    ">": comparison((order) => order > 0),
    "<=": comparison((order) => order <= 0),
    ">=": comparison((order) => order >= 0),
    isin: {
      needsRight: true,
      test: (left, right, { budget }) => {
        budget.spendSearch(left.length, right.length);
        return left !== "" && fold(right).includes(fold(left));
      }
    },
    iswm: {
      needsRight: true,
      test: (left, right, { budget }) => {
        budget.spendSearch(left.length, right.length);
        return isMatch(compileWildcard(left), right);
      }
    },
    isnum: { needsRight: false, test: isNumberIn },
    ison: {
      needsRight: true,
      test: async (nick, channel, { chat, directory }) => await directory.member(chat, nick, channel) !== null
    },
    isop: {
      needsRight: true,
      test: (nick, channel, { chat, directory }) => directory.isOp(chat, nick, channel)
    },
    isvoice: {
      needsRight: true,
      test: async (nick, channel, { chat, directory }) => (await directory.member(chat, nick, channel))?.prefix.includes("+") ?? false
    }
  };
  var isOperatorName = (name) => isKeyOf(OPERATORS2, name);
  var operatorRule = (name) => OPERATORS2[name];
  var isTruthy = (value) => !["", "0", "$false"].includes(fold(value));

  // plugins/mirc/src/expressions.ts
  function nested(scope, work) {
    if (scope.depth >= SCRIPT_LIMITS.nesting)
      throw new SyntaxProblem(
        `Nest at most ${SCRIPT_LIMITS.nesting} brackets or blocks`
      );
    return work({ ...scope, depth: scope.depth + 1 });
  }
  var PARAMETER = /(\d+)(?:(-)(\d*))?/y;
  var NAME = /[a-z][a-z0-9_]*/iy;
  var PROPERTY = /\.[a-z]+/iy;
  var VARIABLE = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/uy;
  var MID_WORD = /\$(?:\d|[a-z]+)|%[\p{L}_]+/iu;
  function matchAt(pattern, text, index) {
    pattern.lastIndex = index;
    return pattern.exec(text);
  }
  var REFUSED_FORMS = {
    "(": "Obby never runs text as script, so $( ) is refused",
    "?": "Scripts cannot ask for text with $?. Use $1 in a slash command",
    "!": "Obby fills in the values when the timer is set. Remove the ! after $",
    "&": "Put $& at the end of the line"
  };
  function readParameter(text, index) {
    const found = matchAt(PARAMETER, text, index);
    if (!found) return null;
    const [all, first = "", dash, last] = found;
    const end = index + all.length;
    if (first === "0") return { part: { kind: "parameter-count" }, end };
    return {
      part: {
        kind: "parameter",
        first: Number(first),
        last: last ? Number(last) : dash ? "end" : Number(first)
      },
      end
    };
  }
  function choice(args, scope) {
    const [condition = "", yes = "", no = "", ...rest] = args;
    if (args.length < 2 || rest.length > 0)
      throw new SyntaxProblem("Write $iif as $iif(test, yes, no)");
    return {
      kind: "choice",
      condition: parseCondition(condition, scope),
      yes: parsePhrase(yes, scope),
      no: parsePhrase(no, scope)
    };
  }
  function builtIn(name, written, scope) {
    const { minArgs, maxArgs } = identifierRule(name);
    const args = written.length === 0 && minArgs === 1 ? [""] : written;
    if (args.length < minArgs || args.length > maxArgs) {
      const wanted = maxArgs === minArgs ? String(minArgs) : Number.isFinite(maxArgs) ? `${minArgs} to ${maxArgs}` : `at least ${minArgs}`;
      throw new SyntaxProblem(
        maxArgs === 0 ? `Obby reads $${name} without brackets only` : `Give $${name} ${wanted} values, it has ${args.length}`
      );
    }
    return {
      kind: "identifier",
      name,
      args: args.map((arg) => parsePhrase(arg, scope))
    };
  }
  function readIdentifier(text, index, scope) {
    const isConcatenation = text.startsWith("+(", index);
    const found = isConcatenation ? ["+"] : matchAt(NAME, text, index);
    if (!found) return null;
    const [written = ""] = found;
    const name = fold(written);
    const refusal = refusedIdentifier(name);
    if (refusal) throw new SyntaxProblem(`$${name} is refused. ${refusal}`);
    let end = index + written.length;
    let args = [];
    if (text[end] === "(") {
      const close = closingBracket(text, end);
      if (close === -1)
        throw new SyntaxProblem(`Close the bracket after $${name}(`);
      const inner = text.slice(end + 1, close);
      args = inner.trim() ? splitOutsideBrackets(inner, ",") : [];
      end = close + 1;
      const property = matchAt(PROPERTY, text, end);
      if (property) {
        scope.report.warn(
          scope.line,
          `Obby does not know $${name}()${property[0]}, so it stays empty`
        );
        return {
          part: { kind: "text", value: "" },
          end: end + property[0].length
        };
      }
    }
    const part = nested(scope, (inner) => {
      if (name === "iif") return choice(args, inner);
      if (isIdentifierName(name)) return builtIn(name, args, inner);
      if (scope.aliases.has(name))
        return {
          kind: "alias",
          name,
          args: args.map((arg) => parsePhrase(arg, inner))
        };
      scope.report.warn(
        scope.line,
        `Obby does not know $${name}, so it stays empty`
      );
      return { kind: "text", value: "" };
    });
    return { part, end };
  }
  function readDollar(text, start, scope) {
    const isRequired = text[start + 1] === "$";
    const index = start + (isRequired ? 2 : 1);
    const refusal = REFUSED_FORMS[text[index] ?? ""];
    if (refusal) throw new SyntaxProblem(refusal);
    const reading = readParameter(text, index) ?? readIdentifier(text, index, scope);
    return reading && isRequired ? { ...reading, part: { kind: "required", part: reading.part } } : reading;
  }
  function readVariable(text, start) {
    const found = matchAt(VARIABLE, text, start + 1);
    if (found && found[0].length > SCRIPT_LIMITS.nameLength)
      throw new SyntaxProblem("Use a shorter variable name");
    return found ? {
      part: { kind: "variable", name: fold(found[0]) },
      end: start + 1 + found[0].length
    } : null;
  }
  var isJoinAt = (text, index) => text.startsWith("$+", index) && text[index + 2] !== "(";
  function readWord(text, start, scope) {
    const word = [];
    let index = start;
    while (index < text.length && text[index] !== " ") {
      if (isJoinAt(text, index)) {
        index += 2;
        continue;
      }
      const character = text[index];
      if (character === "#" && index === start) {
        index += 1;
        const isAlone = index === text.length || text[index] === " ";
        word.push(
          isAlone ? { kind: "identifier", name: "chan", args: [] } : { kind: "text", value: "#" }
        );
        continue;
      }
      const reading = character === "$" ? readDollar(text, index, scope) : character === "%" ? readVariable(text, index) : null;
      if (reading) {
        word.push(reading.part);
        index = reading.end;
        continue;
      }
      const space = text.indexOf(" ", index);
      const end = space === -1 ? text.length : space;
      const value = text.slice(index, end);
      const unread = MID_WORD.exec(value)?.[0];
      if (unread)
        scope.report.warn(
          scope.line,
          `${unread} stays plain text here. Write $+ with spaces before it to fill it in`
        );
      word.push({ kind: "text", value });
      index = end;
    }
    return { word, end: index };
  }
  function parsePhrase(text, scope) {
    const words = [];
    let index = 0;
    let isJoined = false;
    while (index < text.length) {
      if (text[index] === " ") {
        index += 1;
        continue;
      }
      isJoined ||= isJoinAt(text, index);
      const { word, end } = readWord(text, index, scope);
      index = end;
      if (word.length === 0) continue;
      const literal = literalOf(word);
      if (literal === "[" || literal === "]")
        throw new SyntaxProblem(
          "Obby never runs text as script, so [ ] evaluation brackets are refused"
        );
      const previous = words.at(-1);
      if (isJoined && previous) previous.push(...word);
      else words.push(word);
      isJoined = false;
    }
    return words;
  }
  function literalOf(word) {
    if (!word) return null;
    let literal = "";
    for (const part of word) {
      if (part.kind !== "text") return null;
      literal += part.value;
    }
    return literal;
  }
  var UNSPACED_OPERATOR = /[^\s(][=!<>]=|==[^\s]/;
  function parseComparison(text, scope) {
    const words = splitOutsideBrackets(text, " ").filter(Boolean);
    const at = words.findIndex((word, index) => {
      const name = fold(word);
      return index > 0 && isOperatorName(name.replace(/^!(?=[a-z])/, ""));
    });
    if (at === -1) return parseTruth(text, words, scope);
    const written = fold(words[at] ?? "");
    const isNegated = /^![a-z]/.test(written);
    const operator = isNegated ? written.slice(1) : written;
    if (!isOperatorName(operator))
      throw new SyntaxProblem(`Obby does not know the test ${written}`);
    const right = words.slice(at + 1).join(" ");
    if (!right && operatorRule(operator).needsRight)
      throw new SyntaxProblem(`Write a value after ${written}`);
    const comparison2 = {
      kind: "compare",
      operator,
      left: parsePhrase(words.slice(0, at).join(" "), scope),
      right: right ? parsePhrase(right, scope) : null
    };
    return isNegated ? { kind: "not", item: comparison2 } : comparison2;
  }
  function parseTruth(text, words, scope) {
    const isNegated = /^![$%]/.test(text);
    const value = parsePhrase(isNegated ? text.slice(1) : text, scope);
    if (value.length !== 1 || isOperatorName(fold(words[0] ?? "")))
      throw new SyntaxProblem(
        `Write a test such as ($1 == hello). Obby knows ${Object.keys(OPERATORS2).join(" ")}`
      );
    if (UNSPACED_OPERATOR.test(text))
      scope.report.warn(
        scope.line,
        "Put spaces around the comparison, or it counts as one text"
      );
    const truth2 = { kind: "truthy", value };
    return isNegated ? { kind: "not", item: truth2 } : truth2;
  }
  function parseTerm(rawText, scope) {
    const text = rawText.trim();
    if (!text) throw new SyntaxProblem("Write a test between the brackets");
    const open = text.startsWith("(") ? 0 : text.startsWith("!(") ? 1 : -1;
    if (open === -1) return parseComparison(text, scope);
    if (closingBracket(text, open) !== text.length - 1)
      throw new SyntaxProblem("Check the brackets of this test");
    const item = parseCondition(text.slice(open + 1, -1), scope);
    return open === 1 ? { kind: "not", item } : item;
  }
  function parseCondition(text, scope) {
    return nested(scope, (inner) => {
      const either = splitOutsideBrackets(text, "||");
      const both = splitOutsideBrackets(text, "&&");
      if (either.length > 1 && both.length > 1)
        throw new SyntaxProblem(
          "Put brackets around the && part or the || part, so the order is clear"
        );
      const isEither = either.length > 1;
      const items = (isEither ? either : both).map(
        (term) => parseTerm(term, inner)
      );
      const [only] = items;
      return items.length === 1 && only ? only : { kind: isEither ? "any" : "all", items };
    });
  }
  var CONNECTOR = /^\s*(?:&&|\|\|)\s*(?=!?\()/;
  function splitCondition(text, isBlockNext) {
    let end = 0;
    for (; ; ) {
      const open = text.startsWith("!", end) ? end + 1 : end;
      if (text[open] !== "(") break;
      const close = closingBracket(text, open);
      if (close === -1) throw new SyntaxProblem("Close the bracket of this test");
      end = close + 1;
      const connector = CONNECTOR.exec(text.slice(end));
      if (!connector) break;
      end += connector[0].length;
    }
    if (end === 0 && !isBlockNext)
      throw new SyntaxProblem("Put the test in brackets, as in if ($1 == hello)");
    const rest = text.slice(end).trim();
    if (/^(?:&&|\|\|)/.test(rest))
      throw new SyntaxProblem("Put every test in brackets, as in (%a) && (%b)");
    return end === 0 ? { condition: text, rest: "" } : { condition: text.slice(0, end), rest };
  }

  // plugins/mirc/src/commands.ts
  function takeWord(text) {
    const words = splitOutsideBrackets(text, " ").filter(Boolean);
    let count2 = Math.min(1, words.length);
    while (words[count2] === "$+" && count2 + 1 < words.length) count2 += 2;
    return [words.slice(0, count2).join(" "), words.slice(count2).join(" ")];
  }
  var SWITCHES = /^-((?:[a-z]\d*)+)$/i;
  function takeSwitches(text, allowed, command) {
    const switches = /* @__PURE__ */ new Map();
    const [word, rest] = takeWord(text);
    const letters = SWITCHES.exec(word)?.[1];
    if (!allowed || !letters) return [switches, text];
    for (const [, letter = "", number] of letters.matchAll(/([a-z])(\d*)/gi)) {
      if (!allowed.includes(letter))
        throw new SyntaxProblem(`Remove -${letter} from /${command}`);
      switches.set(letter, number ? Number(number) : null);
    }
    return [switches, rest];
  }
  var wordOf = (text, scope) => parsePhrase(text, scope).flat();
  function takeVariable(text, scope) {
    const [word, rest] = takeWord(text);
    const [part, ...others] = wordOf(word, scope);
    if (part?.kind !== "variable" || others.length > 0)
      throw new SyntaxProblem(
        word.startsWith("%") ? `Write the whole variable name out, ${word} is put together from parts` : "Write a variable such as %count here"
      );
    return [part.name, rest];
  }
  function parseValue(text, isPlain, scope) {
    const phrase = parsePhrase(text, scope);
    const [left, middle2, right, ...rest] = phrase;
    const operator = literalOf(middle2) ?? "";
    return !isPlain && left && right && rest.length === 0 && isArithmeticOperator(operator) ? { kind: "arithmetic", operator, left, right } : { kind: "phrase", phrase };
  }
  function secondsOf(switches, command) {
    const seconds = switches.get("u");
    if (seconds === null || seconds === 0)
      throw new SyntaxProblem(
        `Add the seconds to /${command} -u, as in /${command} -u60`
      );
    return seconds ?? null;
  }
  var MAX_BAN_SECONDS = SCRIPT_LIMITS.banDays * 24 * 60 * 60;
  function checkBanTime(switches) {
    if ((secondsOf(switches, "ban") ?? 0) > MAX_BAN_SECONDS)
      throw new SyntaxProblem(
        `Set /ban -u to ${SCRIPT_LIMITS.banDays} days or less, which is -u${MAX_BAN_SECONDS}`
      );
  }
  function assignment(text, switches, command, scope) {
    const [variable, rest] = takeVariable(text, scope);
    const variableScope = switches.has("g") ? "global" : command === "var" || switches.has("l") ? "local" : "nearest";
    return {
      kind: "assign",
      line: scope.line,
      scope: variableScope,
      variable,
      value: parseValue(rest.replace(/^= ?/, ""), switches.has("n"), scope),
      seconds: secondsOf(switches, command)
    };
  }
  function parseVar(text, scope) {
    const [switches, rest] = takeSwitches(text, "gnsu", "var");
    const definitions = [];
    for (const piece of splitOutsideBrackets(rest, ",")) {
      if (definitions.length === 0 || piece.trim().startsWith("%"))
        definitions.push(piece.trim());
      else definitions.push(`${definitions.pop()},${piece}`);
    }
    return definitions.map(
      (definition) => assignment(definition, switches, "var", scope)
    );
  }
  function parseSet(text, scope) {
    const [switches, rest] = takeSwitches(text, "glnsu", "set");
    return assignment(rest, switches, "set", scope);
  }
  var parseAdjust = (command) => (text, scope) => {
    const [switches, afterSwitches] = takeSwitches(text, "su", command);
    const [variable, amount] = takeVariable(afterSwitches, scope);
    return {
      kind: "adjust",
      line: scope.line,
      variable,
      direction: command === "inc" ? 1 : -1,
      amount: parsePhrase(amount || "1", scope),
      seconds: secondsOf(switches, command)
    };
  };
  function parseUnset(text, scope) {
    const [, rest] = takeSwitches(text, "s", "unset");
    const words = rest.split(" ").filter(Boolean);
    if (words.length === 0 || words.some(
      (word) => !/^%[\p{L}\p{N}_.*?-]+$/u.test(word) || word.length > SCRIPT_LIMITS.nameLength + 1
    ))
      throw new SyntaxProblem(
        "Write the variables to unset, as in /unset %count"
      );
    return {
      kind: "unset",
      line: scope.line,
      variables: words.map((word) => compileWildcard(word.slice(1)))
    };
  }
  var VARIABLE_COMMANDS = {
    set: parseSet,
    inc: parseAdjust("inc"),
    dec: parseAdjust("dec"),
    unset: parseUnset
  };
  var isChannelWord = ([first]) => first?.kind === "text" ? /^[#&]/.test(first.value) : first?.kind === "identifier" && first.name === "chan";
  function skipColor(text, switches) {
    const [word, rest] = takeWord(text);
    const isColor = switches.has("c") || /^\d{1,2}$/.test(word);
    return isColor && rest ? rest : text;
  }
  function parseAction(name, text, scope) {
    const rule = actionRule(name);
    const isEcho = name === "echo";
    const [switches, afterSwitches] = takeSwitches(
      isEcho ? skipColor(text, /* @__PURE__ */ new Map()) : text,
      rule.switches,
      name
    );
    if (name === "ban") checkBanTime(switches);
    const words = parsePhrase(
      isEcho && switches.has("c") ? skipColor(afterSwitches, switches) : afterSwitches,
      scope
    );
    const [first, ...others] = words;
    const hasTarget = first !== void 0 && (rule.target === "first" || rule.target === "first-or-current" || rule.target === "channel-or-current" && isChannelWord(first));
    const rest = hasTarget ? others : words;
    if (rule.target === "first" && !hasTarget || rest.length < rule.minWords)
      throw new SyntaxProblem(`Write ${rule.usage}`);
    if (rule.ignoredWords && rest.length > 0)
      scope.report.warn(scope.line, rule.ignoredWords);
    return {
      kind: "action",
      line: scope.line,
      name,
      switches,
      target: hasTarget ? first : "current",
      words: rest
    };
  }
  function parseTimer(text, scope) {
    const { line } = scope;
    const [written, afterName] = takeWord(text);
    const isAll = /^timers$/i.test(written);
    const name = wordOf(written.slice("timer".length), scope);
    if (/^off$/i.test(afterName)) {
      if (name.length === 0)
        throw new SyntaxProblem("Name the timer to stop, or write /timers off");
      return { kind: "stop-timer", line, name: isAll ? "all" : name };
    }
    const [switches, afterSwitches] = takeSwitches(afterName, "dhimo", "timer");
    const [repetitions, afterRepetitions] = takeWord(afterSwitches);
    const [interval, command] = takeWord(afterRepetitions);
    if (isAll || !command || /^\d+:\d+$/.test(repetitions))
      throw new SyntaxProblem(
        "Write /timer[name] <repetitions> <seconds> <command>"
      );
    const [later, ...others] = parseCommand(command, scope);
    if (!later || others.length > 0 || !isSimple(later))
      throw new SyntaxProblem(
        "A timer runs one command. Put the rest in an alias and run that"
      );
    return {
      kind: "timer",
      line,
      name,
      isMilliseconds: switches.has("m") || switches.has("h"),
      repetitions: wordOf(repetitions, scope),
      interval: wordOf(interval, scope),
      command: later
    };
  }
  function isSimple(statement) {
    switch (statement.kind) {
      case "action":
      case "call":
      case "assign":
      case "adjust":
      case "unset":
        return true;
      case "if":
      case "while":
      case "return":
      case "halt":
      case "timer":
      case "stop-timer":
        return false;
    }
  }
  function parseCommand(text, scope) {
    const { line } = scope;
    if (text.startsWith("%")) return [assignmentLine(text, scope)];
    const [, written = "", rest = ""] = /^[/.!]*(\S*) ?(.*)$/.exec(text) ?? [];
    if (/[$%]/.test(written))
      throw new SyntaxProblem(
        "Write the command name out. Obby never takes one from a value"
      );
    const name = fold(written);
    const refusal = refusedCommand(name);
    if (refusal) throw new SyntaxProblem(`/${name} is refused. ${refusal}`);
    if (name === "var") return parseVar(rest, scope);
    if (name === "halt") return [{ kind: "halt", line }];
    if (name === "return")
      return [{ kind: "return", line, value: parsePhrase(rest, scope) }];
    if (isKeyOf(VARIABLE_COMMANDS, name))
      return [VARIABLE_COMMANDS[name](rest, scope)];
    if (isActionName(name)) return [parseAction(name, rest, scope)];
    if (scope.aliases.has(name))
      return [{ kind: "call", line, name, words: parsePhrase(rest, scope) }];
    if (name.startsWith("timer"))
      return [parseTimer(`${written} ${rest}`.trim(), scope)];
    throw new SyntaxProblem(
      name ? `Obby does not know /${name}, and this script has no alias with that name` : "Write a command here"
    );
  }
  function assignmentLine(text, scope) {
    const [, rest] = takeWord(text);
    if (rest !== "=" && !rest.startsWith("= "))
      throw new SyntaxProblem(
        "Start with a command, or set the variable as in %count = 1"
      );
    return assignment(text, /* @__PURE__ */ new Map(), "set", scope);
  }

  // plugins/mirc/src/statements.ts
  var StatementParser = class {
    constructor(tokens, scope) {
      this.tokens = tokens;
      this.scope = scope;
    }
    tokens;
    scope;
    position = 0;
    parseBody() {
      const statements = this.parseUntilClose(this.scope);
      const extra = this.tokens[this.position];
      if (extra) this.scope.report.error(extra.line, "Remove this extra }");
      return statements;
    }
    parseUntilClose(scope) {
      const statements = [];
      for (; ; ) {
        const token = this.tokens[this.position];
        if (!token || token.kind === "close") return statements;
        if (token.kind === "separator") {
          this.position += 1;
          continue;
        }
        const parsed = scope.report.attempt(
          token.line,
          () => this.parseStatement({ ...scope, line: token.line })
        );
        if (parsed) {
          statements.push(...parsed);
          continue;
        }
        do
          this.skipStatement();
        while (this.takeElse());
      }
    }
    skipStatement() {
      let depth = 0;
      for (; ; ) {
        const token = this.tokens[this.position];
        if (!token) return;
        if (depth === 0 && (token.kind === "separator" || token.kind === "close"))
          return;
        if (token.kind === "open") depth += 1;
        if (token.kind === "close") depth -= 1;
        this.position += 1;
      }
    }
    parseStatement(scope) {
      const token = this.tokens[this.position];
      if (token?.kind === "open") return this.parseBlock(scope);
      if (token?.kind !== "text") return [];
      return this.parseText(token.text, scope);
    }
    parseText(text, scope) {
      const [, keyword = "", rest = ""] = /^\/*(\w*) ?(.*)$/.exec(text) ?? [];
      switch (fold(keyword)) {
        case "if":
          return [this.parseIf(rest, scope)];
        case "while": {
          const { condition, body } = this.parseBranch(rest, scope);
          return [{ kind: "while", line: scope.line, condition, body }];
        }
        case "else":
        case "elseif":
          throw new SyntaxProblem(`Write an if before this ${fold(keyword)}`);
        default:
          break;
      }
      const statements = parseCommand(text, scope);
      this.position += 1;
      if (this.tokens[this.position]?.kind === "open")
        throw new SyntaxProblem("Remove the { after this command");
      return statements;
    }
    parseBlock(scope) {
      this.position += 1;
      const statements = nested(scope, (inner) => this.parseUntilClose(inner));
      if (this.tokens[this.position]?.kind !== "close")
        throw new SyntaxProblem("Close this { with a }");
      this.position += 1;
      return statements;
    }
    parseBranch(text, scope) {
      const isBlockNext = this.tokens[this.position + 1]?.kind === "open";
      const { condition, rest } = splitCondition(text, isBlockNext);
      return {
        condition: parseCondition(condition, scope),
        body: this.parseBranchBody(rest, scope)
      };
    }
    parseBranchBody(text, scope) {
      if (text) return nested(scope, (inner) => this.parseText(text, inner));
      this.position += 1;
      this.skipSeparators();
      if (this.tokens[this.position]?.kind !== "open")
        throw new SyntaxProblem("Write a command or a { block } here");
      return this.parseBlock(scope);
    }
    parseIf(text, scope) {
      const branches = [this.parseBranch(text, scope)];
      for (; ; ) {
        const next = this.takeElse();
        if (!next)
          return { kind: "if", line: scope.line, branches, otherwise: [] };
        const inner = { ...scope, line: next.line };
        if (next.keyword === "else")
          return {
            kind: "if",
            line: scope.line,
            branches,
            otherwise: this.parseBranchBody(next.rest, inner)
          };
        branches.push(this.parseBranch(next.rest, inner));
      }
    }
    skipSeparators() {
      while (this.tokens[this.position]?.kind === "separator") this.position += 1;
    }
    takeElse() {
      const start = this.position;
      this.skipSeparators();
      const token = this.tokens[this.position];
      const found = token?.kind === "text" && /^(else|elseif)(?: (.*)|)$/i.exec(token.text);
      if (token && found) {
        const [, keyword = "", rest = ""] = found;
        return { keyword: fold(keyword), rest, line: token.line };
      }
      this.position = start;
      return null;
    }
  };

  // plugins/mirc/src/parser.ts
  var DEFINITION = /^(?:on|alias|menu) /i;
  var ALIAS = /^alias (-l )?\/?([^\s$%{}|:]+) ?(.*)$/i;
  var MAX_MATCH_LENGTH = 400;
  var MENU_PLACES = {
    nicklist: null,
    query: null,
    channel: "Obby has no plugin menu on a channel, so these items are left out"
  };
  function parseScript(source) {
    const report = new Report();
    if (byteLength(source) > SCRIPT_LIMITS.scriptBytes) {
      report.error(
        1,
        `Keep the script under ${SCRIPT_LIMITS.scriptBytes / 1e3} KB`
      );
      return {
        program: { handlers: [], aliases: /* @__PURE__ */ new Map(), menu: [] },
        errors: report.errors,
        warnings: []
      };
    }
    return new ScriptParser(readLines(source, report), report).parse();
  }
  var ScriptParser = class {
    constructor(lines, report) {
      this.lines = lines;
      this.report = report;
      this.aliasNames = new Set(
        lines.flatMap(({ text }) => {
          const name = ALIAS.exec(text)?.[2];
          return name ? [fold(name)] : [];
        })
      );
    }
    lines;
    report;
    position = 0;
    aliasNames;
    handlers = [];
    aliases = /* @__PURE__ */ new Map();
    menu = [];
    parse() {
      for (; ; ) {
        const line = this.lines[this.position];
        if (!line) break;
        this.position += 1;
        this.parseDefinition(line);
      }
      const { errors, warnings } = this.report;
      const isEmpty = this.handlers.length + this.aliases.size + this.menu.length === 0;
      if (isEmpty && errors.length === 0)
        this.report.error(
          1,
          "Write an on event, an alias or a menu that Obby can run"
        );
      return {
        program: {
          handlers: this.handlers,
          aliases: this.aliases,
          menu: this.menu
        },
        errors,
        warnings
      };
    }
    parseDefinition(line) {
      const keyword = fold(line.text.split(" ", 1)[0] ?? "");
      switch (keyword) {
        case "on":
          this.parseEvent(line);
          break;
        case "alias":
          this.parseAlias(line);
          break;
        case "menu":
          this.parseMenu(line);
          break;
        case "ctcp":
        case "raw":
          this.report.warn(
            line.number,
            `Obby has no ${keyword} events, so this part never runs`
          );
          this.readBody(line, line.text);
          break;
        case "dialog":
          this.report.error(line.number, "Obby has no script windows or dialogs");
          this.readBody(line, line.text);
          break;
        default:
          this.report.error(line.number, this.describeUnknown(line.text));
          this.readBody(line, line.text);
      }
    }
    describeUnknown(text) {
      if (/^(?:\[\w+\]$|n\d+=)/i.test(text))
        return "Paste the script as mIRC shows it, not the .ini file";
      if (/^#\S+ (?:on|off|end)$/i.test(text))
        return "Obby has no script groups. Remove the # lines";
      return "Start each part with on, alias or menu";
    }
    readBody(line, rawText) {
      const text = rawText.replace(/:\{$/, ": {");
      const tokens = tokenize({ number: line.number, text });
      const depthOf = (added) => added.reduce(
        (depth2, { kind }) => depth2 + (kind === "open" ? 1 : kind === "close" ? -1 : 0),
        0
      );
      let depth = depthOf(tokens);
      while (depth > 0) {
        const next = this.lines[this.position];
        if (!next || DEFINITION.test(next.text)) {
          this.report.error(line.number, "Close the { of this part with a }");
          break;
        }
        this.position += 1;
        const added = tokenize(next);
        tokens.push(...added);
        depth += depthOf(added);
      }
      return tokens;
    }
    parseBody(line, text) {
      const scope = {
        aliases: this.aliasNames,
        report: this.report,
        line: line.number,
        depth: 0
      };
      return new StatementParser(this.readBody(line, text), scope).parseBody();
    }
    parseAlias(line) {
      const [, local, written = "", text = ""] = ALIAS.exec(line.text) ?? [];
      const name = fold(written);
      if (!name) {
        this.report.error(line.number, "Name the alias, as in alias slap { }");
        this.readBody(line, line.text);
        return;
      }
      const body = this.parseBody(line, text);
      if (isActionName(name) || isIdentifierName(name))
        this.report.warn(
          line.number,
          `Rename this alias. In a script, ${name} runs the built-in one`
        );
      if (this.aliases.has(name)) {
        this.report.error(
          line.number,
          `Rename this alias, /${name} exists twice`
        );
        return;
      }
      this.aliases.set(name, {
        line: line.number,
        name,
        isLocal: local !== void 0,
        body
      });
    }
    parseEvent(line) {
      const header = this.report.attempt(
        line.number,
        () => parseEventHeader(line, this.report)
      );
      if (!header) {
        this.readBody(line, line.text);
        return;
      }
      const { handler, commands } = header;
      const body = this.parseBody(line, commands);
      this.handlers.push({ ...handler, body });
    }
    parseMenu(line) {
      const [, names = "", rest = ""] = /^menu ([^{]*?) ?\{ ?(.*)$/i.exec(line.text) ?? [];
      const places = names.split(",").map((name) => fold(name.trim()));
      if (!names || rest) {
        this.report.error(
          line.number,
          "Write menu nicklist { and put every item on its own line"
        );
        this.readBody(line, line.text);
        return;
      }
      let isShown = false;
      for (const place of places) {
        const problem = Object.hasOwn(MENU_PLACES, place) ? MENU_PLACES[place] : `Obby has no ${place} menu, so these items are left out`;
        if (problem) this.report.warn(line.number, problem);
        else isShown = true;
      }
      const entries = this.parseMenuItems(line);
      if (isShown) this.menu.push(...entries);
    }
    parseMenuItems(menu) {
      const entries = [];
      const titles = [];
      for (; ; ) {
        const line = this.lines[this.position];
        if (!line || DEFINITION.test(line.text)) {
          this.report.error(menu.number, "Close the { of this menu with a }");
          return entries;
        }
        this.position += 1;
        if (line.text === "}") return entries;
        const dots = /^\.*/.exec(line.text)?.[0].length ?? 0;
        const content = line.text.slice(dots);
        const end = content.search(/[:{]/);
        const label = (end === -1 ? content : content.slice(0, end)).trim();
        if (label === "-") continue;
        titles.length = Math.min(titles.length, dots);
        titles[dots] = label;
        if (end === -1) continue;
        const body = this.parseBody(
          line,
          content.slice(content[end] === ":" ? end + 1 : end)
        );
        if (!isReadable(label) || /[$%]/.test(label)) {
          this.report.error(
            line.number,
            "Write the menu label as plain text, without $ or %"
          );
          continue;
        }
        entries.push({
          line: line.number,
          label: titles.filter(Boolean).join(" > ").slice(0, LIMITS.label),
          body
        });
      }
    }
  };
  function takeField(text) {
    const colon = text.indexOf(":");
    if (colon === -1)
      throw new SyntaxProblem(
        "Write the event as on *:TEXT:hello*:#:commands, with a : after each part"
      );
    return [text.slice(0, colon).trim(), text.slice(colon + 1)];
  }
  var LEVEL = /^([!@^&+$]*)(.*)$/;
  function parseEventHeader({ number, text }, report) {
    let rest = text.slice("on ".length);
    const next = () => {
      const [field, after] = takeField(rest);
      rest = after;
      return field;
    };
    const first = next();
    const isOnlyMe = fold(first) === "me";
    const [, prefixes = "", level = ""] = LEVEL.exec(isOnlyMe ? next() : first) ?? [];
    const written = next();
    const event = fold(written);
    if (!isEventName(event)) {
      report.warn(
        number,
        `Obby has no on ${written} event, so this part never runs`
      );
      return null;
    }
    const { format } = eventRule(event);
    const match = format === "text" ? parseMatch(next(), prefixes.includes("$")) : null;
    const place = format === "none" ? NOWHERE : parsePlace(next(), format === "text");
    if (prefixes.includes("^"))
      report.warn(
        number,
        "Obby always shows the original line, so ^ does nothing"
      );
    if (prefixes.includes("@") && format === "none")
      throw new SyntaxProblem(`Remove the @, on ${written} has no channel`);
    if (!/^(?:\*|[01]|)$/.test(level)) {
      report.warn(
        number,
        `Obby has no user levels, so the event for level ${level} never runs. Use on *`
      );
      return null;
    }
    return {
      handler: {
        line: number,
        event,
        trigger: isOnlyMe ? "me" : prefixes.includes("!") ? "others" : "anyone",
        needsOp: prefixes.includes("@"),
        match,
        place
      },
      commands: rest
    };
  }
  var NOWHERE = { channels: [], isPrivate: false };
  function parseMatch(text, isRegex) {
    if (!text) throw new SyntaxProblem("Write the text to match, or * for any");
    if (text.length > MAX_MATCH_LENGTH)
      throw new SyntaxProblem(
        `Keep the match text under ${MAX_MATCH_LENGTH} characters`
      );
    if (isRegex) return compileSimpleRegex(text);
    if (/^%|\$\(/.test(text))
      throw new SyntaxProblem(
        "Write the match text out, so you can see what starts the script"
      );
    return compileWildcard(text);
  }
  function parsePlace(text, allowsPrivate) {
    const channels = [];
    let isAnyChannel = false;
    let isPrivate = false;
    for (const name of text.split(",").map((part) => part.trim())) {
      if (name === "*" || name === "#") isAnyChannel = true;
      if ((name === "*" || name === "?") && allowsPrivate) isPrivate = true;
      else if (/^[#&+!][^\s*?]+$/.test(name)) channels.push(name);
      else if (name !== "*" && name !== "#")
        throw new SyntaxProblem(
          allowsPrivate ? "Write the place as #, #channel, ? or *" : "Write the place as # or #channel"
        );
    }
    return { channels: isAnyChannel ? "any" : channels, isPrivate };
  }

  // plugins/mirc/src/values.ts
  var ValueReader = class {
    constructor(sources) {
      this.sources = sources;
    }
    sources;
    async readAssigned(value, frame) {
      if (value.kind === "phrase") return this.read(value.phrase, frame);
      const left = await this.readWord(value.left, frame);
      const right = await this.readWord(value.right, frame);
      const leftNumber = toNumber(left);
      const rightNumber = toNumber(right);
      return leftNumber === null || rightNumber === null ? limitText(
        [left, value.operator, right].filter((text) => text !== "").join(" ")
      ) : formatNumber(applyArithmetic(value.operator, leftNumber, rightNumber));
    }
    async test(condition, frame) {
      this.sources.budget.spend();
      switch (condition.kind) {
        case "all":
          for (const item of condition.items)
            if (!await this.test(item, frame)) return false;
          return true;
        case "any":
          for (const item of condition.items)
            if (await this.test(item, frame)) return true;
          return false;
        case "not":
          return !await this.test(condition.item, frame);
        case "truthy":
          return isTruthy(await this.read(condition.value, frame));
        case "compare":
          return operatorRule(condition.operator).test(
            await this.read(condition.left, frame),
            condition.right ? await this.read(condition.right, frame) : "",
            this.contextOf(frame)
          );
      }
    }
    contextOf({ isCalledAsIdentifier }) {
      return {
        chat: this.sources.chat,
        directory: this.sources.directory,
        isCalledAsIdentifier,
        budget: this.sources.budget
      };
    }
    async readWords(phrase, frame) {
      const words = [];
      let length = 0;
      for (const word of phrase) {
        const text = await this.readWord(word, frame);
        length += text.length + 1;
        checkLength(length - 1);
        words.push(text);
      }
      return words;
    }
    async read(phrase, frame) {
      return (await this.readWords(phrase, frame)).filter((word) => word !== "").join(" ");
    }
    async readWord(word, frame) {
      let text = "";
      for (const part of word)
        text = limitText(text + await this.readPart(part, frame));
      return text;
    }
    async readPart(part, frame) {
      this.sources.budget.spend();
      switch (part.kind) {
        case "text":
          return part.value;
        case "variable":
          return frame.locals.has(part.name) ? frame.locals.get(part.name) : this.sources.globals.get(part.name);
        case "parameter":
          return frame.params.slice(part.first - 1, part.last === "end" ? void 0 : part.last).join(" ");
        case "parameter-count":
          return String(frame.params.length);
        case "required": {
          const value = await this.readPart(part.part, frame);
          if (!value) throw new HaltSignal();
          return value;
        }
        case "choice":
          return this.read(
            await this.test(part.condition, frame) ? part.yes : part.no,
            frame
          );
        case "alias":
          return this.sources.callAlias(
            part.name,
            await this.readAll(part.args, frame),
            frame,
            true
          );
        case "identifier":
          return identifierRule(part.name).read(
            await this.readAll(part.args, frame),
            this.contextOf(frame)
          );
      }
    }
    async readAll(phrases, frame) {
      const values = [];
      let length = 0;
      for (const phrase of phrases) {
        const value = await this.read(phrase, frame);
        length += value.length;
        checkLength(length);
        values.push(value);
      }
      return values;
    }
  };

  // plugins/mirc/src/variables.ts
  var storedBytes = (name, value) => byteLength(JSON.stringify([name, value]));
  var Variables = class {
    constructor(onChange = () => {
    }) {
      this.onChange = onChange;
    }
    onChange;
    // We use a Map so a name such as %__proto__ stays an ordinary name.
    values = /* @__PURE__ */ new Map();
    bytes = 0;
    has(name) {
      return this.read(name) !== void 0;
    }
    get(name) {
      return this.read(name)?.value ?? "";
    }
    set(name, value, seconds = null) {
      limitText(value);
      const known = this.read(name);
      const bytes = this.bytes + storedBytes(name, value) - (known ? storedBytes(name, known.value) : 0);
      if (!known && this.values.size >= SCRIPT_LIMITS.variables)
        throw new LimitError(
          `Unset some variables. A script keeps ${SCRIPT_LIMITS.variables}`
        );
      if (bytes > SCRIPT_LIMITS.variableBytes)
        throw new LimitError(
          `Store less text. The variables of a script take ${SCRIPT_LIMITS.variableBytes / 1e3} KB`
        );
      this.bytes = bytes;
      this.values.set(name, {
        value,
        expiresAt: seconds === null ? null : Date.now() + seconds * 1e3
      });
      this.onChange();
    }
    delete(pattern, budget) {
      if (pattern.tokens.every(({ kind }) => kind === "text")) {
        this.remove(fold(pattern.source));
        return;
      }
      for (const name of [...this.values.keys()]) {
        budget.spendSearch(pattern.tokens.length, name.length);
        if (isMatch(pattern, name)) this.remove(name);
      }
    }
    toJson() {
      return [...this.values].map(([name, { value, expiresAt }]) => [
        name,
        value,
        expiresAt
      ]);
    }
    load(saved) {
      if (!Array.isArray(saved)) return;
      for (const entry of saved) {
        if (!Array.isArray(entry)) continue;
        const [name, value, expiresAt] = entry;
        if (typeof name !== "string" || typeof value !== "string") continue;
        this.values.set(name, {
          value,
          expiresAt: typeof expiresAt === "number" ? expiresAt : null
        });
        this.bytes += storedBytes(name, value);
      }
    }
    read(name) {
      const known = this.values.get(name);
      if (!known || known.expiresAt === null || known.expiresAt > Date.now())
        return known;
      this.remove(name);
      return void 0;
    }
    remove(name) {
      const known = this.values.get(name);
      if (!known) return;
      this.values.delete(name);
      this.bytes -= storedBytes(name, known.value);
      this.onChange();
    }
  };

  // plugins/mirc/src/interpreter.ts
  var plainWord = (value) => [{ kind: "text", value }];
  var Interpreter = class {
    constructor(script, chat) {
      this.script = script;
      this.chat = chat;
      this.values = new ValueReader({
        chat,
        directory: script.directory,
        globals: script.variables,
        budget: this.budget,
        callAlias: (...call) => this.callAlias(...call)
      });
    }
    script;
    chat;
    budget = new Budget();
    values;
    line = 0;
    async run(body, params) {
      await this.execute(body, this.openFrame(params));
    }
    openFrame(params, caller, isCalledAsIdentifier = false) {
      const depth = (caller?.depth ?? 0) + 1;
      if (depth > SCRIPT_LIMITS.aliasDepth)
        throw new LimitError(
          `Stopped: aliases called each other ${SCRIPT_LIMITS.aliasDepth} times deep`
        );
      return { params, locals: new Variables(), isCalledAsIdentifier, depth };
    }
    checkIsRunning = () => {
      if (this.script.isStopped()) throw new HaltSignal();
    };
    async execute(statements, frame) {
      for (const statement of statements) {
        this.checkIsRunning();
        this.budget.spend();
        this.line = statement.line;
        const outcome = await this.executeOne(statement, frame);
        if (outcome) return outcome;
      }
      return null;
    }
    async executeOne(statement, frame) {
      switch (statement.kind) {
        case "if": {
          for (const { condition, body } of statement.branches)
            if (await this.values.test(condition, frame))
              return this.execute(body, frame);
          return this.execute(statement.otherwise, frame);
        }
        case "while": {
          while (await this.values.test(statement.condition, frame)) {
            this.budget.spend();
            const outcome = await this.execute(statement.body, frame);
            if (outcome) return outcome;
          }
          return null;
        }
        case "return":
          return { returned: await this.values.read(statement.value, frame) };
        case "halt":
          throw new HaltSignal();
        case "timer":
          await this.tolerate(
            statement.line,
            () => this.startTimer(statement, frame)
          );
          return null;
        case "stop-timer":
          if (statement.name === "all") this.script.timers.stopAll();
          else
            this.script.timers.stopMatching(
              await this.timerName(statement.name, frame),
              this.budget
            );
          return null;
        case "action":
        case "call":
        case "assign":
        case "adjust":
        case "unset":
          await this.tolerate(
            statement.line,
            () => this.executeCommand(statement, frame)
          );
          return null;
      }
    }
    async tolerate(line, work) {
      try {
        await work();
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        this.script.reportProblem(line, error.message);
      }
    }
    async executeCommand(command, frame) {
      switch (command.kind) {
        case "action":
          return this.runAction(command, frame);
        case "call": {
          const text = await this.values.read(command.words, frame);
          await this.callAlias(command.name, splitWords(text), frame, false);
          return;
        }
        case "assign": {
          const value = await this.values.readAssigned(command.value, frame);
          this.scopeOf(command.scope, command.variable, frame).set(
            command.variable,
            value,
            command.seconds
          );
          return;
        }
        case "adjust": {
          const amount = toNumber(await this.values.read(command.amount, frame)) ?? 0;
          const variables = this.scopeOf("nearest", command.variable, frame);
          const known = toNumber(variables.get(command.variable)) ?? 0;
          variables.set(
            command.variable,
            formatNumber(known + command.direction * amount),
            command.seconds
          );
          return;
        }
        case "unset":
          for (const pattern of command.variables) {
            frame.locals.delete(pattern, this.budget);
            this.script.variables.delete(pattern, this.budget);
          }
          return;
      }
    }
    scopeOf(scope, name, { locals }) {
      const isLocal = scope === "local" || scope === "nearest" && locals.has(name);
      return isLocal ? locals : this.script.variables;
    }
    async runAction(command, frame) {
      const { name, switches } = command;
      const target = command.target === "current" ? this.chat.current ?? "" : await this.values.readWord(command.target, frame);
      const words = await this.values.readWords(command.words, frame);
      const { serverId } = this.chat;
      const rule = actionRule(name);
      if (serverId === null)
        throw new CommandError(
          `Run /${name} from a chat, or connect to one network only`
        );
      if (!target)
        throw new CommandError(
          rule.target === "current" ? `Use /msg with a nick or #channel, /${name} has no chat here` : `Give /${name} a nick or #channel, it got none`
        );
      if (rule.acceptsList ? /\s/.test(target) : /[\s,]/.test(target))
        throw new CommandError(
          `Give /${name} one nick or #channel, it got "${target}"`
        );
      await rule.run(target, words, {
        chat: this.chat,
        serverId,
        switches,
        directory: this.script.directory,
        timedBans: this.script.timedBans,
        perform: (kind, call) => {
          this.budget.spendAction();
          return this.script.outbox.perform(kind, this.checkIsRunning, call);
        }
      });
    }
    async callAlias(name, params, caller, isIdentifier) {
      const alias = this.script.program.aliases.get(name);
      if (!alias) throw new CommandError(`Add the alias ${name} to the script`);
      const callLine = this.line;
      const outcome = await this.execute(
        alias.body,
        this.openFrame(params, caller, isIdentifier)
      );
      this.line = callLine;
      return outcome?.returned ?? "";
    }
    async timerName(word, frame) {
      const name = await this.values.readWord(word, frame);
      if (name.length > SCRIPT_LIMITS.nameLength)
        throw new CommandError("Use a shorter timer name");
      return name;
    }
    async startTimer(timer, frame) {
      const amount = async (word) => {
        const text = await this.values.readWord(word, frame);
        const value = toNumber(text);
        if (value === null)
          throw new CommandError(`Give the timer a number, it got "${text}"`);
        return value;
      };
      const command = await this.freeze(timer.command, frame);
      this.script.timers.start({
        name: await this.timerName(timer.name, frame),
        repetitions: await amount(timer.repetitions),
        milliseconds: await amount(timer.interval) * (timer.isMilliseconds ? 1 : 1e3),
        run: () => this.script.runCommand(command, this.chat)
      });
    }
    // We fill in every value when the timer is set, so it later runs plain text.
    async freeze(command, frame) {
      const freezePhrase = async (phrase) => (await this.values.readWords(phrase, frame)).map(plainWord);
      switch (command.kind) {
        case "action":
          return {
            ...command,
            target: command.target === "current" ? "current" : plainWord(await this.values.readWord(command.target, frame)),
            words: await freezePhrase(command.words)
          };
        case "call":
          return { ...command, words: await freezePhrase(command.words) };
        case "assign": {
          const value = await this.values.readAssigned(command.value, frame);
          return {
            ...command,
            value: { kind: "phrase", phrase: [plainWord(value)] }
          };
        }
        case "adjust":
          return { ...command, amount: await freezePhrase(command.amount) };
        case "unset":
          return command;
      }
    }
  };

  // plugins/mirc/src/sleep.ts
  var sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

  // plugins/mirc/src/timers.ts
  var Timers = class {
    active = /* @__PURE__ */ new Map();
    start({ name, repetitions, milliseconds, run }) {
      if (!Number.isInteger(repetitions) || repetitions < 0 || milliseconds < 0)
        throw new CommandError(
          "Set the timer to a whole number of times and 0 seconds or more"
        );
      if (milliseconds > SCRIPT_LIMITS.timerMs)
        throw new CommandError("Set the timer to one day or less");
      const key = fold(name) || this.freeNumber();
      if (!this.active.has(key) && this.active.size >= SCRIPT_LIMITS.timers)
        throw new CommandError(
          `Stop a timer first. A script runs ${SCRIPT_LIMITS.timers}`
        );
      this.stop(key);
      let left = repetitions;
      const shortest = repetitions === 1 ? SCRIPT_LIMITS.singleTimerMs : SCRIPT_LIMITS.repeatingTimerMs;
      const timer = setInterval(
        () => {
          left -= 1;
          if (left === 0) this.stop(key);
          run();
        },
        Math.max(milliseconds, shortest)
      );
      this.active.set(key, timer);
    }
    stopMatching(name, budget) {
      const pattern = compileWildcard(name);
      for (const key of [...this.active.keys()]) {
        budget.spendSearch(name.length, key.length);
        if (isMatch(pattern, key)) this.stop(key);
      }
    }
    stopAll() {
      for (const key of [...this.active.keys()]) this.stop(key);
    }
    stop(key) {
      clearInterval(this.active.get(key));
      this.active.delete(key);
    }
    freeNumber() {
      let number = 1;
      while (this.active.has(String(number))) number += 1;
      return String(number);
    }
  };

  // plugins/mirc/src/script-runtime.ts
  var KEPT_PROBLEMS = 5;
  var ScriptRuntime = class {
    constructor(options) {
      this.options = options;
      this.variables = new Variables(options.onVariablesChange);
      this.variables.load(options.savedVariables);
    }
    options;
    problems = [];
    variables;
    timers = new Timers();
    lastRun = Promise.resolve();
    waiting = 0;
    isStopped = false;
    get program() {
      return this.options.script.program;
    }
    variablesToJson() {
      return this.variables.toJson();
    }
    stop() {
      this.isStopped = true;
      this.timers.stopAll();
    }
    listensTo(event) {
      return this.program.handlers.some((handler) => handler.event === event);
    }
    async handle(occurrence) {
      const { chat, text } = occurrence;
      for (const handler of this.program.handlers) {
        if (!isTriggeredBy(handler, occurrence)) continue;
        if (handler.needsOp && !await this.amOp(chat, handler.line)) continue;
        void this.start(handler.line, handler.body, splitWords(text), chat);
        return;
      }
    }
    async runEvent(event) {
      if (!this.listensTo(event)) return;
      const serverId = await this.options.directory.onlyServerId();
      const chat = { ...EMPTY_CHAT, event, serverId };
      await this.handle({ event, chat, isOwn: true, text: "" });
    }
    runAlias(name, text, chat) {
      const alias = this.program.aliases.get(name);
      return alias ? this.start(alias.line, alias.body, splitWords(text), chat) : Promise.resolve();
    }
    runMenuEntry(index, chat) {
      const entry = this.program.menu[index];
      return entry ? this.start(entry.line, entry.body, [chat.nick], chat) : Promise.resolve();
    }
    async amOp(chat, line) {
      const { directory } = this.options;
      try {
        return await directory.isOp(chat, await directory.ownNick(chat));
      } catch (error) {
        this.reportProblem(line, messageOf(error));
        return false;
      }
    }
    runCommand = (command, chat) => {
      void this.start(command.line, [command], [], chat);
    };
    start(line, body, params, chat) {
      if (this.waiting >= SCRIPT_LIMITS.queuedRuns) {
        this.reportProblem(
          line,
          "Make this run less often, too much happened at once"
        );
        return Promise.resolve();
      }
      this.waiting += 1;
      this.lastRun = this.lastRun.then(async () => {
        await this.run(body, params, chat);
        this.waiting -= 1;
        await sleep(0);
      });
      return this.lastRun;
    }
    async run(body, params, chat) {
      if (this.isStopped) return;
      const { directory, outbox, timedBans } = this.options;
      const interpreter = new Interpreter(
        {
          program: this.program,
          variables: this.variables,
          timers: this.timers,
          directory,
          outbox,
          timedBans,
          isStopped: () => this.isStopped,
          reportProblem: this.reportProblem,
          runCommand: this.runCommand
        },
        chat
      );
      try {
        await interpreter.run(body, params);
      } catch (error) {
        if (!(error instanceof HaltSignal))
          this.reportProblem(interpreter.line, messageOf(error));
      }
    }
    reportProblem = (line, message) => {
      const known = this.problems.find(
        (problem) => problem.line === line && problem.message === message
      );
      if (known) known.count += 1;
      else {
        this.problems.push({ line, message, count: 1 });
        if (this.problems.length > KEPT_PROBLEMS) this.problems.shift();
      }
      this.options.onProblem();
    };
  };

  // plugins/mirc/src/library.ts
  var SCRIPT_KEY = "script:";
  var VARIABLES_KEY = "variables:";
  var SAVE_DELAY_MS = 1e3;
  function readSaved(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    const { id, name, source, isOn } = value;
    return typeof id === "number" && typeof name === "string" && typeof source === "string" && typeof isOn === "boolean" ? { id, name, source, isOn } : null;
  }
  var ScriptLibrary = class {
    constructor(storage, services, onProblem) {
      this.storage = storage;
      this.services = services;
      this.onProblem = onProblem;
    }
    storage;
    services;
    onProblem;
    list = [];
    saveTimers = /* @__PURE__ */ new Map();
    get scripts() {
      return this.list;
    }
    get running() {
      return this.list.flatMap(
        (script) => script.runtime ? [{ script, runtime: script.runtime }] : []
      );
    }
    async load() {
      const keys = await this.storage.list(SCRIPT_KEY);
      const values = await Promise.all(
        keys.map((key) => this.storage.get(key))
      );
      const saved = values.flatMap((value) => readSaved(value) ?? []);
      saved.sort((a, b) => a.id - b.id);
      for (const script of saved)
        this.list.push(await this.prepare(script, parseScript(script.source)));
    }
    findDraftProblem({ id, name, source }) {
      if (!isReadable(name)) return "Write a name for the script";
      if (name.length > SCRIPT_LIMITS.scriptNameLength)
        return `Keep the name under ${SCRIPT_LIMITS.scriptNameLength} characters`;
      if (!source.trim()) return "Paste the script text";
      if (this.list.some(
        (script) => script.id !== id && isSameText(script.name, name)
      ))
        return "Pick another name, a script already has this one";
      if (id === null && this.list.length >= SCRIPT_LIMITS.scripts)
        return `Remove a script first. ${SCRIPT_LIMITS.scripts} scripts fit`;
      return null;
    }
    async save({ id, name, source }, parsed) {
      const known = this.list.find((script2) => script2.id === id);
      const nextId = Math.max(0, ...this.list.map((script2) => script2.id)) + 1;
      const saved = {
        id: known?.id ?? nextId,
        name,
        source,
        isOn: true
      };
      await this.store(saved);
      if (known) await this.stop(known);
      const script = await this.prepare(saved, parsed);
      this.list = known ? this.list.map((other) => other === known ? script : other) : [...this.list, script];
      if (!known) await script.runtime?.runEvent("load");
      await script.runtime?.runEvent("start");
    }
    async setOn(id, isOn) {
      const script = this.list.find((candidate) => candidate.id === id);
      if (!script || script.isOn === isOn) return;
      await this.store({ ...script, isOn });
      if (script.runtime) await this.stop(script);
      const next = await this.prepare({ ...script, isOn }, script.parsed);
      this.list = this.list.map((other) => other === script ? next : other);
      await next.runtime?.runEvent("start");
    }
    async remove(id) {
      const script = this.list.find((candidate) => candidate.id === id);
      if (!script) return;
      script.runtime?.stop();
      clearTimeout(this.saveTimers.get(id));
      this.saveTimers.delete(id);
      this.list = this.list.filter((other) => other !== script);
      await this.storage.delete(SCRIPT_KEY + id);
      await this.storage.delete(VARIABLES_KEY + id);
    }
    listensTo(event) {
      return this.running.some(({ runtime }) => runtime.listensTo(event));
    }
    async dispatch(occurrence) {
      for (const { runtime } of this.running) await runtime.handle(occurrence);
    }
    async startAll() {
      for (const { runtime } of this.running) await runtime.runEvent("start");
    }
    store({ id, name, source, isOn }) {
      return this.storage.set(SCRIPT_KEY + id, { id, name, source, isOn });
    }
    async prepare(saved, parsed) {
      const { id, name, source, isOn } = saved;
      const canRun = isOn && parsed.errors.length === 0;
      const runtime = canRun ? new ScriptRuntime({
        script: parsed,
        savedVariables: await this.storage.get(VARIABLES_KEY + id),
        ...this.services,
        onVariablesChange: () => this.scheduleSave(id),
        onProblem: this.onProblem
      }) : null;
      return { id, name, source, isOn, parsed, runtime };
    }
    async stop({ id, runtime }) {
      runtime?.stop();
      clearTimeout(this.saveTimers.get(id));
      this.saveTimers.delete(id);
      if (runtime) await this.saveVariables(id, runtime);
    }
    saveVariables(id, runtime) {
      return this.storage.set(VARIABLES_KEY + id, runtime.variablesToJson());
    }
    scheduleSave(id) {
      if (this.saveTimers.has(id)) return;
      this.saveTimers.set(
        id,
        setTimeout(async () => {
          this.saveTimers.delete(id);
          const runtime = this.list.find((script) => script.id === id)?.runtime;
          if (!runtime) return;
          try {
            await this.saveVariables(id, runtime);
          } catch (error) {
            runtime.reportProblem(0, messageOf(error));
          }
        }, SAVE_DELAY_MS)
      );
    }
  };

  // plugins/mirc/src/outbox.ts
  var Throttle = class {
    constructor(burst, periodMs) {
      this.burst = burst;
      this.periodMs = periodMs;
    }
    burst;
    periodMs;
    readyAt = Number.NEGATIVE_INFINITY;
    async take() {
      const now = performance.now();
      const turn = Math.max(this.readyAt, now - (this.burst - 1) * this.periodMs);
      this.readyAt = turn + this.periodMs;
      if (turn > now) await sleep(turn - now);
    }
  };
  var SHARE = 0.8;
  var throttleFor = (burst, perSecond) => new Throttle(Math.floor(burst * SHARE), 1e3 / (perSecond * SHARE));
  var Outbox = class {
    constructor(obby) {
      this.obby = obby;
    }
    obby;
    throttles = {
      sends: throttleFor(LIMITS.sendBurst, LIMITS.sendsPerSecond),
      lines: throttleFor(LIMITS.lineBurst, LIMITS.linesPerSecond)
    };
    async perform(kind, checkIsRunning, call) {
      await this.throttles[kind].take();
      checkIsRunning();
      try {
        await call(this.obby);
      } catch (error) {
        throw new CommandError(messageOf(error));
      }
    }
  };

  // shared/timed-bans-page.ts
  var shorten = (text) => text.length > LIMITS.text ? `${text.slice(0, LIMITS.text - 3)}...` : text;
  var formatTime = (time) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  var timedBanRows = (bans) => bans.list().map((ban2) => ({
    text: shorten(`${ban2.mask} in ${ban2.channel}`),
    detail: shorten(ban2.problem ?? `Lifts ${formatTime(ban2.due)}`),
    actions: [
      { label: "Unban now", run: () => bans.liftNow(ban2) },
      { label: "Forget", run: () => bans.forget(ban2) }
    ]
  }));

  // plugins/mirc/src/summary.ts
  var Facts = class {
    byLead = /* @__PURE__ */ new Map();
    add(lead, ...items) {
      const known = this.byLead.get(lead) ?? /* @__PURE__ */ new Set();
      for (const item of items) known.add(item);
      this.byLead.set(lead, known);
    }
    toList() {
      return [...this.byLead].map(([lead, items]) => ({
        lead,
        items: [...items]
      }));
    }
  };
  var WHO = {
    anyone: "someone",
    others: "someone else",
    me: "your own nick"
  };
  function describePlace({ channels, isPrivate }) {
    const names = channels === "any" ? ["a channel"] : channels;
    return [...names, ...isPrivate ? ["a private chat"] : []].join(" or ");
  }
  function describeStart(handler) {
    const { event, trigger, place, match, needsOp } = handler;
    const { format, describe } = eventRule(event);
    const start = needsOp ? "While you are op there, runs" : "Runs";
    const lead = `${start} ${describe(WHO[trigger])}`;
    if (format === "none") return [lead];
    if (!match) return [lead, describePlace(place)];
    const text = match.source === "*" ? "anything" : `"${match.source}"`;
    return [lead, `${text} in ${describePlace(place)}`];
  }
  function describeTargets(target) {
    if (target === "current") return ["that chat"];
    const [first, ...others] = target;
    const literal = literalOf(target);
    if (literal)
      return literal.split(",").filter(Boolean).map((name) => /^\w/.test(name) ? `"${name}"` : name);
    if (first?.kind === "identifier" && others.length === 0) {
      if (first.name === "chan") return ["that channel"];
      if (first.name === "nick") return ["the person it is about"];
    }
    return ["a chat the script picks while it runs"];
  }
  function* walk(statements) {
    for (const statement of statements) {
      yield statement;
      switch (statement.kind) {
        case "if":
          for (const { body } of statement.branches) yield* walk(body);
          yield* walk(statement.otherwise);
          break;
        case "while":
          yield* walk(statement.body);
          break;
        case "timer":
          yield* walk([statement.command]);
          break;
        case "action":
        case "call":
        case "assign":
        case "adjust":
        case "unset":
        case "return":
        case "halt":
        case "stop-timer":
          break;
      }
    }
  }
  var slashCommandsOf = ({ aliases }) => [...aliases.values()].filter(({ isLocal }) => !isLocal).map(({ name }) => name);
  function summarize(program) {
    const { handlers, aliases, menu } = program;
    const effects = new Facts();
    const starts = new Facts();
    const parts = [...handlers, ...aliases.values(), ...menu];
    const statements = parts.flatMap(({ body }) => [...walk(body)]);
    const actions = statements.filter((statement) => statement.kind === "action");
    const hasPrivateHandler = handlers.some(({ place }) => place.isPrivate);
    const hasModeration = actions.some(
      ({ name }) => actionRule(name).needsModeration
    );
    for (const { name, target, switches } of actions)
      effects.add(
        actionRule(name).describe(switches),
        ...describeTargets(target)
      );
    if (statements.some(({ kind }) => kind === "timer"))
      effects.add("Runs commands later with a timer");
    if (hasPrivateHandler)
      effects.add("Needs the permission to read private messages");
    if (hasModeration)
      effects.add("Needs the permission to kick, ban and change modes");
    for (const handler of handlers) {
      const [lead, ...items] = describeStart(handler);
      starts.add(lead, ...items.filter((item) => item !== void 0));
    }
    for (const name of slashCommandsOf(program)) starts.add("Adds", `/${name}`);
    for (const { label } of menu)
      starts.add("Adds to the member menu", `"${label}"`);
    return { effects: effects.toList(), starts: starts.toList() };
  }

  // plugins/mirc/src/page.ts
  var MAX_FINDINGS = 40;
  var REFRESH_DELAY_MS = 500;
  var NEW_DRAFT = { id: null, name: "", source: "" };
  var toText = (text) => truncate(showHidden(text), LIMITS.text);
  var toRows = (texts) => texts.map((text) => ({ text: toText(text) }));
  function toCappedRows(texts) {
    const hidden = texts.length - MAX_FINDINGS;
    return [
      ...toRows(texts.slice(0, MAX_FINDINGS)),
      ...hidden > 0 ? [{ text: `And ${hidden} more` }] : []
    ];
  }
  var factLines = (facts) => facts.flatMap(
    ({ lead, items }) => listOnLines(lead, items.map(showHidden), LIMITS.text)
  );
  var atLine = ({ line, message }) => line > 0 ? `Line ${line}: ${message}` : message;
  var findingSection = (title, findings) => findings.length > 0 ? [{ title, rows: toCappedRows(findings.map(atLine)) }] : [];
  var count = (amount, one, many) => amount > 0 ? [`${amount} ${amount === 1 ? one : many}`] : [];
  var describeSize = ({ handlers, aliases, menu }) => [
    ...count(handlers.length, "event", "events"),
    ...count(aliases.size, "alias", "aliases"),
    ...count(menu.length, "menu item", "menu items")
  ].join(", ");
  var ScriptPage = class {
    constructor(page, library, surfaces, timedBans) {
      this.page = page;
      this.library = library;
      this.surfaces = surfaces;
      this.timedBans = timedBans;
    }
    page;
    library;
    surfaces;
    timedBans;
    view = { kind: "list" };
    notice = null;
    removing = null;
    refreshTimer = null;
    lastWork = Promise.resolve();
    refreshSoon() {
      this.refreshTimer ??= setTimeout(() => {
        this.refreshTimer = null;
        void this.inTurn(async () => {
          if (this.view.kind === "list") await this.draw();
        });
      }, REFRESH_DELAY_MS);
    }
    draw() {
      return this.page.set(this.sections());
    }
    button(label, work, danger = false) {
      return { label, danger, run: () => this.perform(work) };
    }
    inTurn(work) {
      this.lastWork = this.lastWork.then(work, work);
      return this.lastWork;
    }
    perform(work) {
      return this.inTurn(async () => {
        this.notice = null;
        try {
          await work();
        } catch (error) {
          this.notice = messageOf(error);
        }
        await this.draw();
      });
    }
    sections() {
      const notice = this.notice ? [{ title: "Try again", description: toText(this.notice) }] : [];
      return [...notice, ...this.viewSections()];
    }
    viewSections() {
      switch (this.view.kind) {
        case "list":
          return [
            {
              title: "Your scripts",
              description: this.library.scripts.length === 0 ? "Add your first script below" : void 0,
              rows: this.library.scripts.map((script) => this.scriptRow(script))
            },
            ...this.problemSection(),
            ...this.timedBanSection(),
            this.formSection(NEW_DRAFT, null)
          ];
        case "draft":
          return [this.formSection(this.view.draft, this.view.problem)];
        case "review":
          return this.reviewSections(this.view);
      }
    }
    scriptRow(script) {
      const { id, name, source, isOn, parsed } = script;
      const state = isOn ? "On" : "Off";
      return {
        text: name,
        detail: parsed.errors.length > 0 ? "Edit this script to fix its errors" : `${state}. ${describeSize(parsed.program)}`,
        actions: this.removing === id ? [
          this.button("Keep", () => {
            this.removing = null;
          }),
          this.button(
            "Remove script and variables",
            async () => {
              this.removing = null;
              await this.library.remove(id);
              await this.surfaces.sync();
            },
            true
          )
        ] : [
          ...parsed.errors.length > 0 ? [] : [
            this.button(isOn ? "Turn off" : "Turn on", async () => {
              await this.library.setOn(id, !isOn);
              await this.surfaces.sync();
            })
          ],
          this.button("Edit", () => {
            this.view = {
              kind: "draft",
              draft: { id, name, source },
              problem: null
            };
          }),
          this.button(
            "Remove",
            () => {
              this.removing = id;
            },
            true
          )
        ]
      };
    }
    timedBanSection() {
      const rows = timedBanRows(this.timedBans);
      return rows.length > 0 ? [{ title: "Timed bans", rows }] : [];
    }
    problemSection() {
      const problems = this.library.running.flatMap(
        ({ script, runtime }) => runtime.problems.map((problem) => ({
          text: toText(`${script.name}. ${atLine(problem)}`),
          detail: problem.count > 1 ? `Happened ${problem.count} times` : void 0
        }))
      );
      const refusals = toCappedRows(
        this.surfaces.refusals.map(
          ({ script, message }) => `${script}. ${message}`
        )
      );
      if (problems.length + refusals.length === 0) return [];
      const clear = this.button("Clear", () => {
        for (const { runtime } of this.library.running)
          runtime.problems.length = 0;
      });
      return [
        {
          title: "Problems",
          rows: [...problems, ...refusals],
          actions: problems.length > 0 ? [clear] : []
        }
      ];
    }
    formSection(draft, problem) {
      const isNew = draft.id === null;
      return {
        title: isNew ? "Add a script" : truncate(`Edit ${draft.name}`, LIMITS.label),
        description: problem ?? (isNew ? "Paste a .mrc script. See what it does before you add it." : void 0),
        form: {
          fields: [
            { name: "name", label: "Name", value: draft.name },
            {
              name: "source",
              label: "Script",
              value: draft.source.slice(0, LIMITS.fieldValue),
              multiline: true
            }
          ],
          submitLabel: "Review script",
          run: ({ name = "", source = "" }) => this.perform(
            () => this.review({ id: draft.id, name: name.trim(), source })
          )
        },
        actions: this.view.kind === "draft" ? [this.button("Cancel", () => this.showList())] : []
      };
    }
    showList() {
      this.view = { kind: "list" };
    }
    review(draft) {
      const problem = this.library.findDraftProblem(draft);
      if (problem) {
        this.view = { kind: "draft", draft, problem };
        return;
      }
      const parsed = parseScript(draft.source);
      const { effects, starts } = summarize(parsed.program);
      this.view = {
        kind: "review",
        draft,
        parsed,
        effects: factLines(effects),
        starts: factLines(starts)
      };
    }
    reviewSections(view) {
      const { draft, parsed, effects, starts } = view;
      const isNew = draft.id === null;
      const isTooLong = Math.max(effects.length, starts.length) > LIMITS.rows;
      const canSave = parsed.errors.length === 0 && !isTooLong;
      const save = this.button(isNew ? "Add script" : "Save script", async () => {
        if (this.view !== view) return;
        await this.library.save(draft, parsed);
        this.showList();
        await this.surfaces.sync();
      });
      const verb = isNew ? "add" : "save";
      const advice = isTooLong ? "Split this script, it does more than the review can show." : canSave ? `Check what this script does, then ${verb} it below.` : `Fix the errors to ${verb} this script.`;
      return [
        ...findingSection("Errors", parsed.errors),
        {
          title: `Review ${draft.name}`,
          description: advice,
          rows: toRows(effects.slice(0, LIMITS.rows))
        },
        ...findingSection("Good to know", parsed.warnings),
        ...starts.length > 0 ? [
          {
            title: "What starts it",
            rows: toRows(starts.slice(0, LIMITS.rows))
          }
        ] : [],
        {
          title: isNew ? "Add this script" : "Save this script",
          actions: [
            ...canSave ? [save] : [],
            this.button("Change script", () => {
              this.view = { kind: "draft", draft, problem: null };
            }),
            this.button("Cancel", () => this.showList())
          ]
        }
      ];
    }
  };

  // plugins/mirc/src/surfaces.ts
  var Surfaces = class {
    constructor(obby, directory, library) {
      this.obby = obby;
      this.directory = directory;
      this.library = library;
    }
    obby;
    directory;
    library;
    refusals = [];
    lastSync = Promise.resolve();
    sync() {
      const next = async () => {
        const refusals = [];
        this.refusals = refusals;
        try {
          await this.registerCommands(refusals);
        } catch (error) {
          refusals.push({ script: "Commands", message: messageOf(error) });
        }
        try {
          await this.obby.menus.set("member", this.collectMenu(refusals));
        } catch (error) {
          refusals.push({ script: "Menu", message: messageOf(error) });
        }
      };
      this.lastSync = this.lastSync.then(next, next);
      return this.lastSync;
    }
    async registerCommands(refusals) {
      const commands = this.collectCommands(refusals);
      const leftOut = await this.obby.commands.set(
        [...commands.values()].map(({ command }) => command)
      );
      for (const name of leftOut)
        refusals.push({
          script: commands.get(name)?.script ?? "Commands",
          message: `Rename the alias ${name}. Obby or IRC uses /${name}, or a command cannot have that name`
        });
    }
    collectCommands(refusals) {
      const commands = /* @__PURE__ */ new Map();
      for (const { script, runtime } of this.library.running)
        for (const name of slashCommandsOf(runtime.program)) {
          const refusal = refuseCommand(name, commands);
          if (refusal) {
            refusals.push({ script: script.name, message: refusal });
            continue;
          }
          commands.set(name, {
            script: script.name,
            command: {
              name,
              description: `Run ${name} from the script ${script.name}`,
              run: async (context) => runtime.runAlias(name, context.text, await this.chatOf(context))
            }
          });
        }
      return commands;
    }
    collectMenu(refusals) {
      const items = [];
      for (const { script, runtime } of this.library.running)
        for (const [index, { label }] of runtime.program.menu.entries()) {
          if (items.length >= LIMITS.menuItems) {
            refusals.push({
              script: script.name,
              message: `Left out the menu item ${label}. ${LIMITS.menuItems} items fit`
            });
            continue;
          }
          items.push({
            label,
            run: (member) => runtime.runMenuEntry(index, memberChat(member))
          });
        }
      return items;
    }
    async chatOf({ serverId, target }) {
      if (!target) return { ...EMPTY_CHAT, serverId };
      const isChannel = await this.directory.isChannel(serverId, target);
      return {
        ...EMPTY_CHAT,
        serverId,
        channel: isChannel ? target : null,
        current: target,
        nick: isChannel ? "" : target
      };
    }
  };
  function refuseCommand(name, taken) {
    const owner = taken.get(name)?.script;
    if (owner) return `Rename /${name}, the script ${owner} already adds it`;
    if (taken.size >= LIMITS.commands)
      return `Left out /${name}. Obby takes ${LIMITS.commands} commands`;
    return null;
  }
  var memberChat = ({ serverId, channel, nick }) => ({
    ...EMPTY_CHAT,
    serverId,
    channel: channel ?? null,
    current: channel ?? nick,
    nick
  });

  // plugins/mirc/src/setup.ts
  async function setup(obby) {
    const directory = new ChatDirectory(obby.irc);
    const outbox = new Outbox(obby);
    const timedBans = new TimedBans(
      {
        ...obby.irc,
        // Scripts share the same allowance, so an unban waits for its turn.
        unban: (...ban2) => outbox.perform(
          "sends",
          () => {
          },
          ({ irc }) => irc.unban(...ban2)
        )
      },
      obby.storage,
      () => page.refreshSoon()
    );
    const library = new ScriptLibrary(
      obby.storage,
      { directory, outbox, timedBans },
      () => page.refreshSoon()
    );
    const surfaces = new Surfaces(obby, directory, library);
    const page = new ScriptPage(obby.page, library, surfaces, timedBans);
    await timedBans.load();
    await library.load();
    listenToEvents(
      obby,
      directory,
      (event) => library.listensTo(event),
      (occurrence) => library.dispatch(occurrence)
    );
    obby.on("mode", (event) => timedBans.onMode(event));
    obby.on("connect", (event) => timedBans.onConnect(event));
    await surfaces.sync();
    await page.draw();
    await library.startAll();
  }

  // plugins/mirc/src/plugin.ts
  definePlugin(setup);
})();
