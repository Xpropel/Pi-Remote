/**
 * Comprehensive verification suite for the Pi-Remote Web UI/UX Major Upgrade
 * (blueprint phases 1-4):
 *   - Phase 1: Design tokens (concentric radii, 3-tier elevation, color-mix tints),
 *     spring & origin-aware motion.css, reduced-motion rails, haptics.ts, voice.ts,
 *     and shared primitives (PiSegmentedControl, PiMiddleTruncate, PiActionButton,
 *     PiSplitButton, PiHoldConfirmButton, PiMicroWidgets).
 *   - Phase 2: AI Conversation & Composer upgrades (Citation Pill, Tool Call Steps rail,
 *     Diff quick actions, Approval Gate countdown bar, Selection Toolbar, Voice Input,
 *     Floating Bar, Dropzone highlight, Suggested Prompts, Proportional Inputs).
 *   - Phase 3 & 4: Device Hub, File Pane, Usage Activity (NumberTicker + Sparkline + Skeleton),
 *     Settings Remote Controllers, Login & Pairing, and zero-hex-literal enforcement.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { middleTruncateText, splitMiddleTruncate } from "../ui/src/components/pi/shared/middleTruncate.ts";
import {
  hapticError,
  hapticImpact,
  hapticNotification,
  hapticSelection,
  hapticSuccess,
  hapticWarning,
} from "../ui/src/platform/haptics.ts";
import {
  isVoiceInputSupported,
  resolveSpeechLocale,
  startVoiceRecognition,
} from "../ui/src/platform/voice.ts";
import {
  contextWindowBadge,
  modelMenuEntriesOf,
  modelRowsOf,
} from "../ui/src/pi/model/models.ts";
import {
  CUSTOM_TOKEN_SENTINEL,
  catalogModelSpecsOf,
  tokenPresetField,
  formatTokenPresetLabel,
  normalizeModelIdForMatch,
  resolveModelContextOptions,
  resolveModelOutputOptions,
} from "../ui/src/pi/settings/pages/modelContextOptions.ts";

const REPO = path.join(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

test("PiMiddleTruncate pure utilities preserve critical filename/domain tails and CJK safely", () => {
  assert.equal(middleTruncateText("short.ts", 20), "short.ts");
  assert.equal(middleTruncateText("", 20), "");

  const longUrl = "https://alpha-bravo-charlie-delta-echo.trycloudflare.com/";
  const truncUrl = middleTruncateText(longUrl, 28);
  assert.ok(truncUrl.length <= 28);
  assert.ok(truncUrl.includes("…"));
  assert.ok(truncUrl.startsWith("https://"));
  assert.ok(truncUrl.endsWith(".com/"));

  const splitPath = splitMiddleTruncate("ui/src/components/pi/conversation/PiApprovalCard.tsx");
  assert.ok(splitPath.head.length > 0);
  assert.ok(splitPath.tail.endsWith("PiApprovalCard.tsx"));

  const mixed = "sample-123456🌱.tsx";
  for (let limit = 1; limit <= 30; limit++) {
    const compact = middleTruncateText(mixed, limit);
    assert.equal(Array.from(compact).length, Math.min(limit, Array.from(mixed).length));
    assert.ok(compact.isWellFormed());
    const parts = splitMiddleTruncate(mixed, limit);
    assert.equal(parts.head + parts.tail, mixed);
    assert.ok(parts.head.isWellFormed() && parts.tail.isWellFormed(), "split surrogate pair at tail " + limit);
  }
  assert.equal(middleTruncateText("编".repeat(80_000) + "🧭.ts", 9, 4), "编编编编…🧭.ts");
  const shortSplit = splitMiddleTruncate("index.ts");
  assert.deepEqual(shortSplit, { head: "index.ts", tail: "" });
});

test("platform/haptics.ts and platform/voice.ts degrade gracefully outside mobile runtimes", () => {
  assert.doesNotThrow(() => {
    hapticSelection();
    hapticImpact("light");
    hapticImpact("medium");
    hapticNotification("success");
    hapticSuccess();
    hapticWarning();
    hapticError();
  });

  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { languages: ["en-US"], language: "en-US" },
      configurable: true,
    });
    assert.equal(resolveSpeechLocale(), "en-US");
    assert.equal(resolveSpeechLocale("unknown"), "en-US");
    Object.defineProperty(globalThis, "navigator", {
      value: { languages: ["zh-CN"], language: "zh-CN" },
      configurable: true,
    });
    assert.equal(resolveSpeechLocale(), "zh-CN");
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete globalThis.navigator;
  }
  assert.equal(resolveSpeechLocale("zh"), "zh-CN");
  assert.equal(resolveSpeechLocale("zh-CN"), "zh-CN");
  assert.equal(resolveSpeechLocale("en"), "en-US");
  assert.equal(resolveSpeechLocale("ja"), "ja-JP");
  assert.equal(resolveSpeechLocale("ko"), "ko-KR");
  assert.equal(resolveSpeechLocale("fr"), "fr-FR");
  assert.equal(resolveSpeechLocale("es"), "es-ES");
  assert.equal(isVoiceInputSupported(), false);
  assert.equal(startVoiceRecognition({ onFinal: () => {} }), null);
});

test("Design foundation CSS (pi-theme.css & motion.css) defines radii, elevation, tints, springs, and reduced-motion rails", () => {
  const themeCss = read("ui/src/components/pi/shared/pi-theme.css");
  for (const token of [
    "--pi-r-xs",
    "--pi-r-sm",
    "--pi-r-md",
    "--pi-r-lg",
    "--pi-r-pill",
    "--pi-tint-green",
    "--pi-tint-amber",
    "--pi-tint-red",
    "--pi-tint-blue",
    "--pi-elev-1",
    "--pi-elev-2",
    "--pi-elev-3",
    ".pi-tabular",
    ".pi-balance",
    ".pi-floating-bar",
    ".pi-edge-fade-x",
    ".pi-status-pulse",
    ".pi-skeleton-bar",
    ".pi-dropzone-active",
    ".pi-citation-pill",
    ".pi-voice-wave",
    "[data-pi-approval-card]",
  ]) {
    assert.ok(themeCss.includes(token), `pi-theme.css missing ${token}`);
  }

  const motionCss = read("ui/src/pi/styles/motion.css");
  for (const marker of [
    "--pi-ease-spring",
    "--pi-spring-snappy",
    "--pi-spring-gentle",
    "pi-panel-expand",
    "pi-stagger-in",
    "pi-shimmer-sweep",
    "pi-ticker-in",
    "pi-status-pulse-ring",
    "pi-voice-bar",
    "pi-undo-countdown",
    "data-pi-press",
    "prefers-reduced-motion: reduce",
  ]) {
    assert.ok(motionCss.includes(marker), `motion.css missing ${marker}`);
  }
});

test("Shared UI primitives have zero literal hex/rgb colors and full accessibility semantics", () => {
  const primitiveFiles = [
    "ui/src/components/pi/shared/PiSegmentedControl.tsx",
    "ui/src/components/pi/shared/PiMiddleTruncate.tsx",
    "ui/src/components/pi/shared/PiActionButton.tsx",
    "ui/src/components/pi/shared/PiHoldConfirmButton.tsx",
    "ui/src/components/pi/shared/PiMicroWidgets.tsx",
    "ui/src/components/pi/conversation/PiSelectionToolbar.tsx",
  ];
  const colorRegex = /#[0-9a-fA-F]{3,8}\b|rgba?\(/;
  for (const rel of primitiveFiles) {
    const src = read(rel);
    assert.equal(colorRegex.test(src), false, `${rel} must not contain literal hex/rgb colors`);
  }

  const segmented = read("ui/src/components/pi/shared/PiSegmentedControl.tsx");
  assert.ok(segmented.includes('role="tablist"'));
  assert.ok(segmented.includes('role="tab"'));
  assert.ok(segmented.includes("ArrowRight"));
  assert.ok(segmented.includes("hapticSelection"));

  const actionBtn = read("ui/src/components/pi/shared/PiActionButton.tsx");
  assert.ok(actionBtn.includes("aria-busy"));
  assert.ok(actionBtn.includes("data-pi-split-button"));

  const holdBtn = read("ui/src/components/pi/shared/PiHoldConfirmButton.tsx");
  assert.ok(holdBtn.includes("data-pi-hold-confirm"));
  assert.ok(holdBtn.includes("hapticImpact"));
  assert.ok(holdBtn.includes("hapticSuccess"));

  const sharedIndex = read("ui/src/components/pi/shared/index.ts");
  for (const exp of [
    "./PiMiddleTruncate",
    "./PiSegmentedControl",
    "./PiActionButton",
    "./PiHoldConfirmButton",
    "./PiMicroWidgets",
  ]) {
    assert.ok(sharedIndex.includes(exp), `shared/index.ts missing export ${exp}`);
  }
});

test("Phase 2 & 3 Web UI pages integrate AI UI, Device Hub, File Pane, Usage Activity, and Login/Pairing upgrades", () => {
  const prose = read("ui/src/components/pi/conversation/PiProse.tsx");
  assert.ok(prose.includes("data-pi-citation-pill"));
  assert.ok(prose.includes("pi-citation-line"));

  const streamLines = read("ui/src/components/pi/conversation/PiStreamLines.tsx");
  assert.ok(streamLines.includes("data-pi-tool-steps"));
  assert.ok(streamLines.includes("pi-tabular"));

  const diffCard = read("ui/src/components/pi/conversation/PiDiffCard.tsx");
  assert.ok(diffCard.includes("middleTruncateText"));
  assert.ok(diffCard.includes("Open full file"));
  assert.ok(diffCard.includes("Copy patch"));

  const approvalCard = read("ui/src/components/pi/conversation/PiApprovalCard.tsx");
  assert.ok(approvalCard.includes("data-pi-approval-card"));
  assert.ok(approvalCard.includes("PiSegmentedBar"));

  const transcript = read("ui/src/components/pi/conversation/PiTranscript.tsx");
  assert.ok(transcript.includes("<PiSelectionToolbar"));

  const followUp = read("ui/src/components/pi/composer/PiFollowUpComposer.tsx");
  assert.ok(followUp.includes("pi-dropzone-active"));
  assert.ok(followUp.includes("pi-floating-bar"));
  assert.ok(followUp.includes("pi-composer-voice"));

  const emptyComposer = read("ui/src/components/pi/composer/PiEmptyComposer.tsx");
  assert.ok(emptyComposer.includes("data-pi-suggested-prompts"));

  const queuePanel = read("ui/src/components/pi/composer/PiQueuePanel.tsx");
  assert.ok(queuePanel.includes("<PiSegmentedControl"));

  const hub = read("ui/src/components/pi/shell/PiDeviceHub.tsx");
  assert.ok(hub.includes("<PiSkeleton"));
  assert.ok(hub.includes("<PiTagList"));
  assert.ok(hub.includes("<PiNumberTicker"));

  const hubRemote = read("ui/src/components/pi/shell/PiDeviceHubRemote.tsx");
  assert.ok(hubRemote.includes("<PiSegmentedControl"));
  assert.ok(hubRemote.includes("<PiSplitButton"));
  assert.ok(hubRemote.includes("<PiActionButton"));
  assert.ok(hubRemote.includes("<PiMiddleTruncate"));

  const filePane = read("ui/src/components/pi/conversation/PiFilePane.tsx");
  assert.ok(filePane.includes("<PiSegmentedControl"));

  const usage = read("ui/src/pi/usage/UsageActivityPage.tsx");
  assert.ok(usage.includes("<PiNumberTicker"));
  assert.ok(usage.includes("<PiSparkline"));
  assert.ok(usage.includes("<PiSkeleton"));

  const loginCard = read("ui/src/components/pi/shell/PiLoginCard.tsx");
  assert.ok(loginCard.includes("pi-edge-fade-x"));

  const noDevices = read("ui/src/components/pi/shell/PiNoDevices.tsx");
  assert.ok(noDevices.includes("<PiStepIndicator"));

  const settingsRemote = read("ui/src/pi/settings/pages/RemoteControllersSection.tsx");
  assert.ok(settingsRemote.includes("<PiSegmentedControl"));
  assert.ok(settingsRemote.includes("<PiMiddleTruncate"));
});

test("PiModelMenu clears thinking/params panel state on pick and on every menu close", () => {
  const modelMenu = read("ui/src/components/pi/composer/PiModelMenu.tsx");
  assert.ok(modelMenu.includes("MenuPresenceReset"), "MenuPresenceReset must clear transient state when MenuSurface unmounts");
  assert.ok(modelMenu.includes("<MenuPresenceReset onClose={resetTransientState} />"));
  const onThinkingBlock = modelMenu.slice(modelMenu.indexOf("onThinking={async"), modelMenu.indexOf("anchorEntry"));
  assert.match(
    onThinkingBlock,
    /if \(entryCurrent\(editingEntry\)\) \{[\s\S]*?onThinkingChange\?\.\(value\)[\s\S]*?setEditingKey\(null\)[\s\S]*?close\?\.\(\)/,
    "Picking a thinking level on the current model must clear editingKey and close the menu",
  );
  assert.match(
    onThinkingBlock,
    /onThinkingChange\?\.\(value,\s*\{\s*force:\s*true\s*\}\)[\s\S]*?setEditingKey\(null\)[\s\S]*?close\?\.\(\)/,
    "Picking a thinking level on another model must clear editingKey and close the menu",
  );
  // Hover-only explainer gating: opening the menu must NOT show explainer until mouse hovers a row
  assert.ok(modelMenu.includes("const [hoveredKey, setHoveredKey] = useState<string | null>(null)"));
  assert.ok(modelMenu.includes("if (!hoveredEntry) return null"));
  assert.ok(modelMenu.includes("onPointerLeave={() => setHoveredKey(null)}"));
  // Inline context + thinking meta badge positioned before ModelTail
  const metaIdx = modelMenu.indexOf('data-slot="pi-model-meta"');
  const tailIdx = modelMenu.indexOf("<ModelTail", metaIdx);
  assert.ok(metaIdx > 0 && tailIdx > metaIdx, "pi-model-meta must render to the left of ModelTail");
  // Edit panel supports Context, Thinking effort, and Options/Fast switch
  assert.ok(modelMenu.includes('data-slot="pi-model-context-single"'));
  assert.ok(modelMenu.includes('data-slot="pi-model-fast-toggle"'));
});

test("modelRowsOf & modelMenuEntriesOf resolve per-model thinking settings, uppercase context badges, and Fast variants", () => {
  assert.equal(contextWindowBadge(128000), "128K");
  assert.equal(contextWindowBadge(300000), "300K");
  assert.equal(contextWindowBadge(1000000), "1M");

  const rows = modelRowsOf(
    {
      defaultThinkingLevel: "medium",
      modelThinkingLevels: {
        "39api/deepseek-v4.1-flash": "max",
        "xing/glm-5.3": "high",
      },
      available: [
        { provider: "39api", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextWindow: 1000000, reasoning: true, thinkingLevels: ["off", "low", "high", "max"] },
        { provider: "xing", id: "glm-5.3", name: "glm-5.3", contextWindow: 128000, reasoning: true, thinkingLevels: ["off", "medium", "high"] },
        { provider: "p1", id: "opus-5.5", name: "Claude Opus 5.5", contextWindow: 300000, reasoning: true, thinkingLevels: ["low", "medium", "high", "max"] },
        { provider: "p1", id: "opus-5.5-1m", name: "Claude Opus 5.5", contextWindow: 1000000, reasoning: true, thinkingLevels: ["low", "medium", "high", "max"] },
        { provider: "p1", id: "opus-5.5-fast", name: "Claude Opus 5.5 Fast", contextWindow: 300000, reasoning: true, thinkingLevels: ["low", "medium", "high", "max"] },
        { provider: "p1", id: "opus-5.5-1m-fast", name: "Claude Opus 5.5 Fast", contextWindow: 1000000, reasoning: true, thinkingLevels: ["low", "medium", "high", "max"] },
      ],
    },
    { modelMeta: { provider: "p1", modelId: "opus-5.5-1m-fast" } },
  );

  assert.equal(rows[0].defaultThinkingLevel, "max");
  assert.equal(rows[1].defaultThinkingLevel, "high");
  assert.equal(rows[2].defaultThinkingLevel, "medium");

  const entries = modelMenuEntriesOf(rows);
  assert.equal(entries.length, 3);
  const opus = entries[2];
  assert.equal(opus.displayName, "Claude Opus 5.5");
  assert.equal(opus.hasContextVariants, true);
  assert.deepEqual(opus.variants.map((v) => v.contextWindow), [300000, 1000000]);
  assert.equal(opus.hasFastOption, true);
  assert.equal(opus.isFast, true);
  assert.equal(opus.fastToggleKey, "p1/opus-5.5-1m");
});

test("modelContextOptions prioritizes Pi official catalog, caps at official max, and falls back to custom only when unmatched", () => {
  assert.equal(formatTokenPresetLabel(1_000_000), "1M");
  assert.equal(formatTokenPresetLabel(1_048_576), "1M");
  assert.equal(formatTokenPresetLabel(131_072), "128K");
  assert.equal(normalizeModelIdForMatch("anthropic/claude-sonnet-4-5-20250929"), "claude-sonnet-4-5");

  const catalog = catalogModelSpecsOf({
    models: [
      { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200_000, maxTokens: 32_768 },
      { provider: "anthropic", id: "claude-opus-4-6-1m", name: "Claude Opus 4.6", contextWindow: 1_000_000, maxTokens: 64_000 },
      { provider: "openai", id: "gpt-4o", name: "GPT-4o", contextWindow: 128_000, maxTokens: 16_384 },
      { provider: "39api", id: "gpt-4o", name: "Proxy GPT-4o", contextWindow: 50_000, maxTokens: 4_096 },
    ],
  });

  // Tier 1: matches Pi's official catalog even when configured under a custom proxy provider (`39api`),
  // ignoring the custom provider's own overridden smaller cap.
  const gpt4oPlan = resolveModelContextOptions({ modelId: "gpt-4o", providerId: "39api", catalogModels: catalog });
  assert.equal(gpt4oPlan.source, "pi-catalog");
  assert.equal(gpt4oPlan.officialMax, 128_000);
  assert.equal(gpt4oPlan.allowCustom, false);
  assert.equal(gpt4oPlan.options.some((o) => o.value === CUSTOM_TOKEN_SENTINEL), false);
  assert.equal(gpt4oPlan.options[gpt4oPlan.options.length - 1].value, "128000");
  assert.ok(gpt4oPlan.options.every((o) => !o.tokens || o.tokens <= 128_000));

  // Multiple variants in Pi catalog (200K + 1M) -> official max 1M, includes 200K & 1M
  const opusPlan = resolveModelContextOptions({ modelId: "claude-opus-4-6", providerId: "39api", catalogModels: catalog });
  assert.equal(opusPlan.source, "pi-catalog");
  assert.equal(opusPlan.officialMax, 1_000_000);
  assert.equal(opusPlan.allowCustom, false);
  assert.ok(opusPlan.options.some((o) => o.tokens === 200_000));
  assert.ok(opusPlan.options.some((o) => o.tokens === 1_000_000 && o.label.includes("official max")));

  // Tier 2: brand-new / proxy model not in catalog -> official family fallback (deepseek-v4 -> 1M cap)
  const dsV4Plan = resolveModelContextOptions({ modelId: "deepseek-v4.1-flash-1017", providerId: "xing", catalogModels: catalog });
  assert.equal(dsV4Plan.source, "official-family");
  assert.equal(dsV4Plan.officialMax, 1_000_000);
  assert.equal(dsV4Plan.allowCustom, false);

  // Preserves an existing saved non-preset value without losing it
  const legacySaved = resolveModelContextOptions({ modelId: "gpt-4o", providerId: "39api", catalogModels: catalog, currentValue: 96_000 });
  assert.ok(legacySaved.options.some((o) => o.value === "96000" && o.label.includes("current")));

  // Collapses decimal 1,000,000 vs binary 1,048,576 so dropdown never shows duplicate "1M" rows
  const binaryCatalog = catalogModelSpecsOf({
    models: [
      { provider: "deepseek", id: "deepseek-v4.1-flash", contextWindow: 1_000_000 },
      { provider: "openrouter", id: "deepseek-v4.1-flash", contextWindow: 1_048_576 },
    ],
  });
  const deduped1M = resolveModelContextOptions({
    modelId: "deepseek-v4.1-flash",
    providerId: "39api",
    catalogModels: binaryCatalog,
    currentValue: 1_000_000,
  });
  assert.equal(deduped1M.options.filter((o) => o.label.startsWith("1M")).length, 1);
  assert.ok(deduped1M.options.some((o) => o.value === "1000000" && o.label === "1M (official max)"));

  // Tier 3: truly unknown model -> allows custom manual entry alongside common presets
  const customPlan = resolveModelContextOptions({ modelId: "my-local-finetune-7b", providerId: "local", catalogModels: catalog });
  assert.equal(customPlan.source, "custom");
  assert.equal(customPlan.officialMax, null);
  assert.equal(customPlan.allowCustom, true);
  assert.ok(customPlan.options.some((o) => o.value === CUSTOM_TOKEN_SENTINEL));

  const customOut = resolveModelOutputOptions({ modelId: "my-local-finetune-7b", providerId: "local", catalogModels: catalog });
  assert.equal(customOut.allowCustom, true);

  const configModals = read("ui/src/pi/settings/ConfigModals.tsx");
  assert.ok(configModals.includes("data-settings-model-context-select"));
  assert.ok(configModals.includes("data-settings-model-output-select"));
});

test("a delayed model catalog must preserve both manual limits and never advertise arbitrary saved values as maxima", () => {
  const catalogModels = [{ id: "private-1214", provider: "openai", contextWindow: 128000, maxTokens: 16384 }];
  const settings = { modelId: "private-1214", providerId: "proxy", catalogModels };
  const context = resolveModelContextOptions({ ...settings, currentValue: 129000 });
  assert.equal(context.officialMax, 128000);
  assert(context.options.some(row => row.tokens === 129000 && row.label.includes("current")));
  const output = resolveModelOutputOptions(settings);
  for (const [plan, current] of [[context, "96000"], [output, "12000"]]) {
    const original = plan.options.slice();
    const field = tokenPresetField(plan, current, true);
    assert.equal(field.value, CUSTOM_TOKEN_SENTINEL);
    assert.equal(field.options.filter(o => o.value === CUSTOM_TOKEN_SENTINEL).length, 1);
    assert.equal(field.aboveReference, false);
    assert.deepEqual(plan.options, original);
    assert.equal(tokenPresetField(plan, String(plan.officialMax), false).value, String(plan.officialMax));
    assert.equal(tokenPresetField(plan, "", false).value, "");
    assert.equal(tokenPresetField(plan, "400000", false).aboveReference, true);
  }
  assert.equal(formatTokenPresetLabel(393216), "384K");
  assert.equal(tokenPresetField(output, "8192", true).value, CUSTOM_TOKEN_SENTINEL);
});

test("device settings and pairing use the same status, including mobile line breaks", async () => {
  const { piDeviceStatusText, PI_ROW_MARKER_LABEL } = await import("../ui/src/components/pi/shared/format.ts");
  const { aDeviceRosterText, aDeviceRosterParts } = await import("../ui/src/components/pi/shell/pairing.ts");
  const now = Date.UTC(2026, 10, 1);
  for (const online of [true, false]) for (const auth of ["key", "token", "shared", null]) {
    const device = { online, auth, projects: ["/sample", "/demo"], paired: auth === "key", lastAttachAt: now - 60_000 };
    const parts = aDeviceRosterParts(device, now);
    assert.equal(parts[0], piDeviceStatusText(device, now));
    assert.equal(parts.join(" · "), aDeviceRosterText(device, now));
    assert.equal(parts.at(-1), "2 allowed directories");
  }
  assert.equal(PI_ROW_MARKER_LABEL.idle, null);
  assert.equal(PI_ROW_MARKER_LABEL.waiting, "Waiting for your response");
});

test("task counts respect host totals and diff language inference is shared", async () => {
  const { taskProgress, trayItemsOf } = await import("../ui/src/pi/model/tray.ts");
  const { langOf } = await import("../ui/src/components/pi/conversation/patch.ts");
  const taskList = [{ status: "completed" }, { status: "in_progress" }, { status: "pending" }];
  const remote = { total: 100, completed: 35 };
  assert.deepEqual(taskProgress(taskList), { done: 1, total: 3 });
  assert.deepEqual(taskProgress(taskList, remote), { done: 35, total: 100 });
  assert.equal(trayItemsOf({ taskList, taskProgress: remote }).find(row => row.kind === "tasks").label, "Tasks 35/100");
  for (const [file, lang] of [["App.tsx", "tsx"], ["index.MTS", "ts"], ["bridge.CJS", "js"], ["test.mjs", "js"], ["README", "text"]]) {
    assert.equal(langOf(file), lang);
  }
});
