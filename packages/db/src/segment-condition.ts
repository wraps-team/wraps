// Segment condition validation — shared by the dashboard server actions and
// the public API, so a caller-authored condition is validated identically no
// matter which surface accepted it.

import type {
  FilterCondition,
  FilterOperator,
  SegmentFilter,
} from "./schema/segments";

// Partition filters carry { buckets, index } rather than a scalar value.
export const MAX_BUCKETS = 1000;

export function validateBucketValue(value: unknown): string | null {
  if (typeof value !== "object" || value === null) {
    return "Partition count and number are required";
  }
  const { buckets, index } = value as Record<string, unknown>;
  if (!Number.isInteger(buckets) || (buckets as number) < 2) {
    return "Partition count must be a whole number of at least 2";
  }
  if ((buckets as number) > MAX_BUCKETS) {
    return `Partition count cannot exceed ${MAX_BUCKETS}`;
  }
  // 1-based: "partition 1 of 6" through "partition 6 of 6".
  if (!Number.isInteger(index) || (index as number) < 1) {
    return "Partition number must be a whole number of at least 1";
  }
  if ((index as number) > (buckets as number)) {
    return `Partition number must be between 1 and ${buckets as number}`;
  }
  return null;
}

// Operators that carry no value of their own.
const VALUELESS_OPERATORS = new Set<FilterOperator>([
  "exists",
  "notExists",
  "triggered",
  "notTriggered",
]);

const EVENT_OPERATORS = new Set<FilterOperator>([
  "triggered",
  "notTriggered",
  "triggeredWithin",
]);

const LIST_OPERATORS = new Set<FilterOperator>(["inList", "notInList"]);

// The event name lives in the field, not the value.
function validateEventName(field: string): string | null {
  const eventName = field.startsWith("event.")
    ? field.slice("event.".length)
    : field;
  return eventName.trim() && eventName !== "event"
    ? null
    : "Event name is required";
}

// List operators bind their value as an array param. A scalar compiles to SQL
// Postgres refuses to run, so catch it here rather than at send time.
function validateListValue(value: unknown): string | null {
  return Array.isArray(value) && value.length > 0
    ? null
    : "Select one or more values for this filter";
}

function validateFilter(filter: SegmentFilter): string | null {
  if (!filter.field) {
    return "Filter field is required";
  }
  if (!filter.operator) {
    return "Filter operator is required";
  }

  // A malformed partition filter compiles to no SQL and would silently widen
  // the segment to every contact, so reject it before it can be saved.
  if (filter.operator === "inBucket") {
    return validateBucketValue(filter.value);
  }

  if (EVENT_OPERATORS.has(filter.operator)) {
    const nameError = validateEventName(filter.field);
    if (nameError) {
      return nameError;
    }
  }

  if (LIST_OPERATORS.has(filter.operator)) {
    return validateListValue(filter.value);
  }

  if (
    !VALUELESS_OPERATORS.has(filter.operator) &&
    (filter.value === undefined || filter.value === "")
  ) {
    return "Filter value is required";
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Validate a filter condition
export function validateCondition(condition: FilterCondition): string | null {
  // The API takes the condition as untyped JSON, so a wrong shape must come
  // back as a message, not a TypeError (which surfaced as a 500).
  if (!isRecord(condition)) {
    return "Condition must be an object with logic and groups";
  }
  if (!Array.isArray(condition.groups) || condition.groups.length === 0) {
    return "At least one filter group is required";
  }

  for (const group of condition.groups) {
    if (
      !(isRecord(group) && Array.isArray(group.filters)) ||
      group.filters.length === 0
    ) {
      return "Each group must have at least one filter";
    }

    for (const filter of group.filters) {
      if (!isRecord(filter)) {
        return "Each filter must be an object with field, operator and value";
      }
      const filterError = validateFilter(filter);
      if (filterError) {
        return filterError;
      }
    }

    // Recursively validate nested conditions
    if (group.nested) {
      const nestedError = validateCondition(group.nested);
      if (nestedError) {
        return nestedError;
      }
    }
  }

  return null;
}

export type TopicFilter = {
  operator: "hasTopic" | "notHasTopic";
  /** A string in a well-formed filter; the API takes a condition untyped. */
  topicId: unknown;
};

/** Every topic filter of a condition that passed `validateCondition`, nested groups included. */
export function listTopicFilters(condition: FilterCondition): TopicFilter[] {
  return condition.groups.flatMap((group) => [
    ...group.filters.flatMap(({ field, operator, value }) =>
      field === "topics" &&
      (operator === "hasTopic" || operator === "notHasTopic")
        ? [{ operator, topicId: value }]
        : []
    ),
    ...(group.nested ? listTopicFilters(group.nested) : []),
  ]);
}
