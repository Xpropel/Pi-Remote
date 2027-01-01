import { useState, type ReactNode } from "react"
import { Button, GhostIconButton } from "@/components/kit"
import { CircleAlert, CircleCheck, CircleQuestionMark, Inbox, X } from "@/components/kit/icons"
import { PiCenteredState } from "@/components/pi/shared"
import type { InboxEntry } from "@/relay/inbox"
import { usePiPrivacy } from "../headless/privacyContext.ts"
import { useNow } from "@/pi/hooks/useNow"
import { inboxViewOf, openInboxEntry, type InboxViewRow } from "@/pi/model/inboxView"
import type { PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Inbox view (design D §1.5): full-page list in main pane backed solely by the relay ledger (relay.inbox, metadata only).
 * Grouped into 3 sections by kind -- waiting / error / done; each row = session title + status line + relative time.
 * Answerable confirm waiting entries can be answered inline (the only kind needing no options: the ledger intentionally omits options/message,
 * so select/input/editor open the room to answer on the dialog card); done/error rows are dismissible (waiting has no dismiss button, also rejected by the ledger).
 * Grouping, titles, status lines, answerable/dismissible logic, and navigation live in inboxView (shared with the phone pending page).
 * Layout: 44px top header (matches conversation top bar) + centered 720px column; row = open button + sibling action buttons (no nested interactives).
 */
const ICONS: Record<InboxEntry["kind"], ReactNode> = {
  waiting: <CircleQuestionMark aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-pi-attention)" />,
  error: <CircleAlert aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-pi-error)" />,
  done: <CircleCheck aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-green)" />,
}

export function InboxContainer(props: PiContainerProps) {
  const { relay, act } = props
  const privacy = usePiPrivacy()
  const [answering, setAnswering] = useState<string | null>(null)
  const now = useNow(30_000)
  const entries = relay.inbox
  const sections = inboxViewOf({
    entries,
    rooms: relay.rooms,
    sessions: relay.sessionDirectory.sessions,
    devices: relay.devices,
    now,
  })

  const openEntry = (row: InboxViewRow) => {
    openInboxEntry(relay, row.entry)
    act.openSession()
  }

  const answerConfirm = (row: InboxViewRow, action: "allow" | "deny") => {
    if (!row.confirm || answering) return
    setAnswering(row.key)
    void relay.sendDialogAnswerTo(row.entry.roomId, row.confirm.dialogId, { action }, row.entry.deviceId).finally(() => setAnswering(null))
  }

  return (
    <div data-pi-inbox="" className="flex h-full min-h-0 flex-col">
      <header className="flex h-(--cw-pi-topbar-h) shrink-0 items-center gap-2 px-5">
        <h1 className="m-0 text-(length:--cw-text-md) leading-(--cw-leading-tight) font-semibold text-(--cw-text)">{t("Pending")}</h1>
        {entries.length > 0 ? (
          <span className="text-(length:--cw-text-sm) leading-(--cw-leading-tight) text-(--cw-pi-text-secondary) tabular-nums">{entries.length}</span>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {entries.length === 0 ? (
          <div className="flex min-h-full items-center justify-center pb-[12vh]">
            <PiCenteredState
              icon={<Inbox aria-hidden size={28} strokeWidth={1.5} className="text-(--cw-text-4)" />}
              title={t("Nothing waiting for you")}
              body={t("Questions, errors, and unread completions in sessions are collected here.")}
            />
          </div>
        ) : (
          <div className="mx-auto w-full max-w-[720px] px-6 pt-1 pb-10">
            {sections.map((section) => {
              const headingId = `pi-inbox-${section.kind}`
              return (
                <section key={section.kind} aria-labelledby={headingId} className="mt-6 first:mt-2">
                  <h2
                    id={headingId}
                    className="m-0 flex items-baseline gap-1.5 px-3 text-(length:--cw-text-sm) leading-5 font-medium text-(--cw-pi-text-secondary)"
                  >
                    {section.label}
                    <span className="font-normal text-(--cw-text-3) tabular-nums">{section.rows.length}</span>
                  </h2>
                  <ul className="m-0 mt-1 flex list-none flex-col gap-px p-0">
                    {section.rows.map((row) => {
                      const busy = answering === row.key
                      return (
                        <li
                          key={row.key}
                          className="flex min-h-[52px] items-center gap-1.5 rounded-(--cw-radius-row) pr-2 transition-colors duration-100 hover:bg-(--cw-row-hover) focus-within:bg-(--cw-row-hover)"
                        >
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-(--cw-radius-row) py-2 pl-3 text-left"
                            onClick={() => openEntry(row)}
                          >
                            <span className="flex size-5 shrink-0 items-center justify-center">{ICONS[section.kind]}</span>
                            <span data-pi-private-lines="" className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text)">{row.title}</span>
                              <span className="truncate text-(length:--cw-text-sm) leading-4 text-(--cw-pi-text-secondary)">{row.detail}</span>
                            </span>
                            <span className="shrink-0 pl-2 text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) tabular-nums">{row.timeLabel}</span>
                          </button>
                          {row.confirm && privacy ? (
                            <span className="max-w-44 text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">
                              {t("Open the session to review this request.")}
                            </span>
                          ) : row.confirm ? (
                            <span className="flex shrink-0 items-center gap-1.5 pl-1">
                              <Button variant="outline" size="md" className="font-normal" disabled={busy} onClick={() => answerConfirm(row, "deny")}>
                                {row.confirm.denyLabel}
                              </Button>
                              <Button variant="solid-black" size="md" disabled={busy} onClick={() => answerConfirm(row, "allow")}>
                                {row.confirm.allowLabel}
                              </Button>
                            </span>
                          ) : null}
                          {row.dismissible ? (
                            <GhostIconButton label={tpl`Clear: ${row.title}`} title={t("Clear")} icon={<X />} onClick={() => relay.dismissInbox(row.key, row.entry.receiptId)} />
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
