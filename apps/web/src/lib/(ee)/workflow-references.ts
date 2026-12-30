import type { TriggerConfig, WorkflowStep } from "@wraps/db";

/** The fields of a trigger, step or cascade channel that hold a row's id. */
const REFERENCE_FIELDS = {
  templateId: "template",
  topicId: "topic",
  segmentId: "segment",
} as const;

type ReferenceField = keyof typeof REFERENCE_FIELDS;
type WorkflowReferenceKind = (typeof REFERENCE_FIELDS)[ReferenceField];
type ReferenceHolder = { [field in ReferenceField]?: string };

const FIELDS = Object.entries(REFERENCE_FIELDS) as [
  ReferenceField,
  WorkflowReferenceKind,
][];

/** The ids a workflow definition holds, by kind. */
export function collectWorkflowReferences(
  steps: WorkflowStep[] | null | undefined,
  triggerConfig?: TriggerConfig | null
): Record<WorkflowReferenceKind, Set<string>> {
  const found = {
    template: new Set<string>(),
    topic: new Set<string>(),
    segment: new Set<string>(),
  };
  const holders = [
    triggerConfig ?? {},
    ...(steps ?? []).flatMap((step) => [
      step.config,
      ...(step.cascadeChannels ?? []),
    ]),
  ] as ReferenceHolder[];
  for (const holder of holders) {
    for (const [field, kind] of FIELDS) {
      const id = holder[field];
      if (id) {
        found[kind].add(id);
      }
    }
  }
  return found;
}

/**
 * Empty every id in `steps` that is neither in `known` nor already in
 * `current`, so the builder asks for a pick. AI-made steps can name a row that
 * doesn't exist. A kind missing from `known` (its list hasn't loaded) is left
 * alone.
 */
export function blankUnknownReferences(
  steps: WorkflowStep[],
  known: { [kind in WorkflowReferenceKind]?: { id: string }[] },
  current: WorkflowStep[]
): WorkflowStep[] {
  const kept = collectWorkflowReferences(current);
  const blank = <T extends object>(holder: T): T => {
    const next: T & ReferenceHolder = { ...holder };
    for (const [field, kind] of FIELDS) {
      const id = next[field];
      const list = known[kind];
      if (
        id &&
        list &&
        !kept[kind].has(id) &&
        !list.some((row) => row.id === id)
      ) {
        Object.assign(next, { [field]: "" });
      }
    }
    return next;
  };
  return steps.map((step) => ({
    ...step,
    config: blank(step.config),
    ...(step.cascadeChannels && {
      cascadeChannels: step.cascadeChannels.map(blank),
    }),
  }));
}
