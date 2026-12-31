import type { ProjectDirectory } from "@project-management/core-server/projects";
import { clientName, labels, projectNames } from "../projects/names.ts";
import { sections } from "./contract.ts";
import type { Site } from "./routes.ts";

export interface Entry {
  title: string;
  /** Beside the name of a page. */
  section?: string;
  /** Under the name of a client or project. */
  detail?: string;
  href: string;
}
export interface Group {
  title: string;
  entries: Entry[];
}

export type Directory = Pick<ProjectDirectory, "clients" | "projects" | "localDate">;

/** What the search can open. Entries whose page does not exist here are left out. */
export function searchable(site: Site, directory: Directory | null): Group[] {
  const pages = site.pages.map(({ id, title, section }) => ({
    title, href: site.href(id)!, section: sections.find(item => item.id === section)?.title,
  }));
  if (!directory) return [{ title: "ページ", entries: pages }];
  const { clients, projects, localDate } = directory;
  const clientNames = labels(clients);
  const names = projectNames(directory);
  // Finished clients and projects are still found, after the current ones.
  const ordered = <T extends { archived: boolean }>(items: readonly T[]) => items.toSorted((a, b) => Number(a.archived) - Number(b.archived));
  return [
    { title: "ページ", entries: pages },
    { title: "取引先", entries: ordered(clients).flatMap(({ id, archived }) => {
      const href = site.href("work", { client: id });
      return href ? [{ title: clientNames.get(id)!, detail: archived ? "稼働の内訳 · 終了済み" : "稼働の内訳", href }] : [];
    }) },
    { title: "案件", entries: ordered(projects).flatMap(({ id, archived, periods }) => {
      const href = site.href("projects", { project: id });
      const period = periods.find(item => item.from <= localDate && (item.untilExclusive === null || localDate < item.untilExclusive));
      const client = periods.length === 0 ? "所属が未確定" : period ? clientName(directory, period.clientId) : "現在の所属なし";
      return href ? [{ title: names.get(id)!, detail: archived ? client + " · 終了済み" : client, href }] : [];
    }) },
  ];
}

const plain = (text: string) => text.normalize("NFKC").toLowerCase();

/** Without text only the pages are listed. Names that start with the text come first. */
export function find(groups: readonly Group[], text: string, limit = 8) {
  const words = plain(text).split(/\s+/).filter(Boolean);
  let more = 0;
  const found = (words.length ? groups : groups.slice(0, 1)).flatMap(({ title, entries }) => {
    const matches = entries.map(entry => ({ entry, name: plain(entry.title) }))
      .filter(({ name }) => words.every(word => name.includes(word)));
    if (words.length) matches.sort((a, b) => Number(b.name.startsWith(words[0]!)) - Number(a.name.startsWith(words[0]!)));
    const shown = words.length ? matches.slice(0, limit) : matches;
    more += matches.length - shown.length;
    return shown.length ? [{ title, entries: shown.map(match => match.entry) }] : [];
  });
  return { groups: found, more };
}
