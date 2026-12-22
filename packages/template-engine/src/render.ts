import type * as t from "@babel/types";
import { render as renderEmail } from "@react-email/render";
import type { ReactElement } from "react";
import {
  bindPattern,
  execBlock,
  issueMessage,
  Runtime,
  renderNode,
  Scope,
} from "./interpreter";
import { type ParsedEntry, parseEntry } from "./parse";
import type { Issue, ModuleSet } from "./types";
import {
  BudgetExceeded,
  LIMITS,
  nullObject,
  PROPS,
  symbolicInfo,
  symbolicValue,
  toDomain,
} from "./values";
import { propsMembers } from "./variable-schema";
import { verifyHtml } from "./verify";

export type RenderOptions = {
  /**
   * Props to render with (test data). Omit to render with placeholder props:
   * every prop read returns `{{name}}`, as the CLI's push does.
   */
  props?: Record<string, unknown>;
  /**
   * Put each entry node's id (`parse`'s) on the element it renders, as
   * `data-node-id`, for the editor's canvas. Render only: `compile` never
   * sets it, and `verifyHtml` refuses the attribute in compiled HTML.
   */
  nodeIds?: boolean;
};

/** `render`'s options, plus `compile`'s symbolic mode, which `render` never sets. */
type EvaluateOptions = RenderOptions & { symbolic?: boolean };

export type RenderResult = {
  html: string;
  text: string;
  /** Props the template read, in first-read order (React/JS internals excluded). */
  variables: string[];
  issues: Issue[];
};

// Props read by React internals or the JS runtime, not template variables
// (same list as the CLI's push.ts INTERNAL_PROPS).
export const INTERNAL_PROPS = new Set([
  "$$typeof",
  "_owner",
  "_store",
  "_self",
  "_source",
  "key",
  "ref",
  "children",
  "type",
  "props",
  "__esModule",
  "default",
  "toString",
  "valueOf",
  "toJSON",
  "then",
  "constructor",
  "prototype",
  "__proto__",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "nodeType",
  "tagName",
]);

/** A prop name worth reporting as a variable; longer names and later ones past the cap are counted, not kept. */
const VARIABLE_NAME = /^[A-Za-z_$][\w$.]*$/;

/** Symbolic mode's side of the props Proxy. */
type SymbolicProps = {
  /** The members of the entry's `Props` type. */
  members: ReturnType<typeof propsMembers>;
  /** One value per name kept in `accessed`. */
  vars: Map<string, object>;
};

function trackingProps(
  accessed: Set<string>,
  provided: Record<string, unknown> | undefined,
  dropped: { count: number },
  symbolic: SymbolicProps | null
): Record<string, unknown> {
  // Test data enters the closed value domain (values.ts) once, here.
  const data =
    provided === undefined
      ? undefined
      : (toDomain(provided) as Record<string, unknown>);
  const proxy = new Proxy(nullObject(), {
    get: (_target, prop) => {
      if (typeof prop === "symbol") {
        return;
      }
      const name = String(prop);
      if (!accessed.has(name)) {
        if (
          name.length <= LIMITS.variableName &&
          accessed.size < LIMITS.variables &&
          VARIABLE_NAME.test(name)
        ) {
          accessed.add(name);
        } else if (/^[a-zA-Z]/.test(name)) {
          dropped.count += 1;
        }
      }
      if (symbolic !== null) {
        let v = symbolic.vars.get(name);
        if (v === undefined) {
          const member = symbolic.members?.get(name);
          v = symbolicValue({
            kind: "var",
            name,
            mayBeNumber: member?.mayBeNumber === true,
            mayBeBoolean: member?.mayBeBoolean === true,
            isString: member?.type === "string",
            shown: false,
            readForMember: false,
          });
          // The names kept in `accessed` are bounded; the others aren't.
          if (accessed.has(name)) {
            symbolic.vars.set(name, v);
          }
        }
        return v;
      }
      if (data === undefined) {
        return `{{${name}}}`;
      }
      return Object.hasOwn(data, name) ? data[name] : undefined;
    },
  });
  PROPS.add(proxy);
  return proxy;
}

export type Evaluated = {
  parsed: ParsedEntry;
  runtime: Runtime;
  element: unknown;
  accessed: Set<string>;
  /** Prop names read but not kept: too long, or past `LIMITS.variables`. */
  dropped: { count: number };
  moduleScope: Scope | null;
};

