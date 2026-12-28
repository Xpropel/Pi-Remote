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

function withNavigator(value, fn) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  if (value === undefined) {
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true })
  } else {
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
  }
  try {
    return fn()
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
}

function withNavigatorLanguage(language, fn) {
  return withNavigator({ language }, fn)
}

const { ZH_CN } = await jiti.import(path.join(root, 'src/i18n/zh-CN.ts'))
const { JA } = await jiti.import(path.join(root, 'src/i18n/ja.ts'))
const { KO } = await jiti.import(path.join(root, 'src/i18n/ko.ts'))
const { ES } = await jiti.import(path.join(root, 'src/i18n/es.ts'))
const { FR } = await jiti.import(path.join(root, 'src/i18n/fr.ts'))
const { matchLanguageTag, detectSystemLanguage, resolveLanguage, readLanguage, installLanguageSync, SUPPORTED_LANGUAGES } = await (async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: { languages: ['en-US'], language: 'en-US' }, configurable: true })
  try {
    return await jiti.import(path.join(root, 'src/i18n/locale.ts'))
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
})()
const { resolveSpeechLocale } = await jiti.import(path.join(root, 'src/platform/voice.ts'))
const { resetSettingsPrefs } = await jiti.import(path.join(root, 'src/pi/settings/model.ts'))
const { CATALOGS, translate, template, registerCatalog, loadCatalog } = await jiti.import(path.join(root, 'src/i18n/index.ts'))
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

test('the interface uses a valid saved preference or English regardless of device language', () => {
  withNavigator({ languages: ['fr-FR'], language: 'fr-FR' }, () => {
    for (const language of SUPPORTED_LANGUAGES) assert.equal(resolveLanguage(language), language)
    for (const invalid of [undefined, null, '', 'auto', 'invalid', 'zh-TW', 'constructor', ['zh-CN']]) {
      assert.equal(resolveLanguage(invalid), 'en')
    }
  })
  withNavigator(undefined, () => {
    for (const language of SUPPORTED_LANGUAGES) assert.equal(resolveLanguage(language), language)
    for (const invalid of [undefined, null, '', 'auto', 'invalid', 'zh-TW', 'constructor', ['zh-CN']]) {
      assert.equal(resolveLanguage(invalid), 'en')
    }
  })
  assert.equal(resetSettingsPrefs().language, 'en')
})

test('matchLanguageTag and detectSystemLanguage normalize supported locales, map zh variants, and skip unsupported entries', () => {
  const tagCases = [
    ['en', 'en'], ['en-US', 'en'], ['en-GB', 'en'], ['EN_au', 'en'],
    ['zh', 'zh-CN'], ['zh-CN', 'zh-CN'], ['zh_CN', 'zh-CN'], ['zh-SG', 'zh-CN'],
    ['zh-TW', 'zh-CN'], ['zh-HK', 'zh-CN'], ['zh-MO', 'zh-CN'],
    ['zh-Hant', 'zh-CN'], ['zh-Hant-TW', 'zh-CN'], ['zh-Hant-HK', 'zh-CN'],
    ['zh-Hans', 'zh-CN'], ['  ZH_tw  ', 'zh-CN'],
    ['ja', 'ja'], ['ja-JP', 'ja'], ['JA_jp', 'ja'],
    ['ko', 'ko'], ['ko-KR', 'ko'], ['ko_KR', 'ko'],
    ['es', 'es'], ['es-ES', 'es'], ['es-MX', 'es'], ['es-419', 'es'], ['es_AR', 'es'],
    ['fr', 'fr'], ['fr-FR', 'fr'], ['fr-CA', 'fr'], ['fr_BE', 'fr'],
    ['de', null], ['de-DE', null], ['pt-BR', null], ['ru-RU', null],
    ['esc', null], ['english', null], ['frank', null], ['koto', null], ['zho', null],
    ['de-fr', null], ['', null], ['   ', null], [null, null], [undefined, null], [123, null],
  ]
  for (const [input, expected] of tagCases) {
    assert.equal(matchLanguageTag(input), expected, String(input))
  }

  const navCases = [
    [undefined, 'en'],
    [null, 'en'],
    [{}, 'en'],
    [{ languages: [], language: '' }, 'en'],
    [{ languages: ['de-DE', 'pt-BR'], language: 'de-DE' }, 'en'],
    [{ languages: ['de-DE', 'fr-FR'], language: 'en-US' }, 'fr'],
    [{ languages: ['', '   ', null, 42, 'de-DE', 'zh-HK', 'en-US'], language: 'en-US' }, 'zh-CN'],
    [{ languages: ['zh-TW', 'en-US'], language: 'zh-TW' }, 'zh-CN'],
    [{ languages: ['zh-MO'], language: 'en-US' }, 'zh-CN'],
    [{ languages: ['zh-Hant-HK'], language: 'en-US' }, 'zh-CN'],
    [{ languages: ['zh_CN'], language: 'zh_CN' }, 'zh-CN'],
    [{ languages: ['ja-JP'], language: 'ja-JP' }, 'ja'],
    [{ languages: ['ko-KR'], language: 'ko-KR' }, 'ko'],
    [{ languages: ['es-419'], language: 'es-419' }, 'es'],
    [{ languages: ['de-DE'], language: 'ja-JP' }, 'ja'],
    [{ languages: [], language: 'ko-KR' }, 'ko'],
    [{ language: 'zh-TW' }, 'zh-CN'],
    [{ language: 'fr_CA' }, 'fr'],
    [{ languages: 'fr-FR', language: 'de-DE' }, 'en'],
  ]
  for (const [nav, expected] of navCases) {
    withNavigator(nav, () => {
      assert.equal(detectSystemLanguage(nav), expected, JSON.stringify(nav))
      assert.equal(detectSystemLanguage(), expected, `global ${JSON.stringify(nav)}`)
    })
  }

  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get() { throw new Error('navigator denied') },
    })
    assert.equal(detectSystemLanguage(), 'en')
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
})

