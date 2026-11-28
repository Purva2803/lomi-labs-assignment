/**
 * Whitespace-only normalization (plus typographic look-alikes) used for evidence
 * matching. Deliberately NOT: case folding, punctuation stripping, fuzzy matching.
 * See DECISIONS.md #9.
 */

const CHAR_MAP: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"',
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "−": "-",
};

function normChar(c: string): string {
  const n = c.normalize("NFKC");
  return n.length === 1 ? (CHAR_MAP[n] ?? n) : [...n].map((x) => CHAR_MAP[x] ?? x).join("");
}

export interface NormalizedText {
  text: string;
  /** map[i] = index in the original string of normalized char i */
  map: number[];
}

/** Normalize and keep a mapping back to original offsets (for highlighting). */
export function normalizeWithMap(input: string): NormalizedText {
  let text = "";
  const map: number[] = [];
  let pendingSpace = false;
  let pendingSpaceAt = 0;
  for (let i = 0; i < input.length; i++) {
    const n = normChar(input[i]!);
    if (/^\s+$/.test(n)) {
      if (!pendingSpace) pendingSpaceAt = i;
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && text.length > 0) {
      text += " ";
      map.push(pendingSpaceAt);
    }
    pendingSpace = false;
    for (const ch of n) {
      text += ch;
      map.push(i);
    }
  }
  return { text, map };
}

export function normalize(input: string): string {
  return normalizeWithMap(input).text;
}

/**
 * Find `needle` in `haystack` after normalizing both. Returns offsets into the
 * ORIGINAL haystack, or null if not present.
 */
export function findNormalized(
  haystack: string,
  needle: string,
): { start: number; end: number } | null {
  const h = normalizeWithMap(haystack);
  const n = normalize(needle);
  if (n.length === 0) return null;
  const idx = h.text.indexOf(n);
  if (idx < 0) return null;
  const start = h.map[idx]!;
  const end = h.map[idx + n.length - 1]! + 1;
  return { start, end };
}
