/**
 * Overlay registry (PLAN 4.1 / 4.2; Esc layering for design B14, K06).
 *
 * Each interactive menu / overlay registers on open and unregisters on close so the shell can build escState for usePiShortcuts:
 *   - menuOpen: at least one kind = "menu" layer (anchored menus, slash / @ menus)
 *   - overlayOpen: at least one kind = "overlay" layer (PiDialog, PiSheet, command palette, lightbox, title hover card)
 * When Esc reaches "close menu / close overlay", closeTop(kind) closes the most recently opened layer of that kind.
 * Radix primitives (Dialog, DropdownMenu, ContextMenu, HoverCard) handle Esc in document capture phase and preventDefault,
 * so usePiShortcuts skips them; for Radix layers the registry only blocks ⌘ shortcuts while open,
 * while non-Radix layers (slash / @ menus attached to the composer) rely on it to close.
 *
 * Pure logic with no React / DOM dependency (tested directly in Node); React wiring lives in components/pi/shared/layers.ts (PiLayerProvider, usePiLayer, usePiLayerState).
 */

export type PiLayerKind = "menu" | "overlay"

export interface PiLayerSnapshot {
  readonly menuOpen: boolean
  readonly overlayOpen: boolean
  /** Number of currently registered layers */
  readonly count: number
}

export interface PiLayerHandle {
  readonly id: number
  /** Unregister (idempotent) */
  dispose(): void
}

export interface PiLayerStore {
  /** Register an open layer; close is called when Esc lands on this layer (optional for Radix layers) */
  open(kind: PiLayerKind, close?: () => void): PiLayerHandle
  /** Close the most recently opened layer of `kind` that provides `close`; returns false if none */
  closeTop(kind: PiLayerKind): boolean
  /** Referentially stable: returns the same object when unchanged (for useSyncExternalStore) */
  getSnapshot(): PiLayerSnapshot
  subscribe(listener: () => void): () => void
}

interface Entry {
  id: number
  kind: PiLayerKind
  close?: () => void
}

export const PI_LAYERS_EMPTY: PiLayerSnapshot = Object.freeze({ menuOpen: false, overlayOpen: false, count: 0 })

export function createPiLayerStore(): PiLayerStore {
  let entries: Entry[] = []
  let nextId = 1
  let snapshot: PiLayerSnapshot = PI_LAYERS_EMPTY
  const listeners = new Set<() => void>()

  const publish = () => {
    const menuOpen = entries.some((e) => e.kind === "menu")
    const overlayOpen = entries.some((e) => e.kind === "overlay")
    const count = entries.length
    if (snapshot.menuOpen === menuOpen && snapshot.overlayOpen === overlayOpen && snapshot.count === count) return
    snapshot = count === 0 ? PI_LAYERS_EMPTY : Object.freeze({ menuOpen, overlayOpen, count })
    for (const listener of [...listeners]) listener()
  }

  return {
    open(kind, close) {
      const entry: Entry = { id: nextId++, kind, close }
      entries = [...entries, entry]
      publish()
      let disposed = false
      return {
        id: entry.id,
        dispose() {
          if (disposed) return
          disposed = true
          entries = entries.filter((e) => e !== entry)
          publish()
        },
      }
    },
    closeTop(kind) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]
        if (entry.kind === kind && entry.close) {
          entry.close()
          return true
        }
      }
      return false
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
