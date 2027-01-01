/**
 * Leading / trailing status markers (plan §5.1 + specs/ch1 §1.8):
 * - fork-cyan: git-pull-request cyan = local / worktree
 * - fork-gray: git-pull-request-draft light gray (added in ch1; "light gray fork" in #1 #3 #5 #28 #29)
 * - fork-purple: git-merge purple = subagent
 * - spinner: light gray ring + darker arc = running
 * - hollow-circle: hollow circle = pending (#28 #29)
 * - dot-gray: 6px gray dot = pending; dot-blue: 7px blue dot = unread
 * - pin: pushpin on hover (rotated 45 deg)
 * - cloud: pale gray cloud at row end = cloud
 * - time: relative time text at row end ("10h", "5h", "1d")
 */
export const AGENT_STATUS_MARKERS = [
  "fork-cyan",
  "fork-gray",
  "fork-purple",
  "spinner",
  "hollow-circle",
  "dot-gray",
  "dot-blue",
  "pin",
  "cloud",
  "time",
] as const

export type AgentStatusMarkerVariant = (typeof AGENT_STATUS_MARKERS)[number]
