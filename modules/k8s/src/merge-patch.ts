export function parseMergePatch(patch: string): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(patch);
  } catch {
    throw new Error("Invalid JSON in patch. Pass one JSON object with double-quoted keys as the patch argument.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Expected a JSON object for the merge patch.");
  }
  return body as Record<string, unknown>;
}
