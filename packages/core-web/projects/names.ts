import type { ProjectDirectory } from "@project-management/core-server/projects";

type Named = { id: string; name: string };

export const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Names the owner knows. The ID is added only where two entries share a name. */
export function labels(items: readonly Named[]) {
  const uses = new Map<string, number>();
  for (const { name } of items) uses.set(name, (uses.get(name) ?? 0) + 1);
  return new Map(items.map(({ id, name }) => [id, uses.get(name) === 1 ? name : `${name}（${id}）`]));
}

export const projectNames = ({ projects }: Pick<ProjectDirectory, "projects">) => labels(projects);

export function clientName({ clients }: Pick<ProjectDirectory, "clients">, id: string | null) {
  return id === null ? "所属履歴不明" : labels(clients).get(id) ?? id;
}

interface Period { from: string; untilExclusive: string | null; clientId: string | null }

/** Periods that follow each other with the same client read as one. */
export function joined<P extends Period>(periods: readonly P[]) {
  return periods.reduce<P[]>((list, period) => {
    const last = list.at(-1);
    if (last && last.clientId === period.clientId && last.untilExclusive === period.from) {
      return [...list.slice(0, -1), { ...last, untilExclusive: period.untilExclusive }];
    }
    return [...list, period];
  }, []);
}

/** Projects whose time cannot be attributed on any date. */
export function unconfirmed<P extends { periods: readonly unknown[] }>({ projects }: { projects: readonly P[] }) {
  return projects.filter(project => project.periods.length === 0);
}
