/**
 * key / name / desc for the 19 built-in slash commands (used by the new UI slash menu).
 * In P5, COMMANDS in chat/slash.tsx wasn't exported so a copy lived here (checked by test/pi-p5-c);
 * P7 B2e moved COMMANDS into the pure data file chat/slashCommands.ts, so this re-derives from it (single source). Name kept for callers.
 */
import { COMMANDS } from "../../chat/slashCommands.ts"
export const SLASH_BUILTINS_COPY: readonly { key: string; name: string; desc: string }[] = COMMANDS.map(({ key, name, desc }) => ({ key, name, desc }))
