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
  type ReactNode,
  useEffect,
  useId,
  useRef,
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

/**
 * A field's commit, shared by the text inputs. It skips a value equal to the
 * last one applied or read from the tree, or the one in flight (Enter then
 * blur sends one edit, not two), and shows the tree's value again unless the
 * field has focus. A value that isn't applied (refused, dropped or failed)
 * can be committed again (blur commits it), and the tree's value comes back
 * once a commit fails with the field unfocused.
 */
function useCommitField<E extends HTMLInputElement | HTMLTextAreaElement>(
  value: string,
  onCommit: CommitHandler,
  normalise?: Normalise
) {
  const ref = useRef<E>(null);
  const last = useRef(value);
  const inFlight = useRef<string | null>(null);
  const tree = useRef(value);
  tree.current = value;
  const showTree = () => {
    const el = ref.current;
    if (el && el !== el.ownerDocument.activeElement) {
      el.value = tree.current;
    }
  };
  useEffect(() => {
    last.current = value;
    const el = ref.current;
    if (el && el !== el.ownerDocument.activeElement) {
      el.value = value;
    }
  }, [value]);
  const commit = async (typed: string) => {
    // Left as written: compared before normalising, which would change it.
    if (typed === last.current) {
      return;
    }
    const next = normalise ? normalise(typed) : typed;
    if (next === null || next === last.current) {
      showTree();
      return;
    }
    if (next === inFlight.current) {
      return;
    }
    inFlight.current = next;
    const applied = await onCommit(next);
    if (inFlight.current === next) {
      inFlight.current = null;
    }
    if (applied) {
      last.current = next;
    } else {
      showTree();
    }
  };
  return { ref, commit };
}

function Hint({ id, children }: { id?: string; children: ReactNode }) {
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
  const field = useCommitField<HTMLInputElement>(value, onCommit, normalise);
  const commit = (next: string) => field.commit(next.trim());
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="h-8"
        defaultValue={value}
        disabled={disabled}
        id={id}
        onBlur={(e) => commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(e.currentTarget.value);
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
  const listed =
    read.kind === "value" && WEIGHTS.some((w) => w.value === read.value);
  const code = read.kind === "code";
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} id={`${id}-label`}>
        Weight
      </Label>
      <Select
        disabled={code}
        onValueChange={onCommit}
        value={listed ? read.value : ""}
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
  useEffect(() => {
    const el = ref.current;
    const onChange = () => {
      if (el) {
        latest.current(el.value);
      }
    };
    el?.addEventListener("change", onChange);
    return () => el?.removeEventListener("change", onChange);
  }, []);
  const value = read.kind === "value" ? read.value : "";
  const set = HEX6.test(value);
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
          className={`block h-8 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-1 ${set ? "" : "opacity-40"}`}
          defaultValue={set ? value : "#000000"}
          disabled={read.kind === "code"}
          id={id}
          ref={ref}
          type="color"
        />
        <span className="truncate font-mono text-muted-foreground text-xs">
          {placeholderOf(read)}
        </span>
      </div>
    </div>
  );
}
