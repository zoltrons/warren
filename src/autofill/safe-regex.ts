// Linear-time (Thompson NFA) case-insensitive regex matcher for custom field `regex=` rules.
// Zero backtracking: guaranteed O(states * input.length) even on adversarial patterns like `(a+)+$`.
// Supports literals, `.`, `^`, `$`, `\b`/`\B`, `\d`/`\w`/`\s` (+ negated), `[...]`, `(a|b)`, `(...)`, `(?:...)`, `(?i)`/`(?i:...)`,
// and `*`/`+`/`?`/`{m,n}` (lazy modifiers ignored). Lookarounds, backreferences, and `\xNN`/`\u{...}` are not supported.
import { normalizeText } from "./clues.ts";

const MAX_PATTERN = 512;
const MAX_STATES = 256;
const MAX_DEPTH = 32;
const MAX_REPEAT = 32;

type MatchPred = (ch: string) => boolean;
type AssertKind = "start" | "end" | "wb" | "nwb";

type Node =
  | { kind: "empty" }
  | { kind: "pred"; pred: MatchPred }
  | { kind: "assert"; test: AssertKind }
  | { kind: "seq"; items: Node[] }
  | { kind: "alt"; branches: Node[] }
  | { kind: "rep"; inner: Node; min: number; max: number | null };

type State =
  | { kind: "match"; pred: MatchPred; next: number }
  | { kind: "split"; a: number; b: number }
  | { kind: "assert"; test: AssertKind; next: number }
  | { kind: "accept" };

class BadRegex extends Error {}

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[a-z0-9_]/.test(ch);
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";
const isSpace = (ch: string): boolean => /\s/.test(ch);

function escapePred(ch: string): MatchPred | undefined {
  switch (ch) {
    case "d": return isDigit;
    case "D": return (c) => !isDigit(c);
    case "w": return isWordChar;
    case "W": return (c) => !isWordChar(c);
    case "s": return isSpace;
    case "S": return (c) => !isSpace(c);
    default: return undefined;
  }
}

function escapeLiteral(ch: string): string {
  if (ch === "t") return "\t";
  if (ch === "n") return "\n";
  if (ch === "r") return "\r";
  return normalizeText(ch);
}

function classItem(src: string, pos: number): { pred?: MatchPred; ch?: string; next: number } {
  const c = src[pos];
  if (c === undefined) throw new BadRegex("unterminated class");
  if (c !== "\\") return { ch: normalizeText(c), next: pos + 1 };
  const esc = src[pos + 1];
  if (esc === undefined) throw new BadRegex("trailing escape");
  const pred = escapePred(esc);
  return pred ? { pred, next: pos + 2 } : { ch: escapeLiteral(esc), next: pos + 2 };
}

class Parser {
  private i = 0;
  private depth = 0;
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  parse(): Node {
    const node = this.parseAlt();
    if (this.i < this.src.length) throw new BadRegex("unexpected closing paren");
    return node;
  }

  private parseAlt(): Node {
    const branches: Node[] = [this.parseSeq()];
    while (this.src[this.i] === "|") {
      this.i++;
      branches.push(this.parseSeq());
    }
    return branches.length === 1 ? (branches[0] ?? { kind: "empty" }) : { kind: "alt", branches };
  }

  private parseSeq(): Node {
    const items: Node[] = [];
    while (this.i < this.src.length && this.src[this.i] !== "|" && this.src[this.i] !== ")") {
      items.push(this.parseQuantified());
    }
    if (items.length === 0) return { kind: "empty" };
    return items.length === 1 ? (items[0] ?? { kind: "empty" }) : { kind: "seq", items };
  }

  private parseQuantified(): Node {
    const atom = this.parseAtom();
    const q = this.readQuantifier();
    if (!q) return atom;
    if (this.src[this.i] === "?") this.i++; // lazy modifier does not change boolean test()
    if (this.peekQuantifier()) throw new BadRegex("chained quantifier");
    return { kind: "rep", inner: atom, min: q.min, max: q.max };
  }

  private peekQuantifier(): boolean {
    const c = this.src[this.i];
    return c === "*" || c === "+" || c === "?" || /^\{(\d+)(,(\d*))?\}/.test(this.src.slice(this.i));
  }

  private readQuantifier(): { min: number; max: number | null } | undefined {
    const c = this.src[this.i];
    if (c === "*") return (this.i++, { min: 0, max: null });
    if (c === "+") return (this.i++, { min: 1, max: null });
    if (c === "?") return (this.i++, { min: 0, max: 1 });
    if (c === "{") return this.parseBraceQuantifier();
    return undefined;
  }

