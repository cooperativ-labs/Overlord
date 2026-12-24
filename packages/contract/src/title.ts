/** Longest title {@link deriveTitleFromInstruction} returns, including the `...`. */
export const DERIVED_TITLE_MAX_LENGTH = 80;

const TRUNCATION_MARKER = '...';

/**
 * The one rule for a title derived from instruction text without a model: the
 * first line with content, without its Markdown heading marker, cut to
 * {@link DERIVED_TITLE_MAX_LENGTH}. Other formatting is kept as written. Blank
 * text derives `''`; callers supply their own placeholder.
 *
 * Every stored title, title fallback and title preview uses this, so a later
 * fallback never renames what an earlier step titled.
 */
export function deriveTitleFromInstruction(instruction: string): string {
  const lines = instruction
    .split(/\r\n?|\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  // Text made only of heading markers keeps its first line rather than going blank.
  const title =
    lines.map(line => line.replace(/^#{1,6}(?:\s+|$)/, '')).find(line => line.length > 0) ??
    lines[0] ??
    '';
  if (title.length <= DERIVED_TITLE_MAX_LENGTH) return title;
  const head = title
    .slice(0, DERIVED_TITLE_MAX_LENGTH - TRUNCATION_MARKER.length)
    // Never leave half of a surrogate pair before the marker.
    .replace(/[\uD800-\uDBFF]$/, '');
  return `${head}${TRUNCATION_MARKER}`;
}
