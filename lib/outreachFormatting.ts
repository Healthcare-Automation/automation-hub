/** Render channel plans from both JSON arrays and legacy plain-text values. */
export function formatChannelPlan(value: string | null): string {
  if (!value) return ''
  if (value === 'email_only') return 'Email only'

  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed.join(' → ')
  } catch {
    // Legacy channel-plan enum values are plain text, not JSON.
  }

  return value
}
