// The browser, relay and worker use the same executable JSON schemas.
// Keep this module platform-neutral. Node loads it without a build step.
type Json = Record<string, unknown>
type Check = (value: unknown) => boolean
export type Schema<T = unknown> = { readonly json: Json; is: (value: unknown) => value is T }
export type Infer<S> = S extends Schema<infer T> ? T : never
const rule = <T,>(json: Json, is: Check): Schema<T> => ({ json, is: is as Schema<T>["is"] })

export const components: Record<string, Json> = Object.create(null)
export function model<T>(name: string, shape: Schema<T>): Schema<T> {
  if (Object.hasOwn(components, name)) throw new Error("Repeated schema " + name)
  components[name] = shape.json
  return { json: { $ref: "#/components/schemas/" + name }, is: shape.is }
}

export const objectValue = (value: unknown): value is Record<string, unknown> => (
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype)
)
export const bool = rule<boolean>({ type: "boolean" }, v => typeof v === "boolean")
export const integer = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) =>
  rule<number>({ type: "integer", minimum, maximum }, v =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= minimum && v <= maximum)

export function literal<const T extends boolean | null | string | number>(constant: T) {
  return rule<T>({ const: constant }, value => value === constant)
}
export function choice<const Values extends readonly string[]>(...values: Values) {
  const set = new Set<string>(values)
  return rule<Values[number]>({ type: "string", enum: values }, value => typeof value === "string" && set.has(value))
}

const encoder = new TextEncoder()
export function utf8Length(value: string) {
  return /[\u0080-\uffff]/.test(value) ? encoder.encode(value).byteLength : value.length
}
export function string(options: { min?: number; max?: number; bytes?: number; pattern?: RegExp } = {}) {
  const { min = 0, max, bytes, pattern } = options
  const json: Json = { type: "string" }
  if (min) json.minLength = min
  if (max !== undefined) {
    json.maxLength = max
    json["x-maxUtf16Units"] = max
  }
  if (bytes !== undefined) json["x-maxUtf8Bytes"] = bytes
  if (pattern) json.pattern = pattern.source
  return rule<string>(json, value => {
    if (typeof value !== "string" || value.length < min || (max !== undefined && value.length > max)) return false
    // SQLite's text binding cannot round-trip NUL or unpaired surrogates.
    if (value.includes("\0") || /[\uD800-\uDFFF]/u.test(value) || (pattern && !pattern.test(value))) return false
    return bytes === undefined || value.length * 3 <= bytes || (value.length <= bytes && utf8Length(value) <= bytes)
  })
}

export function union<const Choices extends readonly Schema[]>(...choices: Choices) {
  return rule<Infer<Choices[number]>>({ oneOf: choices.map(entry => entry.json) },
    value => choices.some(entry => entry.is(value)))
}
export function nullable<T>(shape: Schema<T>) {
  return rule<T | null>({ anyOf: [shape.json, { type: "null" }] }, value => value === null || shape.is(value))
}
export function array<T>(entry: Schema<T>, maxItems: number, minItems = 0) {
  return rule<T[]>({ type: "array", items: entry.json, minItems, maxItems }, value =>
    Array.isArray(value) && value.length >= minItems && value.length <= maxItems && value.every(entry.is))
}
export function dictionary<T>(key: Schema<string>, entry: Schema<T>, maxProperties: number, minProperties = 0) {
  return rule<Record<string, T>>({
    type: "object", propertyNames: key.json, additionalProperties: entry.json, maxProperties, minProperties,
  }, value => {
    if (!objectValue(value)) return false
    const names = Object.keys(value)
    return names.length >= minProperties && names.length <= maxProperties &&
      names.every(name => key.is(name) && entry.is(value[name]))
  })
}

type Optional<T> = Schema<T> & { optional: true }
export function optional<T>(entry: Schema<T>): Optional<T> {
  return { ...entry, optional: true }
}
type Properties = Record<string, Schema>
type OptionalKeys<S extends Properties> = { [K in keyof S]: S[K] extends Optional<unknown> ? K : never }[keyof S]
type ObjectType<S extends Properties> = {
  [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]>
} & {
  [K in OptionalKeys<S>]?: Infer<S[K]>
}
export function object<S extends Properties>(shape: S) {
  const entries = Object.entries(shape)
  const required = entries.filter(([, field]) => !("optional" in field)).map(([name]) => name)
  const properties = Object.fromEntries(entries.map(([name, field]) => [name, field.json]))
  return rule<ObjectType<S>>({ type: "object", additionalProperties: false, required, properties }, value => {
    if (!objectValue(value)) return false
    for (const key of Object.keys(value)) if (!Object.hasOwn(shape, key)) return false
    for (const [key, field] of entries) {
      const exists = Object.hasOwn(value, key)
      if ((!exists || value[key] === undefined) && "optional" in field) continue
      if (!exists || !field.is(value[key])) return false
    }
    return true
  })
}
