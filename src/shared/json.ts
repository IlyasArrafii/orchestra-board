// What the editor hands to Orca must be JSON. Orca checks a plugin.request input or a storage value against its JSON
// schema, and that schema refuses an object field that is undefined ("input: Invalid input"), which JavaScript
// object literals make easily (`{ verdict, agent }` with neither set). Pure, so it is tested in Node.

/** The value as JSON would carry it: undefined object fields left out, undefined in an array as null. */
export function toJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}
