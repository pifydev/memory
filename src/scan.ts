import type { SearchHit } from "./types.ts";

/**
 * Zero-dependency fallback search: entry-level keyword scoring.
 * Used when node:sqlite FTS5 is unavailable (Node 22 hosts) or finds nothing.
 */

export interface ScanDoc {
  file: string;
  content: string;
}

export interface Block {
  file: string;
  line: number;
  text: string;
}

/**
 * One block per entry: a blank line, a top-level bullet or a heading starts a
 * new one, so bullets saved on consecutive lines stay separate. Any other line
 * stays with the entry above it.
 */
export function splitBlocks(doc: ScanDoc): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  for (const [i, line] of doc.content.split("\n").entries()) {
    if (line.trim() === "") {
      current = undefined;
    } else if (current && !/^([-*]|#{1,6}) /.test(line)) {
      current.text += `\n${line}`;
    } else {
      current = { file: doc.file, line: i + 1, text: line };
      blocks.push(current);
    }
  }
  return blocks;
}

/** Chinese and Japanese characters: written without spaces, and one can be a word. */
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((t) => t.length > 1 || UNSPACED.test(t));
}

/** Score = term hits weighted by term rarity-ish (longer terms worth more). */
function scoreBlock(text: string, terms: string[]): number {
  const haystack = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    let idx = haystack.indexOf(term);
    while (idx !== -1) {
      score += Math.min(4, 1 + term.length / 4);
      idx = haystack.indexOf(term, idx + term.length);
    }
  }
  return score;
}

const MAX_SNIPPET_CHARS = 400;

/** The block, or for a long one the part around its first match. */
function snippet(text: string, terms: string[]): string {
  if (text.length <= MAX_SNIPPET_CHARS) return text;
  const haystack = text.toLowerCase();
  const first = Math.min(...terms.map((t) => haystack.indexOf(t)).filter((i) => i !== -1));
  const start = first < MAX_SNIPPET_CHARS / 2 ? 0 : first - MAX_SNIPPET_CHARS / 4;
  const end = start + MAX_SNIPPET_CHARS;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function scanSearch(docs: ScanDoc[], query: string, limit: number): SearchHit[] {
  const terms = tokenize(query);
  if (terms.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const doc of docs) {
    for (const block of splitBlocks(doc)) {
      const score = scoreBlock(block.text, terms);
      if (score > 0) {
        hits.push({
          file: block.file,
          line: block.line,
          snippet: snippet(block.text, terms),
          score,
        });
      }
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
