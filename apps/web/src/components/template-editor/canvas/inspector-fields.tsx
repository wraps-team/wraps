// The inspector's inputs. Each commits on its own: on blur or Enter, or when a
// value is picked.

import type { StyleRead } from "@wraps/template-engine/style-read";
import { Input } from "@wraps/ui/components/ui/input";
import { Label } from "@wraps/ui/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@wraps/ui/components/ui/select";
import { Textarea } from "@wraps/ui/components/ui/textarea";
import {
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

/** A field's commit handler; resolving true means the edit was applied. */
export type CommitHandler = (next: string) => Promise<boolean> | boolean;

/**
 * What to write for the text typed into a field, or null when it can't be
 * written and the field should show the tree's value again.
 */
type Normalise = (typed: string) => string | null;

const IN_CODE = "Set in code";
const HEX6 = /^#[0-9a-fA-F]{6}$/;
const BARE_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;
const WITH_UNIT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|%|em|rem)$/;

/** A typed length as CSS; a bare number is pixels unless the property is unitless. */
function lengthValue(typed: string, unitless: boolean): string | null {
  if (typed === "auto" || WITH_UNIT.test(typed)) {
    return typed;
  }
  if (BARE_NUMBER.test(typed)) {
    return unitless ? typed : `${typed}px`;
  }
  return null;
}

const isFocused = (el: Element) => el === el.ownerDocument.activeElement;

/** Puts the tree's value in an input, as what it now shows. */
function fill(
  el: HTMLInputElement | HTMLTextAreaElement,
  shown: MutableRefObject<string>,
  value: string
) {
  el.value = value;
  // Read back: the input can rewrite what it is given (line breaks).
  shown.current = el.value;
}

/**
 * A field's commit, shared by the text inputs. `shown` is the text the field
 * last showed or committed: while the input still holds it the field is
 * untouched, sends nothing and takes the tree's new value even with focus.
 * Typed text is sent when it differs from the last value asked for while that
 * is in flight, else from the tree's (Enter then blur sends one edit, not
 * two). When the latest edit isn't applied (refused, dropped or failed) it
 * can be committed again (blur commits it), and the tree's value comes back
 * once the field is unfocused.
 */
function useCommitField<E extends HTMLInputElement | HTMLTextAreaElement>(
  value: string,
  onCommit: CommitHandler,
  normalise?: Normalise
) {
  const ref = useRef<E>(null);
  const shown = useRef(value);
  const tree = useRef(value);
  tree.current = value;
  /** The latest edit sent, until it settles. */
  const inFlight = useRef<{ value: string } | null>(null);
  const showTree = () => {
    const el = ref.current;
    if (el && !isFocused(el)) {
      fill(el, shown, tree.current);
    }
  };
  useEffect(() => {
    const el = ref.current;
    if (el && (!isFocused(el) || el.value === shown.current)) {
      fill(el, shown, value);
    }
  }, [value]);
  const send = async (next: string) => {
    const request = { value: next };
    inFlight.current = request;
    const applied = await onCommit(next);
    // A newer edit was sent since: this one says nothing about the field.
    if (inFlight.current !== request) {
      return;
    }
    inFlight.current = null;
    if (!applied) {
      shown.current = tree.current;
    }
    // Applied or not: what applied may not change the tree's value.
    showTree();
  };
  const commit = (typed: string) => {
    // Untouched: compared as written, before anything normalises it.
    if (typed === shown.current) {
      if (!inFlight.current) {
        showTree();
      }
      return;
    }
    shown.current = typed;
    const next = normalise ? normalise(typed) : typed;
    const asked = inFlight.current?.value ?? tree.current;
    if (next === null || next === asked) {
      // Already asked for and still in flight: the typing stays until it lands.
      if (next === null || !inFlight.current) {
        showTree();
      }
      return;
    }
    send(next);
  };
  return { ref, commit };
}

/**
 * The value a picker shows: the one asked for until its edit settles, then
 * the tree's. Asking for what is shown sends nothing.
 */
export function useRequested<T extends string>(
  value: T,
  onCommit: (next: T) => Promise<boolean> | boolean
) {
  const [requested, setRequested] = useState<{ value: T } | null>(null);
  const shown = requested ? requested.value : value;
  const request = async (next: T) => {
    if (next === shown) {
      return;
    }
    const mine = { value: next };
    setRequested(mine);
    await onCommit(next);
    setRequested((current) => (current === mine ? null : current));
  };
  return [shown, request] as const;
}

export function Hint({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p className="text-muted-foreground text-xs" id={id}>
      {children}
    </p>
  );
}

/** A textarea that commits on blur or Enter; Shift+Enter adds a newline. */
export function TextField({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit: CommitHandler;
}) {
  const id = useId();
  const { ref, commit } = useCommitField<HTMLTextAreaElement>(value, onCommit);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit(e.currentTarget.value);
    }
  };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea
        defaultValue={value}
        id={id}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        ref={ref}
        rows={3}
      />
    </div>
  );
}

