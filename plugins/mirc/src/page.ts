import {
  LIMITS,
  type PageAction,
  type PageRow,
  type PageSection,
  type PluginApi,
} from "@obby/plugin-sdk";
import type { TimedBans } from "../../../shared/timed-bans";
import { timedBanRows } from "../../../shared/timed-bans-page";
import type { Program } from "./ast";
import { messageOf } from "./errors";
import type { Draft, Script, ScriptLibrary } from "./library";
import { type ParsedScript, parseScript } from "./parser";
import type { Finding } from "./report";
import { type Fact, summarize } from "./summary";
import type { Surfaces } from "./surfaces";
import { listOnLines, showHidden, truncate } from "./text";

type View =
  | { kind: "list" }
  | { kind: "draft"; draft: Draft; problem: string | null }
  | {
      kind: "review";
      draft: Draft;
      parsed: ParsedScript;
      effects: string[];
      starts: string[];
    };

const MAX_FINDINGS = 40;
const REFRESH_DELAY_MS = 500;
const NEW_DRAFT: Draft = { id: null, name: "", source: "" };

const toText = (text: string): string =>
  truncate(showHidden(text), LIMITS.text);

const toRows = (texts: readonly string[]): PageRow[] =>
  texts.map((text) => ({ text: toText(text) }));

function toCappedRows(texts: readonly string[]): PageRow[] {
  const hidden = texts.length - MAX_FINDINGS;
  return [
    ...toRows(texts.slice(0, MAX_FINDINGS)),
    ...(hidden > 0 ? [{ text: `And ${hidden} more` }] : []),
  ];
}

// The user agrees to what the review says, so a fact takes more rows and is never cut.
const factLines = (facts: readonly Fact[]): string[] =>
  facts.flatMap(({ lead, items }) =>
    listOnLines(lead, items.map(showHidden), LIMITS.text),
  );

const atLine = ({ line, message }: Finding): string =>
  line > 0 ? `Line ${line}: ${message}` : message;

const findingSection = (
  title: string,
  findings: readonly Finding[],
): PageSection[] =>
  findings.length > 0
    ? [{ title, rows: toCappedRows(findings.map(atLine)) }]
    : [];

const count = (amount: number, one: string, many: string): string[] =>
  amount > 0 ? [`${amount} ${amount === 1 ? one : many}`] : [];

const describeSize = ({ handlers, aliases, menu }: Program): string =>
  [
    ...count(handlers.length, "event", "events"),
    ...count(aliases.size, "alias", "aliases"),
    ...count(menu.length, "menu item", "menu items"),
  ].join(", ");

export class ScriptPage {
  private view: View = { kind: "list" };
  private notice: string | null = null;
  private removing: number | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWork: Promise<void> = Promise.resolve();

  constructor(
    private readonly page: PluginApi["page"],
    private readonly library: ScriptLibrary,
    private readonly surfaces: Surfaces,
    private readonly timedBans: TimedBans,
  ) {}

