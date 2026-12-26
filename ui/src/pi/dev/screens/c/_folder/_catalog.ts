import type { PiScreenMeta } from "@/pi/dev/registry"

export default [
  {
    id: "folder-browser-states",
    area: "c",
    title: "Folder browser: error / empty (P9 C, dev)",
    states: [
      "Error: red \"Failed to read · Folder not found\" + \"Retry\" (desktop)",
      "Empty: \"No subfolders in this folder\" (phone)",
      "Truncated: \"Showing first 500\"; loading: \"Loading…\" (same states as folder-browser)",
    ],
    notes:
      "Depicts P9 C (spec §5.5) states: desktop shows error (fs_not_found), phone shows empty folder. Loading / truncated are not captured separately. Excluded from 80 screenshot diffs.",
  },
  {
    id: "folder-browser",
    area: "c",
    title: "Folder browser (P9 C, dev screen)",
    states: ["Normal: breadcrumbs + parent row + subfolder list + show hidden folders toggle", "Loading (Spinner + Loading...)", "Truncated (first 500 only)"],
    notes:
      "P9 C (spec §5.5): desktop PiDialog 'Choose folder on this Mac' / phone full-height PiSheet; footer left-to-right shows current path (middle-truncated), Cancel, and 'New session here'. Shows normal state; error / empty live in folder-browser-states. Excluded from 80 screenshot diffs.",
  },
] satisfies PiScreenMeta[]
