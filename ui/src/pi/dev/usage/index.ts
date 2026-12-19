/**
 * P10.3 "Usage activity" dev-only mock exports.
 * Production UI never imports this folder: real data arrives via `usage.activity.v1` (relay/extension).
 */
export * from "./generate.ts"
export {
  PI_UI_USAGE_FIXTURE_IDS,
  PI_UI_USAGE_FIXTURES,
  PI_UI_USAGE_STATE_IDS,
  PI_UI_USAGE_STATES,
  PI_UI_USAGE_UNAVAILABLE_REASONS,
  formatUsageDayLabel,
  piUiUsageFixtureDayKeys,
  piUiUsageFixtureMeta,
  piUiUsageFixtureMetaOf,
  piUiUsageStateMetaOf,
  type PiUiUsageErrorState,
  type PiUiUsageFixtureMeta,
  type PiUiUsageModelDisplayExpectation,
  type PiUiUsageStateId,
  type PiUiUsageStateMeta,
  type PiUiUsageStates,
  type PiUiUsageUnavailableState,
} from "./fixtures.ts"
