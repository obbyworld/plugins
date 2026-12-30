import { LIMITS, type PageRow, type PageSection } from "@obby/plugin-sdk";
import type { HostNicks } from "./seen";
import { shorten } from "./text";

const MAX_RESULTS = 50;

interface PageState {
  timedBans: PageRow[];
  query: string;
  results: HostNicks[];
  notice?: string;
  search: (query: string) => unknown;
  forgetHosts: () => unknown;
}

const clip = (text: string): string => shorten(text, LIMITS.text);

function searchHint(query: string, results: HostNicks[]): string | undefined {
  if (!query) return "Enter a nick or a host to find other nicks.";
  return results.length === 0 ? "Try another nick or host." : undefined;
}

export function buildPage(state: PageState): PageSection[] {
  const { timedBans, query, results, notice } = state;
  const sections: PageSection[] = [
    {
      title: "Timed bans",
      description:
        timedBans.length === 0
          ? "Ban someone for a set time from the member menu."
          : undefined,
      rows: timedBans,
    },
    {
      title: "Seen as",
      description: searchHint(query, results),
      form: {
        fields: [{ name: "query", label: "Nick or host", value: query }],
        submitLabel: "Find other nicks",
        run: (values) => state.search(values.query ?? ""),
      },
      rows: results.slice(0, MAX_RESULTS).map(({ host, nicks, isShared }) => ({
        text: clip(host),
        detail: clip(
          `${isShared ? "Many people use this host: " : ""}${nicks.join(", ")}`,
        ),
      })),
      actions: [
        { label: "Forget all hosts", danger: true, run: state.forgetHosts },
      ],
    },
  ];
  if (notice)
    sections.unshift({ title: "Last notice", description: clip(notice) });
  return sections;
}
