/**
 * A reply belongs to one selection, even when the user returns to the same
 * room before it arrives. A model selection must not invalidate an unrelated
 * title from a pending state read, so keep the fields independent.
 */
type Field = "model" | "thinking" | "name" | "catalog"
export type CurrentField = (field: Field, activeRoom: string) => boolean

export function createRoomReplyOrder() {
  let selection = 0, state = 0
  const revisions = { model: 0, thinking: 0, name: 0, catalog: 0 }

  return {
    reset() { selection++ },
    changed(field: Field) { revisions[field]++ },
    start(command: string, room: string): CurrentField {
      if (command === "get_state") state++
      if (command === "set_model") revisions.model++
      if (command === "set_thinking_level") revisions.thinking++
      if (command === "set_session_name") revisions.name++
      if (command === "get_available_models") revisions.catalog++
      const ticket = { selection, state, ...revisions }
      return (field, activeRoom) => activeRoom === room && ticket.selection === selection &&
        (command !== "get_state" || ticket.state === state) && ticket[field] === revisions[field]
    },
  }
}