test('ui/index.html first-frame script and boot recovery match locale.ts across saved, system, and error matrix', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
  const scripts = [...html.matchAll(/<script[^>]*>([^]*?)<\/script>/g)].map(m => m[1])
  const langScript = scripts[0]
  const recoveryScript = scripts[2]
  const saved = language => JSON.stringify({ v: 1, prefs: { language } })

  const storageCases = [
    null,
    '',
    'null',
    '{broken',
    saved(undefined),
    saved(''),
    saved('zh-TW'),
    saved('constructor'),
    saved(['zh-CN']),
    JSON.stringify({ v: 999, prefs: { language: 'zh-CN' } }),
    JSON.stringify({ v: 1, prefs: [] }),
    JSON.stringify({ v: 1, prefs: null }),
    new Error('denied'),
    ...SUPPORTED_LANGUAGES.map(lang => saved(lang)),
  ]
  const navigatorCases = [
    [undefined, 'en'],
    [{ language: 'zh-CN' }, 'zh-CN'],
    [{ languages: ['zh-TW', 'en-US'], language: 'zh-TW' }, 'zh-CN'],
    [{ languages: ['zh-HK'], language: 'en-US' }, 'zh-CN'],
    [{ languages: ['zh-MO'], language: 'zh-MO' }, 'zh-CN'],
    [{ languages: ['zh-Hant-TW'], language: 'zh-Hant-TW' }, 'zh-CN'],
    [{ languages: ['zh_CN'], language: 'zh_CN' }, 'zh-CN'],
    [{ languages: ['ja-JP'], language: 'ja-JP' }, 'ja'],
    [{ languages: ['ko-KR'], language: 'ko-KR' }, 'ko'],
    [{ languages: ['es-MX'], language: 'es-MX' }, 'es'],
    [{ languages: ['de-DE', 'fr-FR'], language: 'de-DE' }, 'fr'],
    [{ languages: ['de-DE', 'pt-BR'], language: 'de-DE' }, 'en'],
    [{ languages: ['en-GB'], language: 'en-GB' }, 'en'],
    [{ languages: ['de-DE'], language: 'ja-JP' }, 'ja'],
  ]

  const verifyPage = fs.readFileSync(path.join(root, '../deploy/verify.js'), 'utf8')
  const verifyMatch = verifyPage.match(/(function resolveLang[\s\S]*?\n\})/)
  assert.ok(verifyMatch, 'missing deploy/verify.js language resolver')
  const verifyI18n = Object.fromEntries(SUPPORTED_LANGUAGES.map((lang) => [lang, {}]))

  const originalWindow = globalThis.window
  try {
    for (const [nav, systemExpected] of navigatorCases) {
      withNavigator(nav, () => {
        assert.equal(detectSystemLanguage(), systemExpected)
        for (const raw of storageCases) {
          const parsedSaved = (() => {
            if (raw instanceof Error || raw === null) return null
            try {
              const env = JSON.parse(raw)
              if (env?.v === 1 && env.prefs && typeof env.prefs === 'object' && !Array.isArray(env.prefs)) {
                return SUPPORTED_LANGUAGES.includes(env.prefs.language) ? env.prefs.language : null
              }
            } catch {}
            return null
          })()
          const expected = parsedSaved ?? "en"
          const localStorage = { getItem(key) {
            if (raw instanceof Error) throw raw
            return key === 'pi_remote_pi_settings_v2' ? raw : null
          } }
          globalThis.window = { localStorage }
          const runtimeLang = readLanguage()
          assert.equal(runtimeLang, expected, `readLanguage ${JSON.stringify(nav)} / ${String(raw)}`)
          const document = { documentElement: {}, getElementById: () => ({ addEventListener() {} }) }
          const vmWindow = { localStorage }
          runInNewContext(langScript, { document, window: vmWindow, navigator: nav })
          assert.equal(document.documentElement.lang, runtimeLang, `index.html parity ${JSON.stringify(nav)} / ${String(raw)}`)
          const verifyLang = runInNewContext(verifyMatch[1] + '\nresolveLang();', {
            I18N: verifyI18n,
            localStorage,
            navigator: nav,
          })
          assert.equal(verifyLang, runtimeLang, `verify.html parity ${JSON.stringify(nav)} / ${String(raw)}`)
        }
      })
    }
  } finally { globalThis.window = originalWindow }

  // Verify boot recovery copy selects the resolved language and resists prototype keys.
  const recoveryCases = [
    [null, { languages: ['zh-TW'], language: 'zh-TW' }, 'Reload'],
    [saved('zh-CN'), { language: 'en-US' }, '重新加载'],
    [saved('fr'), { languages: ['de-DE', 'fr-FR'], language: 'de-DE' }, 'Recharger'],
    [saved('ja'), { languages: ['ja-JP'], language: 'ja-JP' }, '再読み込み'],
    [saved('ko'), { languages: ['ko-KR'], language: 'ko-KR' }, '새로고침'],
    [saved('es'), { languages: ['es-ES'], language: 'es-ES' }, 'Volver a cargar'],
    [null, { languages: ['de-DE', 'pt-BR'], language: 'de-DE' }, 'Reload'],
    [saved('en'), { languages: ['zh-CN'], language: 'zh-CN' }, 'Reload'],
  ]
  for (const [raw, nav, expectedButton] of recoveryCases) {
    const p = { textContent: '' }
    const button = { textContent: '', addEventListener() {} }
    const issue = { hidden: true, querySelector: (sel) => (sel === 'p' ? p : button) }
    const splash = { dataset: {}, removeAttribute() {} }
    const listeners = new Map()
    const document = {
      documentElement: { lang: '' },
      getElementById: (id) => (id === 'pi-boot-splash' ? splash : id === 'pi-boot-issue' ? issue : null),
      addEventListener() {},
    }
    const vmWindow = {
      localStorage: { getItem: (key) => (key === 'pi_remote_pi_settings_v2' ? raw : null) },
      location: { reload() {} },
      setTimeout: () => 1,
      clearTimeout() {},
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener() {},
    }
    runInNewContext(langScript, { document, window: vmWindow, navigator: nav })
    runInNewContext(recoveryScript, { document, window: vmWindow })
    listeners.get('pi-boot-error')()
    assert.equal(button.textContent, expectedButton, `${JSON.stringify(nav)} / ${String(raw)}`)
    assert.equal(issue.hidden, false)
  }

  // Prototype property guard for documentElement.lang.
  {
    const p = { textContent: '' }
    const button = { textContent: '', addEventListener() {} }
    const issue = { hidden: true, querySelector: (sel) => (sel === 'p' ? p : button) }
    const splash = { dataset: {}, removeAttribute() {} }
    const listeners = new Map()
    const document = {
      documentElement: { lang: 'constructor' },
      getElementById: (id) => (id === 'pi-boot-splash' ? splash : id === 'pi-boot-issue' ? issue : null),
      addEventListener() {},
    }
    const vmWindow = {
      location: { reload() {} },
      setTimeout: () => 1,
      clearTimeout() {},
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener() {},
    }
    runInNewContext(recoveryScript, { document, window: vmWindow })
    listeners.get('pi-boot-error')()
    assert.equal(button.textContent, 'Reload')
  }
})

