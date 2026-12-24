import assert from "node:assert/strict";
import { test } from "node:test";
import { type Card, nextCard } from "./request-card.ts";

test("login request card: a newer request never takes the place of the one being compared with Approve under it", () => {
  const [a, b] = [{ id: "a" }, { id: "b" }];
  let { card, request } = nextCard<{ id: string }>({ replaced: false }, [a]);
  assert.deepEqual([request, card.replaced], [a, false]);
  ({ card, request } = nextCard(card, [b, a]));
  assert.deepEqual([request, card.replaced], [a, false], "listed first, still not shown");
  // The server drops the one on the card, even with an empty list in between: only Review for the next.
  ({ card } = nextCard(card, []));
  ({ card, request } = nextCard(card, [b]));
  assert.deepEqual([request, card.replaced], [b, true]);
  assert.equal(nextCard(card, [b]).card.replaced, true, "and it stays so");
  const answered: Card = { replaced: false };
  assert.equal(nextCard(answered, [b]).card.replaced, false);
});