  refreshSoon(): void {
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = null;
      void this.inTurn(async () => {
        if (this.view.kind === "list") await this.draw();
      });
    }, REFRESH_DELAY_MS);
  }

  draw(): Promise<void> {
    return this.page.set(this.sections());
  }

  private button(
    label: string,
    work: () => Promise<void> | void,
    danger = false,
  ): PageAction {
    return { label, danger, run: () => this.perform(work) };
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    this.lastWork = this.lastWork.then(work, work);
    return this.lastWork;
  }

  private perform(work: () => Promise<void> | void): Promise<void> {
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

  private sections(): PageSection[] {
    const notice: PageSection[] = this.notice
      ? [{ title: "Try again", description: toText(this.notice) }]
      : [];
    return [...notice, ...this.viewSections()];
  }

  private viewSections(): PageSection[] {
    switch (this.view.kind) {
      case "list":
        return [
          {
            title: "Your scripts",
            description:
              this.library.scripts.length === 0
                ? "Add your first script below"
                : undefined,
            rows: this.library.scripts.map((script) => this.scriptRow(script)),
          },
          ...this.problemSection(),
          ...this.timedBanSection(),
          this.formSection(NEW_DRAFT, null),
        ];
      case "draft":
        return [this.formSection(this.view.draft, this.view.problem)];
      case "review":
        return this.reviewSections(this.view);
    }
  }

  private scriptRow(script: Script): PageRow {
    const { id, name, source, isOn, parsed } = script;
    const state = isOn ? "On" : "Off";
    return {
      text: name,
      detail:
        parsed.errors.length > 0
          ? "Edit this script to fix its errors"
          : `${state}. ${describeSize(parsed.program)}`,
      actions:
        this.removing === id
          ? [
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
                true,
              ),
            ]
          : [
              ...(parsed.errors.length > 0
                ? []
                : [
                    this.button(isOn ? "Turn off" : "Turn on", async () => {
                      await this.library.setOn(id, !isOn);
                      await this.surfaces.sync();
                    }),
                  ]),
              this.button("Edit", () => {
                this.view = {
                  kind: "draft",
                  draft: { id, name, source },
                  problem: null,
                };
              }),
              this.button(
                "Remove",
                () => {
                  this.removing = id;
                },
                true,
              ),
            ],
    };
  }

  private timedBanSection(): PageSection[] {
    const rows = timedBanRows(this.timedBans);
    return rows.length > 0 ? [{ title: "Timed bans", rows }] : [];
  }

  private problemSection(): PageSection[] {
    const problems = this.library.running.flatMap(({ script, runtime }) =>
      runtime.problems.map((problem) => ({
        text: toText(`${script.name}. ${atLine(problem)}`),
        detail:
          problem.count > 1 ? `Happened ${problem.count} times` : undefined,
      })),
    );
    const refusals = toCappedRows(
      this.surfaces.refusals.map(
        ({ script, message }) => `${script}. ${message}`,
      ),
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
        actions: problems.length > 0 ? [clear] : [],
      },
    ];
  }

  private formSection(draft: Draft, problem: string | null): PageSection {
    const isNew = draft.id === null;
    return {
      title: isNew
        ? "Add a script"
        : truncate(`Edit ${draft.name}`, LIMITS.label),
      description:
        problem ??
        (isNew
          ? "Paste a .mrc script. See what it does before you add it."
          : undefined),
      form: {
        fields: [
          { name: "name", label: "Name", value: draft.name },
          {
            name: "source",
            label: "Script",
            value: draft.source.slice(0, LIMITS.fieldValue),
            multiline: true,
          },
        ],
        submitLabel: "Review script",
        run: ({ name = "", source = "" }) =>
          this.perform(() =>
            this.review({ id: draft.id, name: name.trim(), source }),
          ),
      },
      actions:
        this.view.kind === "draft"
          ? [this.button("Cancel", () => this.showList())]
          : [],
    };
  }

  private showList(): void {
    this.view = { kind: "list" };
  }

  private review(draft: Draft): void {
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
      starts: factLines(starts),
    };
  }

  private reviewSections(
    view: Extract<View, { kind: "review" }>,
  ): PageSection[] {
    const { draft, parsed, effects, starts } = view;
    const isNew = draft.id === null;
    const isTooLong = Math.max(effects.length, starts.length) > LIMITS.rows;
    const canSave = parsed.errors.length === 0 && !isTooLong;
    const save = this.button(isNew ? "Add script" : "Save script", async () => {
      // A second click runs after the first one, which already saved this draft.
      if (this.view !== view) return;
      await this.library.save(draft, parsed);
      this.showList();
      await this.surfaces.sync();
    });
    const verb = isNew ? "add" : "save";
    const advice = isTooLong
      ? "Split this script, it does more than the review can show."
      : canSave
        ? `Check what this script does, then ${verb} it below.`
        : `Fix the errors to ${verb} this script.`;
    return [
      ...findingSection("Errors", parsed.errors),
      {
        title: `Review ${draft.name}`,
        description: advice,
        rows: toRows(effects.slice(0, LIMITS.rows)),
      },
      ...findingSection("Good to know", parsed.warnings),
      ...(starts.length > 0
        ? [
            {
              title: "What starts it",
              rows: toRows(starts.slice(0, LIMITS.rows)),
            },
          ]
        : []),
      {
        title: isNew ? "Add this script" : "Save this script",
        actions: [
          ...(canSave ? [save] : []),
          this.button("Change script", () => {
            this.view = { kind: "draft", draft, problem: null };
          }),
          this.button("Cancel", () => this.showList()),
        ],
      },
    ];
  }
}
