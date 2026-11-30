export type ReaderCardMode = "edit" | "preview";

export const READER_PREVIEW_FONT_MIN = 80;
export const READER_PREVIEW_FONT_MAX = 160;
export const READER_PREVIEW_FONT_STEP = 10;

export function hasReaderPreviewContent(markdown: string): boolean {
  return typeof markdown === "string" && markdown.trim().length > 0;
}

export function initialReaderCardMode(markdown: string): ReaderCardMode {
  return hasReaderPreviewContent(markdown) ? "preview" : "edit";
}

export function normalizeReaderPreviewFontPercent(value: unknown): number {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return 100;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return 100;
  const bounded = Math.min(
    READER_PREVIEW_FONT_MAX,
    Math.max(READER_PREVIEW_FONT_MIN, parsed),
  );
  const steps = Math.round(
    (bounded - READER_PREVIEW_FONT_MIN) / READER_PREVIEW_FONT_STEP,
  );
  return READER_PREVIEW_FONT_MIN + steps * READER_PREVIEW_FONT_STEP;
}

export function stepReaderPreviewFontPercent(
  value: unknown,
  direction: -1 | 1,
): number {
  return Math.min(
    READER_PREVIEW_FONT_MAX,
    Math.max(
      READER_PREVIEW_FONT_MIN,
      normalizeReaderPreviewFontPercent(value) +
        direction * READER_PREVIEW_FONT_STEP,
    ),
  );
}
