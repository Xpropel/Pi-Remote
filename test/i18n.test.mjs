import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { runInNewContext } from 'node:vm'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
const require = createRequire(import.meta.url)
const ts = require('../ui/node_modules/typescript')
const root = fileURLToPath(new URL('../ui/', import.meta.url))
const jiti = createJiti(import.meta.url, { interopDefault: false })

function withNavigatorLanguage(language, fn) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: { language }, configurable: true })
  try {
    return fn()
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
}

const { ZH_CN } = await jiti.import(path.join(root, 'src/i18n/zh-CN.ts'))
const { JA } = await jiti.import(path.join(root, 'src/i18n/ja.ts'))
const { KO } = await jiti.import(path.join(root, 'src/i18n/ko.ts'))
const { ES } = await jiti.import(path.join(root, 'src/i18n/es.ts'))
const { FR } = await jiti.import(path.join(root, 'src/i18n/fr.ts'))
const { resolveLanguage, readLanguage, installLanguageSync, SUPPORTED_LANGUAGES } = await jiti.import(path.join(root, 'src/i18n/locale.ts'))
const { loadSettingsLocal, resetSettingsPrefs } = await jiti.import(path.join(root, 'src/pi/settings/model.ts'))
const { CATALOGS, translate, registerCatalog, loadCatalog } = await jiti.import(path.join(root, 'src/i18n/index.ts'))
const { localizeServerMessage, localizeOptionLabel, SERVER_MESSAGE_EXACT_KEYS, SERVER_MESSAGE_TEMPLATE_KEYS } = await jiti.import(path.join(root, 'src/i18n/serverMessages.ts'))
for (const [lang, dict] of Object.entries({ 'zh-CN': ZH_CN, ja: JA, ko: KO, es: ES, fr: FR })) registerCatalog(lang, dict)
const { piI18n } = await jiti.import(path.join(root, 'i18n-plugin.ts'))

function evaluateDialogCard(lang = 'en') {
  const code = fs.readFileSync(path.join(root, 'src/pi/model/dialogCard.ts'), 'utf8')
  const input = code.replace(/^import\s+\{[^}]+\}\s+from\s+["'][^"']+["']\s*$/m, '')
  const compiled = ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText
  const exports = {}
  const boundT = (source, values = []) => translate(source, values, lang)
  const boundTpl = (parts, ...values) => {
    const source = parts.reduce((message, part, index) => message + (index ? `{${index - 1}}` : '') + part, '')
    return translate(source, values, lang)
  }
  new Function('t', 'tpl', 'exports', compiled)(boundT, boundTpl, exports)
  return exports
}

test('only a supported saved preference overrides the English default', () => {
  for (const language of SUPPORTED_LANGUAGES) assert.equal(resolveLanguage(language), language)
  for (const invalid of [undefined, null, '', 'auto', 'invalid', 'constructor', ['zh-CN']]) {
    assert.equal(resolveLanguage(invalid), 'en')
  }
  assert.equal(resetSettingsPrefs().language, 'en')
})

test('first paint, deployment verification, settings and runtime agree on a Chinese device', () => {
  const scripts = ['index.html', '../deploy/verify.html'].map(file => {
    const html = fs.readFileSync(path.join(root, file), 'utf8')
    return html.match(/<script[^>]*>([^]*?)<\/script>/)[1]
  })
  const saved = language => JSON.stringify({ v: 1, prefs: { language } })
  const cases = [
    [null, 'en'], ['{broken', 'en'], [saved(undefined), 'en'], [saved('constructor'), 'en'],
    [saved(['zh-CN']), 'en'], [JSON.stringify({ v: 999, prefs: { language: 'zh-CN' } }), 'en'],
    [new Error('denied'), 'en'], ...SUPPORTED_LANGUAGES.map(lang => [saved(lang), lang]),
  ]
  const original = globalThis.window
  withNavigatorLanguage('zh-CN', () => {
    try {
      for (const [raw, expected] of cases) {
        const localStorage = { getItem(key) {
          if (raw instanceof Error) throw raw
          return key === 'pi_remote_pi_settings_v2' ? raw : null
        } }
        globalThis.window = { localStorage }
        assert.equal(readLanguage(), expected)
        assert.equal(loadSettingsLocal(localStorage).prefs.language, expected)
        for (const script of scripts) {
          const document = { documentElement: {}, getElementById: () => ({ addEventListener() {} }) }
          runInNewContext(script, { document, window, navigator, localStorage, URLSearchParams, location: new URL('https://example.test/') })
          assert.equal(document.documentElement.lang, expected)
        }
      }
    } finally { globalThis.window = original }
  })
})

