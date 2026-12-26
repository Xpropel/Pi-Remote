import {
  approvalPolicy, approvalReceipt, approvalUpdate,
  type ApprovalPolicy, type ApprovalUpdate,
} from "./contract.generated.ts"

export type PolicyDraft = Pick<ApprovalPolicy, "scope" | "allowlist">
type PolicyLink = {
  address: string
  grant: object
  current(): boolean
  read(): Promise<unknown>
  save(update: ApprovalUpdate): Promise<unknown>
  denied(): void
}
type PolicyView = {
  grant?: object
  phase: "loading" | "unavailable" | "ready" | "saving" | "saved" | "conflict" | "unknown" | "review"
  confirmed?: ApprovalPolicy
  draft?: PolicyDraft
  requiresReview?: boolean
}

export function samePolicy(a: PolicyDraft, b: PolicyDraft) {
  return a.scope === b.scope && a.allowlist.length === b.allowlist.length &&
    a.allowlist.every((pattern, i) => b.allowlist[i] === pattern)
}

function fields(source: PolicyDraft): PolicyDraft {
  return { scope: source.scope, allowlist: [...source.allowlist] }
}

export function policyEdited(view: PolicyView) {
  return !!view.confirmed && !!view.draft && !samePolicy(view.confirmed, view.draft)
}

/** One editor per room, bound to a specific viewer and device. A read
 * may reveal conflicting changes. Only an explicit save writes a policy.
 * The draft never enters persistent browser settings or the send queue. */
export class RoomPolicyEditor {
  private listeners = new Set<() => void>()
  private view: PolicyView = { phase: "loading" }
  private address?: string
  private link?: PolicyLink
  private pending?: symbol

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly snapshot = () => this.view

  private publish(next: PolicyView) {
    this.view = next
    for (const listener of this.listeners) listener()
  }

  connect(link: PolicyLink) {
    if (link.address !== this.address) this.view = { phase: "loading" }
    this.address = link.address
    this.link = link
    this.pending = undefined
    // Ignore a mount that unmounted before committing a usable editor.
    queueMicrotask(() => { if (this.link === link) void this.read() })
    return () => {
      if (this.link !== link) return
      this.link = undefined
      this.pending = undefined
    }
  }

  private current(link: PolicyLink, pending?: symbol) {
    return this.link === link && this.pending === pending && link.current()
  }

  async read() {
    const link = this.link
    if (!link || !this.current(link)) return
    const before = this.view
    const request = this.pending = Symbol()
    this.publish({ ...before, grant: link.grant, phase: "loading" })
    try {
      const raw = await link.read()
      if (!this.current(link, request)) return
      if (!approvalPolicy.is(raw)) throw new Error("invalid_data")
      const confirmed = { ...fields(raw), revision: raw.revision }
      const draft = before.draft && policyEdited(before) ? before.draft : fields(raw)
      // A disconnected save may have succeeded. Seeing the exact result
      // on the computer is sufficient, without repeating the mutation.
      const changed = !samePolicy(confirmed, draft)
      const review = changed && (before.requiresReview || before.confirmed?.revision !== raw.revision)
      this.publish({ grant: link.grant, confirmed, draft, requiresReview: review, phase: review ? "review" : "ready" })
    } catch (error) {
      if (!this.current(link, request)) return
      this.publish({ ...before, grant: link.grant, phase: "unavailable" })
      if ((error as { code?: unknown } | null)?.code === "admin_required") link.denied()
    } finally {
      if (this.pending === request) this.pending = undefined
    }
  }

  edit(draft: PolicyDraft) {
    const { phase, confirmed } = this.view
    if (!this.link || !this.current(this.link) || !confirmed ||
        (phase !== "ready" && phase !== "saved") ||
        !approvalUpdate.is({ expectedRevision: confirmed.revision, ...draft })) return false
    this.publish({ ...this.view, phase: "ready", draft: fields(draft) })
    return true
  }

  resolve(choice: "current" | "draft") {
    const { phase, confirmed, draft } = this.view
    if (!this.link || !this.current(this.link) || !confirmed || !draft || phase !== "review") return
    this.publish({ ...this.view, phase: "ready", requiresReview: false, draft: fields(choice === "current" ? confirmed : draft) })
  }

  async save() {
    const link = this.link
    const { phase, confirmed, draft } = this.view
    if (!link || !this.current(link) || phase !== "ready" || !confirmed || !draft || samePolicy(confirmed, draft)) return
    const update = { expectedRevision: confirmed.revision, ...fields(draft) }
    if (!approvalUpdate.is(update)) return
    const request = this.pending = Symbol()
    this.publish({ ...this.view, phase: "saving" })
    try {
      const raw = await link.save(update)
      if (!this.current(link, request)) return
      if (!approvalReceipt.is(raw) || !samePolicy(raw, draft) || raw.revision === confirmed.revision) {
        this.publish({ ...this.view, phase: "unknown" })
        return
      }
      this.publish({ grant: link.grant, confirmed: { ...fields(raw), revision: raw.revision }, draft, phase: "saved" })
    } catch (error) {
      if (!this.current(link, request)) return
      const code = (error as { code?: unknown } | null)?.code
      this.publish({ ...this.view, requiresReview: code === "revision_conflict", phase: code === "revision_conflict" ? "conflict" : "unknown" })
      if (code === "admin_required") link.denied()
    } finally {
      if (this.pending === request) this.pending = undefined
    }
  }
}
