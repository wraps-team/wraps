// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// Symbolic mode's emitter: how a template variable (values.ts
// `SymbolicInfo`) becomes the text React receives. `build()` in
// interpreter.ts calls it for HTML tags and React Email components; a
// template's own components receive the values themselves.
import {
  isRecord,
  nullObject,
  symbolicInfo,
  Unsupported,
  varText,
} from "./values";

/** What the emitter needs from the runtime: work accounting. */
export type Work = { tick(): void; charge(units: number): void };

function text(rt: Work, s: string): string {
  rt.charge(s.length);
  return s;
}

function checkDepth(depth: number): void {
  if (depth > 32) {
    throw new Unsupported("value nested too deeply");
  }
}

/** An element's children with every symbolic value written out, as a new array. */
export function lowerChildren(rt: Work, kids: unknown[], depth = 0): unknown[] {
  checkDepth(depth);
  const out: unknown[] = [];
  for (let i = 0; i < kids.length; i++) {
    rt.tick();
    const v = kids[i];
    const s = symbolicInfo(v);
    if (s !== undefined) {
      out.push(text(rt, varText(s)));
    } else if (Array.isArray(v)) {
      out.push(lowerChildren(rt, v, depth + 1));
    } else {
      out.push(v);
    }
  }
  return out;
}

/**
 * A prop's value with every symbolic value written out. A record or array
 * is copied, never changed: several elements may share it.
 */
export function lowerProp(rt: Work, value: unknown, depth = 0): unknown {
  rt.tick();
  checkDepth(depth);
  const s = symbolicInfo(value);
  if (s !== undefined) {
    return text(rt, varText(s));
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(lowerProp(rt, value[i], depth + 1));
    }
    return out;
  }
  if (isRecord(value)) {
    const out = nullObject();
    for (const k of Object.keys(value)) {
      out[k] = lowerProp(rt, value[k], depth + 1);
    }
    return out;
  }
  return value;
}
