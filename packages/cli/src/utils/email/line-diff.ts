/** A unified diff of two texts by line, for showing what a rewrite changes. */

const CONTEXT = 3;

type Sign = " " | "-" | "+";
type Edit = { sign: Sign; line: string };

/** Myers' shortest edit script from `a` to `b`. */
function editScript(a: string[], b: string[]): Edit[] {
  const max = a.length + b.length;
  // `v[k + max]` is the furthest x reached on diagonal k. One copy per depth,
  // of only the diagonals that depth can touch, to walk back through.
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let depth = 0;
  search: for (; depth <= max; depth++) {
    trace.push(v.slice(max - depth, max + depth + 1));
    for (let k = -depth; k <= depth; k += 2) {
      const down =
        k === -depth || (k !== depth && v[max + k - 1] < v[max + k + 1]);
      let x = down ? v[max + k + 1] : v[max + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) {
        x++;
      }
      v[max + k] = x;
      if (x >= a.length && x - k >= b.length) {
        break search;
      }
    }
  }

  const edits: Edit[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = depth; d > 0; d--) {
    const before = trace[d];
    const at = (k: number) => before[k + d];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const fromK = down ? k + 1 : k - 1;
    const fromX = at(fromK);
    const fromY = fromX - fromK;
    while (x > fromX && y > fromY && a[x - 1] === b[y - 1]) {
      edits.push({ sign: " ", line: a[--x] });
      y--;
    }
    edits.push(
      down ? { sign: "+", line: b[--y] } : { sign: "-", line: a[--x] }
    );
  }
  while (x > 0 && y > 0) {
    edits.push({ sign: " ", line: a[--x] });
    y--;
  }
  return edits.reverse();
}

/** `@@` hunks with three lines of context. Empty when the texts are equal. */
export function lineDiff(before: string, after: string): string[] {
  const edits = editScript(before.split("\n"), after.split("\n"));
  const out: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let at = 0;
  const advance = ({ sign }: Edit) => {
    oldLine += sign === "+" ? 0 : 1;
    newLine += sign === "-" ? 0 : 1;
  };
  for (;;) {
    const change = edits.findIndex((e, i) => i >= at && e.sign !== " ");
    if (change === -1) {
      return out;
    }
    const start = Math.max(at, change - CONTEXT);
    // Changes closer than two contexts share a hunk.
    let last = change;
    for (let i = change; i < edits.length && i - last <= 2 * CONTEXT; i++) {
      if (edits[i].sign !== " ") {
        last = i;
      }
    }
    const end = Math.min(edits.length, last + CONTEXT + 1);
    for (; at < start; at++) {
      advance(edits[at]);
    }
    const hunk = edits.slice(start, end);
    const oldCount = hunk.filter((e) => e.sign !== "+").length;
    const newCount = hunk.filter((e) => e.sign !== "-").length;
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
    for (; at < end; at++) {
      advance(edits[at]);
      out.push(`${edits[at].sign}${edits[at].line.replace(/\r$/, "")}`);
    }
  }
}
