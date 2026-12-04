// Snapshots the intrinsic prototypes and, after every test, restores and
// reports any change, so a hostile case that got through can't poison the
// rest of the worker (087 review 1).
import { afterEach, beforeAll } from "vitest";

const PROTOS = [
  ["Array.prototype", Array.prototype],
  ["Object.prototype", Object.prototype],
  ["String.prototype", String.prototype],
  ["Function.prototype", Function.prototype],
  ["Number.prototype", Number.prototype],
] as const;

type Snapshot = Map<string | symbol, PropertyDescriptor>;

function snapshot(proto: object): Snapshot {
  const out: Snapshot = new Map();
  for (const key of Reflect.ownKeys(proto)) {
    out.set(
      key,
      Object.getOwnPropertyDescriptor(proto, key) as PropertyDescriptor
    );
  }
  return out;
}

export function guardIntrinsics(): void {
  const snapshots = new Map<string, Snapshot>();
  beforeAll(() => {
    for (const [name, proto] of PROTOS) {
      snapshots.set(name, snapshot(proto));
    }
  });
  afterEach(() => {
    const changed: string[] = [];
    for (const [name, proto] of PROTOS) {
      const before = snapshots.get(name) as Snapshot;
      for (const key of Reflect.ownKeys(proto)) {
        const was = before.get(key);
        const now = Object.getOwnPropertyDescriptor(
          proto,
          key
        ) as PropertyDescriptor;
        if (!was) {
          changed.push(`${name}.${String(key)} added`);
          Reflect.deleteProperty(proto, key);
        } else if (
          was.value !== now.value ||
          was.get !== now.get ||
          was.set !== now.set
        ) {
          changed.push(`${name}.${String(key)} changed`);
          Object.defineProperty(proto, key, was);
        }
      }
      for (const [key, was] of before) {
        if (!Object.hasOwn(proto, key)) {
          changed.push(`${name}.${String(key)} deleted`);
          Object.defineProperty(proto, key, was);
        }
      }
    }
    if (changed.length > 0) {
      throw new Error(`a template changed an intrinsic: ${changed.join(", ")}`);
    }
  });
}