  private parseBraceQuantifier(): { min: number; max: number | null } | undefined {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i));
    if (!m) return undefined;
    const min = Number(m[1]);
    const hasComma = m[2] !== undefined;
    let max: number | null = min;
    if (hasComma) max = m[3] ? Number(m[3]) : null;
    if (min > MAX_REPEAT || (max !== null && (max < min || max > MAX_REPEAT))) throw new BadRegex("repeat out of bounds");
    this.i += m[0].length;
    return { min, max };
  }

  private parseAtom(): Node {
    const c = this.src[this.i];
    if (c === undefined || c === "*" || c === "+" || c === "?") throw new BadRegex("unexpected token");
    if (c === "^") return (this.i++, { kind: "assert", test: "start" });
    if (c === "$") return (this.i++, { kind: "assert", test: "end" });
    if (c === ".") return (this.i++, { kind: "pred", pred: (ch) => ch !== "\n" });
    if (c === "(") return this.parseGroup();
    if (c === "[") return this.parseClass();
    if (c === "\\") return this.parseEscape();
    this.i++;
    const lit = normalizeText(c);
    return { kind: "pred", pred: (ch) => ch === lit };
  }

  private parseGroup(): Node {
    if (++this.depth > MAX_DEPTH) throw new BadRegex("nesting too deep");
    this.i++; // consume '('
    if (this.src[this.i] === "?") {
      if (this.src.startsWith("(?i)", this.i - 1)) {
        this.i += 3;
        this.depth--;
        return { kind: "empty" };
      }
      if (this.src.startsWith("(?:", this.i - 1)) this.i += 2;
      else if (this.src.startsWith("(?i:", this.i - 1)) this.i += 3;
      else throw new BadRegex("unsupported group");
    }
    const inner = this.parseAlt();
    if (this.src[this.i] !== ")") throw new BadRegex("unterminated group");
    this.i++;
    this.depth--;
    return inner;
  }

  private parseClass(): Node {
    this.i++; // consume '['
    const neg = this.src[this.i] === "^";
    if (neg) this.i++;
    const preds: MatchPred[] = [];
    let first = true;
    while (this.i < this.src.length && (first || this.src[this.i] !== "]")) {
      first = false;
      const start = classItem(this.src, this.i);
      this.i = start.next;
      if (start.ch !== undefined && this.src[this.i] === "-" && this.src[this.i + 1] !== "]") {
        this.i++; // consume '-'
        const end = classItem(this.src, this.i);
        if (end.ch === undefined || end.ch < start.ch) throw new BadRegex("invalid range");
        this.i = end.next;
        const [lo, hi] = [start.ch, end.ch];
        preds.push((ch) => ch >= lo && ch <= hi);
      } else {
        const p = start.pred ?? ((ch) => ch === start.ch);
        preds.push(p);
      }
    }
    if (this.src[this.i] !== "]") throw new BadRegex("unterminated class");
    this.i++;
    return { kind: "pred", pred: (ch) => neg !== preds.some((p) => p(ch)) };
  }

  private parseEscape(): Node {
    const esc = this.src[this.i + 1];
    if (esc === undefined) throw new BadRegex("trailing escape");
    if (esc >= "1" && esc <= "9") throw new BadRegex("backreference unsupported");
    this.i += 2;
    if (esc === "b") return { kind: "assert", test: "wb" };
    if (esc === "B") return { kind: "assert", test: "nwb" };
    const pred = escapePred(esc);
    if (pred) return { kind: "pred", pred };
    const lit = escapeLiteral(esc);
    return { kind: "pred", pred: (ch) => ch === lit };
  }
}

function compileNode(node: Node, states: State[], next: number): number {
  const push = (st: State): number => {
    if (states.length >= MAX_STATES) throw new BadRegex("pattern too complex");
    return states.push(st) - 1;
  };
  switch (node.kind) {
    case "empty": return next;
    case "pred": return push({ kind: "match", pred: node.pred, next });
    case "assert": return push({ kind: "assert", test: node.test, next });
    case "seq": return node.items.reduceRight((cur, item) => compileNode(item, states, cur), next);
    case "alt":
      return node.branches
        .map((b) => compileNode(b, states, next))
        .reduceRight((b, a) => push({ kind: "split", a, b }));
    case "rep": return compileRepeat(node, states, next, push);
  }
}