/** An input that commits on blur or Enter, when its value changed. */
export function CommitInput({
  label,
  value,
  placeholder,
  hint,
  disabled,
  normalise,
  onCommit,
}: {
  label: string;
  value: string;
  placeholder?: string;
  /** Why the field is disabled. */
  hint?: string;
  disabled?: boolean;
  normalise?: Normalise;
  onCommit: CommitHandler;
}) {
  const id = useId();
  const field = useCommitField<HTMLInputElement>(value, onCommit, (typed) =>
    normalise ? normalise(typed.trim()) : typed.trim()
  );
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="h-8"
        defaultValue={value}
        disabled={disabled}
        id={id}
        onBlur={(e) => field.commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            field.commit(e.currentTarget.value);
          }
        }}
        placeholder={placeholder}
        ref={field.ref}
      />
      {hint ? <Hint id={`${id}-hint`}>{hint}</Hint> : null}
    </div>
  );
}

/** What an empty field shows for a style that has no value of its own to show. */
function placeholderOf(read: StyleRead): string {
  switch (read.kind) {
    case "value":
      return read.value;
    case "token":
      return read.token;
    case "code":
      return IN_CODE;
    default:
      return "Not set";
  }
}

/**
 * A style that takes a length, shown as written. A named Tailwind token
 * (`p-4`) has no value here, so it is the placeholder; a style written as code
 * can't be written at all. An empty field sends nothing: there is no op that
 * unsets a style.
 */
export function LengthField({
  label,
  read,
  fallback,
  unitless = false,
  onCommit,
}: {
  label: string;
  read: StyleRead;
  /** What applies while this style is unset (a side's shorthand). */
  fallback?: StyleRead;
  /** A bare number is a multiplier, not pixels (line height). */
  unitless?: boolean;
  onCommit: CommitHandler;
}) {
  const code = read.kind === "code";
  const shown = read.kind === "unset" && fallback ? fallback : read;
  return (
    <CommitInput
      disabled={code}
      hint={code ? IN_CODE : undefined}
      label={label}
      normalise={(typed) => lengthValue(typed, unitless)}
      onCommit={onCommit}
      placeholder={code ? undefined : placeholderOf(shown)}
      value={read.kind === "value" ? read.value : ""}
    />
  );
}

const WEIGHTS = [
  { value: "400", label: "Regular" },
  { value: "500", label: "Medium" },
  { value: "600", label: "Semibold" },
  { value: "700", label: "Bold" },
];

/**
 * The font weight. A weight it doesn't list, or a named token, is the
 * placeholder: the select shows nothing for a value none of its items has.
 */
export function WeightSelect({
  read,
  onCommit,
}: {
  read: StyleRead;
  onCommit: CommitHandler;
}) {
  const id = useId();
  const [value, request] = useRequested(
    read.kind === "value" ? read.value : "",
    onCommit
  );
  const listed = WEIGHTS.some((w) => w.value === value);
  const code = read.kind === "code";
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} id={`${id}-label`}>
        Weight
      </Label>
      <Select
        disabled={code}
        onValueChange={request}
        value={listed ? value : ""}
      >
        <SelectTrigger
          aria-describedby={code ? `${id}-hint` : undefined}
          aria-labelledby={`${id}-label`}
          className="w-full"
          disabled={code}
          id={id}
          size="sm"
        >
          <SelectValue placeholder={code ? "Not set" : placeholderOf(read)} />
        </SelectTrigger>
        <SelectContent>
          {WEIGHTS.map((w) => (
            <SelectItem key={w.value} value={w.value}>
              {w.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {code ? <Hint id={`${id}-hint`}>{IN_CODE}</Hint> : null}
    </div>
  );
}

/**
 * A colour input that commits on the native `change` event (the picker
 * closing), not on every `input` while the person drags. A native colour
 * input always holds a colour, so an unset one is dimmed and labelled
 * "Not set" (or the named Tailwind token) rather than claiming black.
 */
export function ColorField({
  label,
  read,
  onCommit,
}: {
  label: string;
  read: StyleRead;
  onCommit: CommitHandler;
}) {
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  const latest = useRef(onCommit);
  latest.current = onCommit;
  const value = read.kind === "value" ? read.value : "";
  const set = HEX6.test(value);
  /** What the swatch holds when nothing is being picked. */
  const swatch = useRef("#000000");
  swatch.current = set ? value : "#000000";
  const picks = useRef(0);
  useEffect(() => {
    const el = ref.current;
    const onChange = async () => {
      if (!el) {
        return;
      }
      picks.current += 1;
      const pick = picks.current;
      // A pick that isn't applied must not stay in the swatch.
      if (!(await latest.current(el.value)) && pick === picks.current) {
        el.value = swatch.current;
      }
    };
    el?.addEventListener("change", onChange);
    return () => el?.removeEventListener("change", onChange);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el && set) {
      el.value = value;
    }
  }, [set, value]);
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input
          aria-describedby={`${id}-value`}
          className={`block h-8 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-1 ${set ? "" : "opacity-40"}`}
          defaultValue={set ? value : "#000000"}
          disabled={read.kind === "code"}
          id={id}
          ref={ref}
          type="color"
        />
        <span
          className="truncate font-mono text-muted-foreground text-xs"
          id={`${id}-value`}
        >
          {placeholderOf(read)}
        </span>
      </div>
    </div>
  );
}
