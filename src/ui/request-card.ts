// Which login request the heads-up card shows (SECURITY.md 8c). The server decides the list and its order.

/** `replaced`: it took the place of one the user was still comparing, so it must not be approved with one click. */
export interface Card { id?: string; replaced: boolean }

/** The request on the card stays while it waits; the first one follows. The caller clears `id` once the user answered. */
export function nextCard<T extends { id: string }>(card: Card, waiting: readonly T[]): { card: Card; request: T | undefined } {
  const request = waiting.find((r) => r.id === card.id) ?? waiting[0];
  if (!request || request.id === card.id) return { card, request };
  return { card: { id: request.id, replaced: card.id !== undefined }, request };
}
