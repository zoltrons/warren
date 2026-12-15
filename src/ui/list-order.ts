// Reordering a list in place, for the editor's drag and drop (kept apart from the DOM code so it can be tested alone).

/** Moves `list[from]` to position `to`, the others shifting up or down. */
export function moveTo(list: unknown[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return;
  const [x] = list.splice(from, 1);
  list.splice(to, 0, x);
}
