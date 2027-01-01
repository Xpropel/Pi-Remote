// Chromium measurements shared by the personal and team loopback labs.
// Report the nearest rank so a short series cannot hide its longest stall.
export const round = n => Number(n.toFixed(1))
export const p95 = values => values.length
  ? round([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1])
  : 0

export async function profile(page, { rate, latency = 0 }) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate })
  await cdp.send("Performance.enable")
  if (latency) {
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency, downloadThroughput: 3 * 1024 * 1024, uploadThroughput: 1024 * 1024,
    })
  }
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]))
  await page.addInitScript(() => {
    const sample = window.__measurement = { start: 0, long: [], frames: [], inputs: [] }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.startTime >= sample.start) sample.long.push(entry.duration)
    }).observe({ type: "longtask", buffered: true })
    const frame = ts => {
      if (sample.last) sample.frames.push(ts - sample.last)
      sample.last = ts
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    document.addEventListener("input", () => {
      const start = performance.now()
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (start >= sample.start) sample.inputs.push(performance.now() - start)
      }))
    })
  })
  const measure = async (action, boot = false) => {
    const before = await metrics()
    if (!boot) await page.evaluate(() => Object.assign(window.__measurement,
      { start: performance.now(), last: null, frames: [], inputs: [], long: [] }))
    await action()
    const sample = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const { start, long, frames, inputs } = window.__measurement
      return { long, frames, inputs, elapsed: performance.now() - start, elements: document.getElementsByTagName("*").length }
    })
    const after = await metrics()
    return {
      elapsedMs: round(sample.elapsed), taskMs: round(1000 * (after.TaskDuration - before.TaskDuration)),
      scriptMs: round(1000 * (after.ScriptDuration - before.ScriptDuration)),
      layoutMs: round(1000 * (after.LayoutDuration - before.LayoutDuration)), heapMiB: round(after.JSHeapUsedSize / 1048576),
      longTasks: sample.long.length, maxLongMs: Math.max(0, ...sample.long),
      blockingMs: round(sample.long.reduce((sum, n) => sum + Math.max(0, n - 50), 0)), elements: sample.elements,
      frameP95Ms: p95(sample.frames), ...(sample.inputs.length ? { inputTwoFramesP95Ms: p95(sample.inputs) } : {}),
    }
  }
  return { measure, cdp }
}
