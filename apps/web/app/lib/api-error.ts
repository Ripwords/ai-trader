function text(obj: unknown, key: string): string | null {
  const value = field(obj, key)
  return typeof value === 'string' && value ? value : null
}

function field(obj: unknown, key: string): unknown {
  return typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>)[key] : undefined
}

/** The reason in a failed request. HTTP/2 carries no status text, so it is read from the body first. */
export function apiErrorMessage(e: unknown, fallback: string): string {
  const body = field(e, 'data')
  return text(body, 'detail') ?? text(field(body, 'data'), 'detail') ?? text(body, 'statusMessage')
    ?? text(e, 'statusMessage') ?? text(e, 'message') ?? fallback
}