test('language changes update document language and reload on same-tab/cross-tab events', () => {
  const previous = { window: globalThis.window, document: globalThis.document }
  let saved = 'en', reloads = 0
  const listeners = new Map()
  withNavigatorLanguage('en-US', () => {
    globalThis.window = {
      localStorage: { getItem: () => JSON.stringify({ v: 1, prefs: { language: saved } }) },
      location: { reload: () => reloads++ },
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: (name) => listeners.delete(name),
    }
    globalThis.document = { documentElement: { lang: '' } }
    try {
      const dispose = installLanguageSync()
      assert.equal(document.documentElement.lang, 'en')
      listeners.get('pi-remote:settings-prefs')()
      assert.equal(reloads, 0)
      saved = 'zh-CN'
      listeners.get('storage')({ key: 'irrelevant' })
      assert.equal(reloads, 0)
      listeners.get('pi-remote:settings-prefs')()
      listeners.get('storage')({ key: 'pi_remote_pi_settings_v2' })
      assert.equal(reloads, 2)
      dispose()
      assert.equal(listeners.size, 0)
    } finally { Object.assign(globalThis, previous) }
  })
})

test('English is the source language with no en.ts catalog and piI18n is a no-op plugin', () => {
  assert.equal(fs.existsSync(path.join(root, 'src/i18n/en.ts')), false)
  assert.equal(fs.existsSync(path.join(root, 'src/i18n/zh-CN.ts')), true)
  assert.equal(CATALOGS.en, undefined)
  assert.deepEqual(piI18n(), { name: 'pi-source-i18n' })
})

test('ZH_CN catalog uses English source keys, preserves all placeholders, and has non-empty translations', () => {
  const fullwidthPunctRe = /[，。！？；：（）「」『』、【】《》]/
  assert.ok(Object.keys(ZH_CN).length > 2000)
  for (const [english, chinese] of Object.entries(ZH_CN)) {
    assert.ok(english.trim(), `empty key for: ${chinese}`)
    assert.ok(!/\p{Script=Han}/u.test(english), `source key leaked Han: ${english}`)
    assert.ok(!fullwidthPunctRe.test(english), `source key leaked CJK punctuation: ${english}`)
    assert.ok(chinese.trim(), `empty translation for: ${english}`)
    assert.deepEqual((chinese.match(/\{\d+\}/g) ?? []).sort(), (english.match(/\{\d+\}/g) ?? []).sort(), english)
  }
})

test('interpolation preserves user content, braces, code, and unknown messages', () => {
  assert.equal(translate('Connected', [], 'en'), 'Connected')
  assert.equal(translate('Connected', [], 'zh-CN'), ZH_CN['Connected'])
  const name = 'User {0} <script>alert(1)</script>'
  assert.equal(translate('{0} offline', [name], 'en'), name + ' offline')
  assert.equal(translate('{0} offline', [name], 'zh-CN'), ZH_CN['{0} offline'].replace('{0}', name))
  assert.equal(translate('not in catalog {0}', ['unchanged'], 'zh-CN'), 'not in catalog unchanged')
  assert.equal(translate('__proto__', [], 'zh-CN'), '__proto__')
  assert.equal(translate(' Connected ', [], 'zh-CN'), ` ${ZH_CN['Connected']} `)
})

test('approval bridge values remain pure English protocol values and localize via explicit t()/tpl()', () => {
  const gateEn = evaluateDialogCard('en')
  const options = ['Allow once', 'Allow for this session', 'Deny']
  assert.equal(gateEn.dialogIsApproval({ kind: 'select', options }), true)
  assert.equal(gateEn.dialogIsApproval({ kind: 'select', options: ['Yes', 'No'] }), false)
  assert.equal(gateEn.ASK_FREE_TEXT_SENTINEL, 'Other (type your own)...')
  assert.deepEqual(options, ['Allow once', 'Allow for this session', 'Deny'])
  assert.equal(translate(options[0], [], 'en'), 'Allow once')
  assert.equal(translate(options[2], [], 'en'), 'Deny')
  assert.deepEqual(gateEn.approvalPartsOf({ title: 'Allow edit outside the workspace? /tmp/user-file' }), {
    question: 'Allow edit outside the workspace?', command: '/tmp/user-file',
  })
  assert.deepEqual(gateEn.approvalPartsOf({ title: 'Allow bash? echo ok', message: 'echo ok\necho next' }), {
    question: 'Allow bash?', command: 'echo ok\necho next',
  })
})