test('language changes update document language and reload on same-tab/cross-tab events', () => {
  const previous = { window: globalThis.window, document: globalThis.document }
  let raw = JSON.stringify({ v: 1, prefs: { language: 'en' } }), throws = false, reloads = 0
  const listeners = new Map()
  withNavigatorLanguage('en-US', () => {
    globalThis.window = {
      localStorage: { getItem: () => { if (throws) throw new Error('denied'); return raw } },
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
      raw = JSON.stringify({ v: 1, prefs: { language: 'zh-CN' } })
      listeners.get('storage')({ key: 'irrelevant' })
      assert.equal(reloads, 0)
      listeners.get('pi-remote:settings-prefs')()
      listeners.get('storage')({ key: 'pi_remote_pi_settings_v2' })
      assert.equal(reloads, 2)
      // Storage read errors must not trigger a reload loop.
      throws = true
      listeners.get('storage')({ key: 'pi_remote_pi_settings_v2' })
      assert.equal(reloads, 2)
      throws = false
      // Clearing storage keeps an English tab in English even on a Chinese system.
      raw = null
      withNavigatorLanguage('zh-CN', () => {
        listeners.get('storage')({ key: null })
      })
      assert.equal(reloads, 2)
      dispose()
      assert.equal(listeners.size, 0)
    } finally { Object.assign(globalThis, previous) }
  })
})

