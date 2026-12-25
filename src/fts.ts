import type { SearchHit } from "./types.ts";
import { splitBlocks, UNSPACED, type ScanDoc } from "./scan.ts";

/**
 * BM25 full-text search via node:sqlite FTS5 — compiled into Node >= 24
 * (and Bun), zero external dependencies (samfoy's pi-session-search insight).
 * Feature-detected at runtime; Node 22 hosts fall back to scan.ts.
 *
 * The index is built in-memory per process and invalidated on writes: the
 * corpus is megabytes at most, so a rebuild is cheaper than maintaining a
 * persistent index file with migrations.
 */

interface SqliteModule {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...args: unknown[]): unknown;
      all(...args: unknown[]): unknown[];
    };
    close(): void;
  };
}

let sqlite: SqliteModule | null | undefined;

export async function ftsAvailable(): Promise<boolean> {
  if (sqlite !== undefined) return sqlite !== null;
  try {
    const mod = (await import("node:sqlite")) as unknown as SqliteModule;
    const db = new mod.DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(x)");
    db.close();
    sqlite = mod;
    return true;
  } catch {
    sqlite = null;
    return false;
  }
}

const GAP = "\u200b"; // zero-width space
const EACH_UNSPACED = new RegExp(UNSPACED.source, "gu");

/**
 * FTS5's default tokenizer turns a run of Chinese or Japanese into one token, so
 * a word inside it is never found. With a gap around each character, every one is
 * a token, and a quoted word matches as a phrase.
 */
function spaced(text: string): string {
  return text.replace(EACH_UNSPACED, `${GAP}$&${GAP}`);
}

/** The day of a daily log, from its file name. */
function dayOf(file: string): string {
  return /(\d{4}-\d{2}-\d{2})\.md$/.exec(file)?.[1] ?? "";
}

/** Escape a user query into FTS5 phrase syntax (each term quoted, OR'd). */
export function toFtsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/"/g, ""))
    .filter((t) => t.length > 1 || UNSPACED.test(t));
  if (terms.length === 0) return '""';
  return terms.map((t) => `"${spaced(t)}"`).join(" OR ");
}

export async function ftsSearch(
  docs: ScanDoc[],
  query: string,
  limit: number,
): Promise<SearchHit[]> {
  if (!(await ftsAvailable()) || !sqlite) return [];
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE mem USING fts5(file, line UNINDEXED, body, day)");
    const insert = db.prepare("INSERT INTO mem (file, line, body, day) VALUES (?, ?, ?, ?)");

    // Entry-level rows so hits point at a specific entry, not a file. One
    // transaction: a commit per row is several times slower.
    db.exec("BEGIN");
    for (const block of docs.flatMap(splitBlocks)) {
      insert.run(spaced(block.file), String(block.line), spaced(block.text), dayOf(block.file));
    }
    db.exec("COMMIT");

    const rows = db
      .prepare(
        // Weights for file, line, body and day: a word in the entry counts for more
        // than one in the path, but a date still favours that day. Where each
        // character is a token, 24 of them are too few to show, so entries up to
        // about 330 characters (1000 with the gaps) come back whole.
        "SELECT file, line, bm25(mem, 0.1, 0, 1, 0.5) AS rank, " +
          "CASE WHEN instr(body, ?1) = 0 THEN snippet(mem, 2, '', '', '…', 24) " +
          "WHEN length(body) <= 1000 THEN body " +
          "ELSE snippet(mem, 2, '', '', '…', 64) END AS snip " +
          "FROM mem WHERE mem MATCH ?2 ORDER BY rank LIMIT ?3",
      )
      .all(GAP, toFtsQuery(query), limit) as Array<{
      file: string;
      line: string;
      snip: string;
      rank: number;
    }>;

    // bm25() returns lower-is-better; normalize to higher-is-better score.
    return rows.map((r) => ({
      file: r.file.replaceAll(GAP, ""),
      line: Number.parseInt(r.line, 10) || 1,
      snippet: r.snip.replaceAll(GAP, ""),
      score: -r.rank,
    }));
  } finally {
    db.close();
  }
}
