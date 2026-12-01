declare const window: { location?: { origin?: string } } | undefined;

/**
 * Browser-only helpers. Paseo allows DOM globals here and nowhere else in the
 * client bundle; native callers get an empty answer and fall back to the
 * listener origin.
 */
export function browserOrigin(): string {
  try {
    if (typeof window === "undefined" || typeof window.location?.origin !== "string") return "";
    const origin = window.location.origin;
    if (origin === "null" || !/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/u.test(origin)) return "";
    return origin;
  } catch {
    return "";
  }
}
