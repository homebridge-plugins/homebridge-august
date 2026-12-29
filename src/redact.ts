/**
 * redact.ts: @homebridge-plugins/homebridge-august.
 *
 * Debug logging prints the plugin configuration, and users are routinely asked
 * to enable debug logging and attach the result to a public GitHub issue. That
 * combination has already published a live account password, so secrets are
 * masked here before anything reaches the log.
 *
 * Masking deliberately preserves whether a value was SET, since "you have not
 * filled that field in" is one of the most common answers in support.
 */

/**
 * Keys whose values must never be printed: those of the config, and those of a
 * lock. August also sends the offline keys of the lock, its HomeKit code, the
 * channel of its live events, and the names and phone numbers of its users.
 */
const SENSITIVE_KEY_PATTERN = /password|secret|token|credential|api[-_]?key|blid|auth|cookie|session|private|offlineKeys|setupPayload|pubsubChannel|^users$|callingUser|identifiers|phone|^validateCode$|^installId$/i

/** The account name: an email, which is masked in part as below, or a phone number. */
const ACCOUNT_KEY_PATTERN = /^augustId$/i

/**
 * Matches an email-shaped VALUE rather than a key name. Account identifiers are
 * named inconsistently across plugins — `email`, `username`, `augustId` — so
 * keying off the value catches them all, including ones added later.
 */
const EMAIL_VALUE_PATTERN = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/

/**
 * Mask an email so the account is recognisable without publishing it:
 * `someone@example.com` becomes `s*****@example.com`.
 */
function maskEmail(value: string): string {
  const at = value.indexOf('@')
  return `${value[0]}*****${value.slice(at)}`
}

/**
 * Deep-copy a value, replacing anything sensitive with a placeholder.
 *
 * The placeholders distinguish the three cases that matter when reading a log:
 * `<redacted>` (set, hidden), `<empty>` (present but blank), and an absent key
 * (never configured).
 *
 * @param value - The value to redact. Usually the platform config.
 * @returns A redacted deep copy, safe to stringify into a log.
 */
export function redactConfig(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(entry => redactConfig(entry))
  }

  if (value === null || typeof value !== 'object') {
    return value
  }

  const output: Record<string, unknown> = {}

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const isAccount = ACCOUNT_KEY_PATTERN.test(key) && !(typeof entry === 'string' && EMAIL_VALUE_PATTERN.test(entry))
    if (isAccount || SENSITIVE_KEY_PATTERN.test(key)) {
      if (entry === undefined || entry === null) {
        output[key] = entry
      } else if (typeof entry === 'string' && entry.length === 0) {
        output[key] = '<empty>'
      } else {
        output[key] = '<redacted>'
      }
      continue
    }

    if (typeof entry === 'string' && EMAIL_VALUE_PATTERN.test(entry)) {
      output[key] = maskEmail(entry)
      continue
    }

    output[key] = redactConfig(entry)
  }

  return output
}

/**
 * What August sends, or a client of it, as text for the log.
 *
 * @param value - Anything that can be turned into JSON.
 * @returns The JSON, without anything sensitive.
 */
export function toLogText(value: unknown): string {
  const json = JSON.stringify(value)
  // Read back first, so that dates and classes look the same as without the masking
  return json === undefined
    ? 'undefined'
    : JSON.stringify(redactConfig(JSON.parse(json)))
}