/** Interpret the entry component into a React element. Never throws for template problems. */
export function evaluate(
  moduleSet: ModuleSet,
  options: EvaluateOptions,
  parsed: ParsedEntry = parseEntry(moduleSet)
): Evaluated {
  const runtime = new Runtime(
    moduleSet.files,
    parsed.closure.files,
    options.nodeIds === true,
    // Test data wins: with props given, every read has a value.
    options.symbolic === true && options.props === undefined
  );
  runtime.issues.push(...parsed.issues);
  const accessed = new Set<string>();
  const symbolic: SymbolicProps | null = runtime.symbolic
    ? { members: propsMembers(parsed), vars: new Map() }
    : null;
  const dropped = { count: 0 };
  const result: Evaluated = {
    parsed,
    runtime,
    element: null,
    accessed,
    dropped,
    moduleScope: null,
  };
  if (!(parsed.root && parsed.component)) {
    return result;
  }
  try {
    const moduleScope = runtime.module(moduleSet.entry).scope;
    result.moduleScope = moduleScope;
    const fnScope = new Scope(moduleScope);
    const props = trackingProps(accessed, options.props, dropped, symbolic);
    parsed.params.forEach((p, i) => {
      bindPattern(runtime, p as t.Node, i === 0 ? props : undefined, fnScope);
    });
    for (const st of parsed.preamble) {
      try {
        execBlock(runtime, [st], fnScope);
      } catch (err) {
        const message = issueMessage(err);
        if (message === null) {
          throw err;
        }
        runtime.issues.push({ at: "preamble", message });
      }
    }
    result.element = renderNode(runtime, parsed.root, fnScope);
  } catch (err) {
    const message =
      err instanceof BudgetExceeded
        ? err.message
        : (issueMessage(err) ?? `render failed: ${String(err)}`);
    runtime.issues.push({ at: "root", message });
  }
  for (const [name, v] of symbolic?.vars ?? []) {
    const s = symbolicInfo(v);
    if (s?.kind === "var" && s.readForMember && !s.shown) {
      accessed.delete(name);
    }
  }
  return result;
}

export function templateVariables(accessed: Iterable<string>): string[] {
  return [...accessed].filter(
    (p) => !INTERNAL_PROPS.has(p) && /^[a-zA-Z]/.test(p)
  );
}

/**
 * Render a template to HTML and plain text with the safe interpreter: no
 * eval, no Function constructor, no dynamic import. Unknown constructs render
 * as nothing and are listed in `issues`; this function does not throw for
 * template problems (a syntax error is reported as an issue too).
 */
export async function render(
  moduleSet: ModuleSet,
  options: RenderOptions = {}
): Promise<RenderResult> {
  let ev: Evaluated;
  try {
    ev = evaluate(moduleSet, {
      props: options.props,
      nodeIds: options.nodeIds,
    });
  } catch (err) {
    return {
      html: "",
      text: "",
      variables: [],
      issues: [
        {
          at: "module",
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }
  return renderEvaluated(ev);
}

export async function renderEvaluated(ev: Evaluated): Promise<RenderResult> {
  const issues = ev.runtime.issues;
  if (ev.dropped.count > 0) {
    issues.push({
      at: "root",
      message: `the template reads ${ev.dropped.count} props past the variable limits (${LIMITS.variables} names of up to ${LIMITS.variableName} characters)`,
    });
  }
  if (ev.element === null || ev.element === undefined) {
    return {
      html: "",
      text: "",
      variables: templateVariables(ev.accessed),
      issues,
    };
  }
  if (symbolicInfo(ev.element) !== undefined) {
    issues.push({ at: "root", message: "a conditional at the template root" });
    return {
      html: "",
      text: "",
      variables: templateVariables(ev.accessed),
      issues,
    };
  }
  try {
    const element = ev.element as ReactElement;
    const html = await renderEmail(element);
    // The backstop behind the prop allowlist: the finished HTML is checked on
    // an HTML5 parser, and refused (never rewritten) on any finding.
    // With node ids, only the entry's own ids may appear.
    const problems = verifyHtml(html, {
      stage: "source",
      nodeIds: ev.runtime.nodeIds ? new Set(ev.parsed.nodes.keys()) : undefined,
    });
    if (problems.length > 0) {
      issues.push(...problems);
      return {
        html: "",
        text: "",
        variables: templateVariables(ev.accessed),
        issues,
      };
    }
    const text = await renderEmail(element, { plainText: true });
    return { html, text, variables: templateVariables(ev.accessed), issues };
  } catch (err) {
    issues.push({
      at: "root",
      message: `React render failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return {
      html: "",
      text: "",
      variables: templateVariables(ev.accessed),
      issues,
    };
  }
}
