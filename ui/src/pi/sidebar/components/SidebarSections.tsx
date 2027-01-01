import { SessionRows, type RowPosition } from "./SessionRows"
import { OlderSessions } from "./OlderSessions"
import { memo, useMemo, type ReactNode } from "react"
import { ArchiveIcon, FolderClosedIcon, FolderOpenIcon, InboxIcon, PinIcon, PlusIcon } from "./icons"
import { PI_SIDEBAR_COPY, type PiSessionTone, type PiSidebarActions, type PiSidebarData, type PiSidebarGroup, type PiSidebarSession } from "../types"
import { SidebarSessionRow } from "./SidebarSessionRow"
import { t, tpl } from "../../../i18n/index.ts"

const TONE_RANK: Record<PiSessionTone, number> = { idle: 0, running: 1, waiting: 2, error: 3 }
const GROUP_TONE_LABEL: Record<Exclude<PiSessionTone, "idle">, string> = {
  running: t("Sessions running"),
  waiting: t("Sessions waiting for you"),
  error: t("Sessions have errors"),
}

/** Collapsed group surfaces the highest-priority child status at row end (error > waiting > running); omitted when idle */
function groupToneOf(group: PiSidebarGroup): PiSessionTone {
  let tone: PiSessionTone = "idle"
  for (const session of group.sessions) if (TONE_RANK[session.status.tone] > TONE_RANK[tone]) tone = session.status.tone
  return tone
}

/** P11-SIDE-05/06/07/13: nav rows (inbox / archive), section headers, workspace rows (two-state folder), pinned group, and session rows. */
export function SidebarSections({
  data,
  actions,
  onHover,
  archiveView = false,
  inboxActive = false,
  rowMenu,
  workspaceMenu,
  menuTargetId,
}: {
  data: PiSidebarData
  actions: PiSidebarActions
  onHover?: (sessionKey: string | null) => void
  /** Archive view: list contains only locally archived sessions */
  archiveView?: boolean
  /** Main pane is currently showing the inbox / awaiting-input view */
  inboxActive?: boolean
  rowMenu?: (session: PiSidebarSession) => ReactNode
  workspaceMenu?: (group: PiSidebarGroup) => ReactNode
  menuTargetId?: string
}) {
  const showInbox = typeof data.inboxCount === "number" && !!actions.openInbox
  const inboxCount = data.inboxCount ?? 0
  const { selectSession, togglePin, toggleArchive, toggleGroup, toggleExpanded, newSessionInGroup } = actions
  const groupActions = useMemo(() => ({ selectSession, togglePin, toggleArchive, toggleGroup, toggleExpanded, newSessionInGroup }),
    [selectSession, togglePin, toggleArchive, toggleGroup, toggleExpanded, newSessionInGroup])
  return (
    <div className="sb-sections">
      <div className="sb-plainrows" data-p11-surface="P11-SIDE-05">
        {showInbox ? (
          <button
            type="button"
            className="sb-plainrow"
            data-active={inboxActive ? "" : undefined}
            aria-current={inboxActive ? "page" : undefined}
            aria-label={inboxCount > 0 ? tpl`Pending (${inboxCount})` : undefined}
            onClick={() => actions.openInbox?.()}
          >
            <InboxIcon />
            <span className="sb-plainrow-label">{t("Pending")}</span>
            {inboxCount > 0 ? <span className="sb-plainrow-badge" aria-hidden>{inboxCount > 99 ? "99+" : inboxCount}</span> : null}
          </button>
        ) : null}
        {actions.openArchiveView ? (
          <button
            type="button"
            className="sb-plainrow"
            data-active={archiveView ? "" : undefined}
            aria-pressed={archiveView}
            title={PI_SIDEBAR_COPY.archiveTitle}
            onClick={() => actions.openArchiveView?.()}
          >
            <ArchiveIcon />
            <span className="sb-plainrow-label">{t("Archive")}</span>
          </button>
        ) : null}
      </div>
      {data.localPages && data.localPages.length > 0 ? (
        <div className="sb-localpages" data-p11-surface="P11-SIDE-05">
          {data.localPages.map((page) => (
            <button key={page.id} type="button" className="sb-plainrow sb-localpage" data-active={page.active ? "" : undefined} aria-current={page.active ? "page" : undefined} onClick={() => actions.selectLocalPage?.(page.id)}>
              {page.icon ? <span className="sb-localpage-icon" aria-hidden>{page.icon}</span> : null}
              <span className="sb-plainrow-label">{page.label}</span>
            </button>
          ))}
        </div>
      ) : null}
      {archiveView || data.devices.length > 0 ? (
        <div className="sb-grouphead" data-p11-surface="P11-SIDE-06">
          <span className="sb-grouphead-label">{archiveView ? t("Archived") : t("Workspace")}</span>
          {archiveView ? (
            <button type="button" className="sb-grouphead-text" onClick={() => actions.openArchiveView?.()}>{t("Back")}</button>
          ) : (
            <button type="button" className="sb-grouphead-btn" aria-label={data.newSessionLabel ?? t("New session")} title={data.newSessionLabel ?? t("New session")} onClick={actions.newSession}>
              <PlusIcon size={14} />
            </button>
          )}
        </div>
      ) : null}
      {archiveView && data.groups.length === 0 ? (
        <div className="sb-empty">
          <p className="sb-empty-title">{PI_SIDEBAR_COPY.archiveEmpty}</p>
          <p className="sb-empty-hint">{PI_SIDEBAR_COPY.archiveHint}</p>
        </div>
      ) : null}
      <SessionGroups groups={data.groups} style={data.style} theme={data.theme}
        actions={groupActions} onHover={onHover} archiveView={archiveView}
        rowMenu={rowMenu} workspaceMenu={workspaceMenu} menuTargetId={menuTargetId} />
      <OlderSessions data={data} actions={actions} />
    </div>
  )
}

