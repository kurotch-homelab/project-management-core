/**
 * The heights of the parts of one page. When the owner comes back, pages read everything again. Whatever that brings, a
 * part keeps the height it had, so the headings below it stay where the owner left them. What no longer fits is
 * scrolled inside the part until the owner lets it grow. What the owner does gives the parts their own height again.
 */
export class SteadyParts {
  #known = new Map<string, number>();
  #kept = new Map<string, number>();
  #over = new Set<string>();
  #listeners = new Set<() => void>();
  #version = 0;
  /** Whether the page is being read again without the owner having asked for anything. */
  background = false;

  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  version = () => this.#version;
  #tell() { this.#version++; for (const listener of this.#listeners) listener(); }

  /** The height a part has to keep, or undefined while it may have its own. */
  kept = (id: string) => this.#kept.get(id);
  isOver = (id: string) => this.#over.has(id);
  hasMore = () => this.#over.size > 0;
  /** Whether anything of the page is being read. Heights say nothing then. */
  reading: () => boolean = () => false;

  /** Called when the page has nothing left to read. A part may have got its height before that. */
  readonly measures = new Set<() => void>();
  /** A part has this height of its own. */
  note(id: string, height: number) { if (!this.#kept.has(id) && !this.reading()) this.#known.set(id, height); }
  setOver(id: string, over: boolean) {
    if (this.#over.has(id) === over) return;
    if (over) this.#over.add(id); else this.#over.delete(id);
    this.#tell();
  }

  /** The owner came back. */
  keepAll = () => {
    this.background = true;
    for (const [id, height] of this.#known) if (!this.#kept.has(id)) this.#kept.set(id, height);
    this.#tell();
  };
  /** The owner does something. The parts stay as they are until what follows is read. */
  ownerActs = () => { this.background = false; };
  /** Another size of the window, a read the owner asked for, or the wish to see everything. */
  letGo = () => {
    this.background = false;
    if (!this.#kept.size) return;
    this.#kept.clear();
    this.#over.clear();
    this.#tell();
  };
  /** One part gets its own height, because the owner works in it. */
  letGrow(id: string) {
    if (!this.#over.has(id)) return;
    this.#kept.delete(id);
    this.#over.delete(id);
    this.#tell();
  }
  /** Another page. */
  forget() { this.#known.clear(); this.letGo(); }
}
