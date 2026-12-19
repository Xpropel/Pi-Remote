/**
 * Declarative tool render config table: a single table controls how each tool appears in the transcript.
 * The renderer (ToolCard in faces.tsx) and display-field producer (transcript.ts) dispatch via lookup instead of per-tool branches.
 * Adding a tool = adding a row; unmapped tools fall back by category, then DEFAULT_TOOL_RENDER_CONFIG, so nothing ever renders blank.
 *
 * Field semantics:
 *   form          Shape: one-line compact card (header is the whole card, collapsed by default) /
 *                 collapsible standard collapsible card / plan checklist block /
 *                 panel row panel (mounts internals only when expanded).
 *   resultKind    Content kind for the result section, determining how the body renders it.
 *   defaultOpen   "closed" = collapsed by default (even on failure, flagged via status badge);
 *                 "auto" = existing behavior (open while running/failed, collapse later on success).
 *   badge         Status badge source: "state" uses display state only; "state+exit" also surfaces
 *                 non-zero exit codes in the badge/summary (for CLI tools).
 *   fields        Structured field names "promoted" from details / structuredContent to first-class
 *                 display fields; transcript.ts extracts these, and remaining keys render via
 *                 genericDetails key-value fallback without data loss.
 *   genericDetails Whether unpromoted details keys render as generic key-value pairs (fallback).
 *
 * Populated for the pi toolset and this repo's transcript format; category fallback reuses
 * toolKind from conversation/toolDisplay.ts (so variant names like read_file still resolve).
 */
import { toolKind, type ToolKind } from "../../conversation/toolDisplay.ts"

export type ToolForm = "one-line" | "collapsible" | "plan" | "panel"

export type ToolResultKind =
  | "diff"
  | "text"
  | "stderr-mix"
  | "todo-list"
  | "file-list"
  | "question-answer"
  | "success-message"
  | "subagent"
  | "key-value"

/** Structured fields promotable from details. Register new fields here before implementing extraction in transcript.ts. */
export type ToolFieldSpec = "exitCode" | "stderr" | "tasks" | "patch"

export type ToolRenderConfig = {
  form: ToolForm
  resultKind: ToolResultKind
  defaultOpen: "auto" | "closed"
  badge: "state" | "state+exit"
  fields: readonly ToolFieldSpec[]
  genericDetails: boolean
}

const COMMON_FIELDS: readonly ToolFieldSpec[] = ["exitCode", "stderr"]

/** Fallback for unknown tools: standard collapsible card + generic key-value pairs so no details key is lost. */
export const DEFAULT_TOOL_RENDER_CONFIG: ToolRenderConfig = {
  form: "collapsible",
  resultKind: "key-value",
  defaultOpen: "auto",
  badge: "state",
  fields: COMMON_FIELDS,
  genericDetails: true,
}

/** Exact-name table: keys are the real lowercase registered pi tool names. */
const TOOL_RENDER_CONFIGS: Record<string, ToolRenderConfig> = {
  bash: {
    form: "one-line",
    resultKind: "stderr-mix",
    defaultOpen: "closed",
    badge: "state+exit",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  read: {
    form: "collapsible",
    resultKind: "text",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  // edit: promote pi's details.patch (unified diff) + firstChangedLine to first-class fields (G5), excluding them from generic details
  edit: {
    form: "collapsible",
    resultKind: "diff",
    defaultOpen: "auto",
    badge: "state",
    fields: [...COMMON_FIELDS, "patch"],
    genericDetails: true,
  },
  write: {
    form: "collapsible",
    resultKind: "diff",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  grep: {
    form: "collapsible",
    resultKind: "text",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  find: {
    form: "collapsible",
    resultKind: "file-list",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  ls: {
    form: "collapsible",
    resultKind: "file-list",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  // todo toolset (matches extension TODO_TOOL_NAMES): result body is a task list;
  // promote tasks to a first-class field and render checklist + top progress bar.
  todo: {
    form: "plan",
    resultKind: "todo-list",
    defaultOpen: "auto",
    badge: "state",
    fields: ["tasks"],
    genericDetails: true,
  },
  todos: {
    form: "plan",
    resultKind: "todo-list",
    defaultOpen: "auto",
    badge: "state",
    fields: ["tasks"],
    genericDetails: true,
  },
  todowrite: {
    form: "plan",
    resultKind: "todo-list",
    defaultOpen: "auto",
    badge: "state",
    fields: ["tasks"],
    genericDetails: true,
  },
  todo_write: {
    form: "plan",
    resultKind: "todo-list",
    defaultOpen: "auto",
    badge: "state",
    fields: ["tasks"],
    genericDetails: true,
  },
  // Subagent support (#68) is not implemented yet: placeholder entry. Until the producer is wired,
  // the result area shows only an empty placeholder ("No subagent result yet") with no fake data.
  subagent: {
    form: "panel",
    resultKind: "subagent",
    defaultOpen: "closed",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
}

/** Category fallback: variant names (read_file / apply_patch / ripgrep ...) map to the matching row by kind. */
const KIND_FALLBACK: Record<ToolKind, ToolRenderConfig> = {
  bash: TOOL_RENDER_CONFIGS.bash,
  read: TOOL_RENDER_CONFIGS.read,
  write: TOOL_RENDER_CONFIGS.write,
  edit: TOOL_RENDER_CONFIGS.edit,
  search: TOOL_RENDER_CONFIGS.grep,
  list: TOOL_RENDER_CONFIGS.ls,
  fetch: {
    form: "collapsible",
    resultKind: "text",
    defaultOpen: "auto",
    badge: "state",
    fields: COMMON_FIELDS,
    genericDetails: true,
  },
  other: DEFAULT_TOOL_RENDER_CONFIG,
}

/** Lookup: exact name -> category fallback -> default fallback. Returned object is a table constant; treat as read-only. */
export function toolRenderConfigFor(name: string): ToolRenderConfig {
  const key = (name || "").trim().toLowerCase()
  const exact = TOOL_RENDER_CONFIGS[key]
  if (exact) return exact
  return KIND_FALLBACK[toolKind(key)] ?? DEFAULT_TOOL_RENDER_CONFIG
}
