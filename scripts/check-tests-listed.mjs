#!/usr/bin/env node
import { testPlan } from "./test-plan.mjs"

try {
  const { count } = testPlan()
  console.log(`check-tests-listed: OK (${count}/${count} test files registered in test/suite.json)`)
} catch (error) {
  console.error("check-tests-listed: FAILED\n" + error.message)
  process.exitCode = 1
}