test('all non-English language catalogs share the English key set and preserve placeholders', async () => {
  const catalogs = { ja: JA, ko: KO, es: ES, fr: FR }
  const nonHanLanguages = new Set(['ko', 'es', 'fr'])
  const fullwidthPunctRe = /[，。！？；：（）「」『』、【】《》]/
  const sourceKeys = Object.keys(ZH_CN).sort()
  for (const [language, catalog] of Object.entries(catalogs)) {
    assert.deepEqual(Object.keys(catalog).sort(), sourceKeys, language)
    for (const [source, text] of Object.entries(catalog)) {
      assert.ok(text.trim(), `${language}: ${source}`)
      if (nonHanLanguages.has(language)) {
        assert.ok(!/\p{Script=Han}/u.test(text), `${language} leaked Han: ${source}`)
        assert.ok(!fullwidthPunctRe.test(text), `${language} leaked CJK punctuation: ${source} => ${text}`)
      }
      assert.deepEqual((text.match(/\{\d+\}/g) ?? []).sort(), (source.match(/\{\d+\}/g) ?? []).sort(), `${language}: ${source}`)
    }
  }
  await loadCatalog('en')
  await loadCatalog('ja')
  assert.equal(translate('Connected', [], 'en'), 'Connected')
  assert.equal(translate('Connected', [], 'zh-CN'), ZH_CN['Connected'])
  assert.equal(translate('Connected', [], 'ja'), JA['Connected'])
  assert.equal(translate('Connected', [], 'ko'), KO['Connected'])
  assert.equal(translate('Connected', [], 'es'), ES['Connected'])
  assert.equal(translate('Connected', [], 'fr'), FR['Connected'])
  assert.equal(translate('not in catalog {0}', ['x'], 'ja'), 'not in catalog x')

  // 6-language runtime checks for approvalPartsOf
  const expectedBash = {
    en: 'Allow bash?',
    'zh-CN': ZH_CN['Allow {0}?'].replace('{0}', 'bash'),
    ja: JA['Allow {0}?'].replace('{0}', 'bash'),
    ko: KO['Allow {0}?'].replace('{0}', 'bash'),
    es: ES['Allow {0}?'].replace('{0}', 'bash'),
    fr: FR['Allow {0}?'].replace('{0}', 'bash'),
  }
  const expectedOutside = {
    en: 'Allow write outside the workspace?',
    'zh-CN': ZH_CN['Allow {0} outside the workspace?'].replace('{0}', 'write'),
    ja: JA['Allow {0} outside the workspace?'].replace('{0}', 'write'),
    ko: KO['Allow {0} outside the workspace?'].replace('{0}', 'write'),
    es: ES['Allow {0} outside the workspace?'].replace('{0}', 'write'),
    fr: FR['Allow {0} outside the workspace?'].replace('{0}', 'write'),
  }
  for (const lang of ['en', 'zh-CN', 'ja', 'ko', 'es', 'fr']) {
    const gate = evaluateDialogCard(lang)
    assert.deepEqual(
      gate.approvalPartsOf({ title: 'Allow bash? echo ok' }),
      { question: expectedBash[lang], command: 'echo ok' },
      `approvalPartsOf bash in ${lang}`,
    )
    assert.deepEqual(
      gate.approvalPartsOf({ title: 'Allow write outside the workspace? /tmp/a' }),
      { question: expectedOutside[lang], command: '/tmp/a' },
      `approvalPartsOf outside in ${lang}`,
    )
  }
})

test('serverMessages localizes English relay and extension messages across all non-English languages', () => {
  for (const key of [...SERVER_MESSAGE_EXACT_KEYS, ...SERVER_MESSAGE_TEMPLATE_KEYS]) {
    assert.ok(Object.hasOwn(ZH_CN, key), `Missing ZH_CN entry for server message key: ${key}`)
  }
  const samples = [
    'Authentication did not complete within 10 seconds',
    'Local execution timed out (15s)',
    'Android Tablet · App',
    'Takes effect after restarting pi. Running /reload in the local TUI reloads settings and extensions, but startup settings (theme, TUI mode, etc.) still require a restart.',
    'Configured (****1234)',
    'Command is too long (5000 chars, limit 4000); not executed',
    'Speech recognition provider "Alibaba Cloud Bailian" has no API key configured',
    'Upstream authentication failed (HTTP 401): invalid key',
    'Rename failed: permission denied (EACCES)',
    'Setting model must be a string array or null',
    'output\n...[remote mirror truncated 120 chars]',
    '...[first 80 chars omitted]\noutput',
  ]
  const nonHanRe = /[\p{Script=Han}，。！？；：（）「」『』、【】《》]/u
  for (const raw of samples) {
    assert.equal(localizeServerMessage(raw, 'en'), raw)
  }
  for (const lang of ['zh-CN', 'ja', 'ko', 'es', 'fr']) {
    for (const raw of samples) {
      const out = localizeServerMessage(raw, lang)
      assert.notEqual(out, raw, `${lang} did not localize: ${raw}`)
      if (lang === 'ko' || lang === 'es' || lang === 'fr') {
        assert.ok(!nonHanRe.test(out), `${lang} leaked Han/CJK punct: ${raw} => ${out}`)
      }
    }
    assert.equal(localizeServerMessage('macOS · Web', lang), 'macOS · Web')
    const rec = localizeOptionLabel('Option A (Recommended)', lang)
    assert.ok(rec.startsWith('Option A') && rec !== 'Option A (Recommended)', `${lang} did not localize recommended suffix: ${rec}`)
    if (lang === 'ko' || lang === 'es' || lang === 'fr') {
      assert.ok(!nonHanRe.test(rec), `${lang} leaked Han/CJK punct in option: ${rec}`)
    }
  }
  assert.equal(localizeServerMessage('plain English user error: boom', 'en'), 'plain English user error: boom')
  assert.equal(localizeServerMessage('plain English user error: boom', 'zh-CN'), 'plain English user error: boom')
  assert.equal(localizeOptionLabel('Option A (Recommended)', 'en'), 'Option A (Recommended)')
})
