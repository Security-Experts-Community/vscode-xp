/** Validate an explicit web address without normalizing its path, query or fragment. */
export function metadataReferenceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]/i.test(value) ||
      /[\s\\\p{Cc}]|%(?![\da-f]{2})/iu.test(value)) return;
  try {
    new URL(value);
    return value;
  } catch {
    return undefined;
  }
}