type GroupProps = Pick<PiSidebarData, "style" | "theme" | "groups"> & {
  actions: Pick<PiSidebarActions, "selectSession" | "togglePin" | "toggleArchive" | "toggleGroup" | "toggleExpanded" | "newSessionInGroup">
  onHover?: (sessionKey: string | null) => void
  archiveView: boolean
  rowMenu?: (session: PiSidebarSession) => ReactNode
  workspaceMenu?: (group: PiSidebarGroup) => ReactNode
  menuTargetId?: string
}

/** A streamed token, new draft or search keystroke generally changes no
 * session rows. Keep those events out of the row components. */
const SessionGroups = memo(function SessionGroups({
  groups, style, theme, actions, onHover, archiveView, rowMenu, workspaceMenu, menuTargetId,
}: GroupProps) {
  const renderRow = (session: PiSidebarSession, position?: RowPosition) => (
    <SidebarSessionRow
      key={session.key}
      session={session}
      position={position}
      style={style}
      theme={theme}
      archiveView={archiveView}
      menu={rowMenu ? () => rowMenu(session) : undefined}
      menuTarget={menuTargetId === session.id}
      onOpen={() => actions.selectSession(session.key)}
      onPin={() => actions.togglePin(session.key)}
      onArchive={() => actions.toggleArchive(session.key)}
      onHover={onHover}
    />
  )
  return groups.map(group => {
    if (group.kind === "pinned") {
      return (
        <div key={group.id} className="sb-groupsection" data-kind={group.kind}>
          <div className="sb-wsrow sb-wsrow-static" data-p11-surface="P11-SIDE-13">
            <PinIcon />
            <span className="sb-wsname sb-wstitle">{group.label}</span>
          </div>
          <SessionRows className="sb-groupsessions" sessions={group.sessions} render={renderRow} />
        </div>
      )
    }
    const renderMore = () => (
      <>
        {/* D-3: rows past the per-group cap need a visible way in; without
            this row the sections silently hid every session past row 5. */}
        {actions.toggleExpanded && group.more != null && group.more > 0 ? (
          <button type="button" className="sb-groupmore" onClick={() => actions.toggleExpanded?.(group.id)}>{t("More ")}{group.more}
          </button>
        ) : null}
        {actions.toggleExpanded && group.expanded ? (
          <button type="button" className="sb-groupmore" onClick={() => actions.toggleExpanded?.(group.id)}>{t("Collapse")}</button>
        ) : null}
      </>
    )
    if (group.kind === "flat") {
      return (
        <div key={group.id} className="sb-groupsection" data-kind={group.kind}>
          {group.sessions.length > 0 ? (
            <SessionRows className="sb-groupsessions" sessions={group.sessions} render={renderRow}>{renderMore()}</SessionRows>
          ) : null}
        </div>
      )
    }
    const tone = group.collapsed ? groupToneOf(group) : "idle"
    const holdsCurrent = group.collapsed && group.sessions.some((session) => session.selected)
    const showWorkspaceActions = group.kind === "workspace" && Boolean(group.cwd) && !archiveView && Boolean(workspaceMenu || actions.newSessionInGroup)
    return (
      <div key={group.id} className="sb-groupsection" data-kind={group.kind}>
        <div
          className="sb-wsrow"
          data-open={!group.collapsed ? "" : undefined}
          data-current={holdsCurrent ? "" : undefined}
          data-p11-surface="P11-SIDE-07"
        >
          <button
            type="button"
            className="sb-wsrow-main"
            aria-expanded={!group.collapsed}
            title={group.cwd || group.label}
            onClick={() => actions.toggleGroup(group.id)}
          >
            {group.collapsed ? <FolderClosedIcon /> : <FolderOpenIcon />}
            <span className="sb-wsname sb-wstitle">{group.label}</span>
            {tone !== "idle" ? <span className="sb-wstone" data-tone={tone} role="img" aria-label={GROUP_TONE_LABEL[tone]} /> : null}
          </button>
          {showWorkspaceActions ? (
            <div className="sb-wsacts">
              {workspaceMenu ? workspaceMenu(group) : null}
              {actions.newSessionInGroup ? (
                <button
                  type="button"
                  className="sb-iconbtn sb-wsact"
                  aria-label={tpl`New session in ${group.label}`}
                  title={t("New session in this directory")}
                  onClick={(event) => {
                    event.stopPropagation()
                    actions.newSessionInGroup?.(group)
                  }}
                >
                  <PlusIcon />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {group.sessions.length > 0 && !group.collapsed ? (
          <SessionRows className="sb-groupsessions" sessions={group.sessions} render={renderRow}>{renderMore()}</SessionRows>
        ) : null}
      </div>
    )
  })
})