test('resolveSpeechLocale follows resolved app language and falls back to en-US', () => {
  const previous = { window: globalThis.window, document: globalThis.document }
  try {
    globalThis.document = undefined
    globalThis.window = undefined
    const navCases = [
      [{ language: 'zh-TW' }, 'zh-CN'],
      [{ languages: ['zh-HK', 'en-US'], language: 'en-US' }, 'zh-CN'],
      [{ language: 'ja-JP' }, 'ja-JP'],
      [{ language: 'ko-KR' }, 'ko-KR'],
      [{ languages: ['de-DE', 'fr-CA'], language: 'de-DE' }, 'fr-FR'],
      [{ language: 'es-419' }, 'es-ES'],
      [{ languages: ['de-DE', 'pt-BR'], language: 'de-DE' }, 'en-US'],
      [undefined, 'en-US'],
    ]
    for (const [nav, expected] of navCases) {
      withNavigator(nav, () => {
        assert.equal(resolveSpeechLocale(), expected, JSON.stringify(nav))
        assert.equal(resolveSpeechLocale('auto'), expected, JSON.stringify(nav))
        assert.equal(resolveSpeechLocale('   '), expected, `blank ${JSON.stringify(nav)}`)
      })
    }

    // Saved preference overrides system language when document is absent or documentElement.lang is empty.
    globalThis.window = { localStorage: { getItem: () => JSON.stringify({ v: 1, prefs: { language: 'es' } }) } }
    withNavigator({ language: 'zh-CN' }, () => {
      assert.equal(resolveSpeechLocale(), 'es-ES')
      globalThis.document = { documentElement: { lang: '' } }
      assert.equal(resolveSpeechLocale(), 'es-ES')
      // Active documentElement.lang wins when populated.
      globalThis.document = { documentElement: { lang: 'ko' } }
      assert.equal(resolveSpeechLocale(), 'ko-KR')
      assert.equal(resolveSpeechLocale('auto'), 'zh-CN', 'device speech follows the device even when the interface changes')
      // Explicit argument overrides document, saved preference, and navigator.
      assert.equal(resolveSpeechLocale('fr'), 'fr-FR')
      assert.equal(resolveSpeechLocale('zh-TW'), 'zh-CN')
      assert.equal(resolveSpeechLocale('unknown'), 'en-US')
    })
  } finally {
    Object.assign(globalThis, previous)
  }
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

test('repeated template calls render fresh values without retaining or reinterpreting earlier text', () => {
  const render = (label, number) => template`Name ${label} / ${number}`
  assert.equal(render('München', 1), 'Name München / 1')
  assert.equal(render('会话 {1}', 2), 'Name 会话 {1} / 2')
  assert.equal(render('$&', 0), 'Name $& / 0')
  assert.equal(translate('Keep {0} literal', [], 'en'), 'Keep {0} literal')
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
