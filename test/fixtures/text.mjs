export function normalizeWhitespace({ text }) {
  return text.trim().replace(/\s+/gu, " ");
}