function pushesNothing(node: Node): boolean {
  switch (node.kind) {
    case "empty": return true;
    case "seq": return node.items.every(pushesNothing);
    case "rep": return node.max === 0 || pushesNothing(node.inner);
    case "alt": return node.branches.length === 1 && node.branches.every(pushesNothing);
    case "pred":
    case "assert": return false;
  }
}

function compileRepeat(
  node: Extract<Node, { kind: "rep" }>,
  states: State[],
  next: number,
  push: (st: State) => number,
): number {
  // A repeat of nothing is nothing. MAX_STATES cannot stop nested ones: they add no state, yet each multiplies the work.
  if (pushesNothing(node)) return next;
  let cur = next;
  if (node.max === null) {
    const loop = push({ kind: "split", a: -1, b: next });
    const body = compileNode(node.inner, states, loop);
    const slot = states[loop];
    if (slot?.kind === "split") slot.a = body;
    cur = loop;
  } else {
    for (let k = node.min; k < node.max; k++) {
      const body = compileNode(node.inner, states, cur);
      cur = push({ kind: "split", a: body, b: cur });
    }
  }
  for (let k = 0; k < node.min; k++) cur = compileNode(node.inner, states, cur);
  return cur;
}

function assertHolds(kind: AssertKind, text: string, pos: number): boolean {
  switch (kind) {
    case "start": return pos === 0;
    case "end": return pos === text.length;
    case "wb": return isWordChar(text[pos - 1]) !== isWordChar(text[pos]);
    case "nwb": return isWordChar(text[pos - 1]) === isWordChar(text[pos]);
  }
}

export interface RegexBudget {
  remaining: number;
}

interface RunCtx {
  states: readonly State[];
  visited: Uint32Array;
  stack: number[];
  text: string;
  gen: number;
  budget?: RegexBudget;
}

function addClosure(ctx: RunCtx, out: number[], idx: number, pos: number): void {
  const { stack, budget } = ctx;
  stack.length = 0;
  stack.push(idx);
  while (stack.length > 0) {
    if (budget && --budget.remaining < 0) return;
    const cur = stack.pop();
    if (cur === undefined || ctx.visited[cur] === ctx.gen) continue;
    ctx.visited[cur] = ctx.gen;
    const st = ctx.states[cur];
    if (!st) continue;
    if (st.kind === "split") stack.push(st.b, st.a);
    else if (st.kind === "assert") {
      if (assertHolds(st.test, ctx.text, pos)) stack.push(st.next);
    } else out.push(cur);
  }
}

function stepStates(ctx: RunCtx, curr: readonly number[], next: number[], ch: string, pos: number): boolean {
  const { states, budget } = ctx;
  next.length = 0;
  for (const idx of curr) {
    if (budget && --budget.remaining < 0) return false;
    const st = states[idx];
    if (st?.kind === "match" && st.pred(ch)) addClosure(ctx, next, st.next, pos);
  }
  return true;
}

export interface SafeRegex {
  test(input: string, budget?: RegexBudget): boolean;
}

export function compileSafeRegex(pattern: string): SafeRegex | null {
  if (pattern.length > MAX_PATTERN) return null;
  const states: State[] = [{ kind: "accept" }];
  let start: number;
  try {
    start = compileNode(new Parser(pattern).parse(), states, 0);
  } catch {
    return null;
  }
  const visited = new Uint32Array(states.length);
  const stack: number[] = [];
  let gen = 0;
  return {
    test(input: string, budget?: RegexBudget): boolean {
      if (budget && budget.remaining <= 0) return false;
      const lower = normalizeText(input);
      if (gen + lower.length + 2 >= 0xffff_ffff) [gen] = [0, visited.fill(0)];
      const ctx: RunCtx = { states, visited, stack, text: lower, gen: ++gen, ...(budget ? { budget } : {}) };
      let curr: number[] = [];
      let next: number[] = [];
      for (let pos = 0; pos <= lower.length; pos++) {
        if (budget && --budget.remaining < 0) return false;
        addClosure(ctx, curr, start, pos);
        if (curr.includes(0)) return true;
        const ch = lower[pos];
        if (ch === undefined) break;
        ctx.gen = ++gen;
        if (!stepStates(ctx, curr, next, ch, pos + 1)) return false;
        [curr, next] = [next, curr];
      }
      return false;
    },
  };
}
