import { test } from "node:test";
import assert from "node:assert/strict";
import { scanSearch, splitBlocks, tokenize } from "../src/scan.ts";
import { ftsAvailable, ftsSearch, toFtsQuery } from "../src/fts.ts";
import { searchMemory } from "../src/search.ts";

const DOCS = [
  {
    file: "MEMORY.md",
    content:
      "# Long-term memory\n\n- prefers pnpm over npm in every repo\n- deploy pipeline uses GitHub Actions\n\n- the staging database is postgres 16",
  },
  {
    file: "daily/2026-09-01.md",
    content: "# Daily log\n\n- 10:00 debugged the pnpm lockfile conflict\n\n- 11:00 lunch",
  },
];

test("tokenize drops punctuation and single chars", () => {
  assert.deepEqual(tokenize("How's the pnpm-lockfile? a b"), ["how", "the", "pnpm-lockfile"]);
});

test("scanSearch finds and ranks paragraph blocks", () => {
  const hits = scanSearch(DOCS, "pnpm lockfile", 5);
  assert.ok(hits.length >= 2);
  // The daily entry mentions both terms — it should outrank the MEMORY entry.
  assert.equal(hits[0]!.file, "daily/2026-09-01.md");
  assert.ok(hits[0]!.snippet.includes("lockfile"));
  assert.ok(hits[0]!.line > 0);
});

test("scanSearch returns empty for no-term queries", () => {
  assert.deepEqual(scanSearch(DOCS, "???", 5), []);
});

test("toFtsQuery quotes terms and strips embedded quotes", () => {
  assert.equal(toFtsQuery('pnpm "lockfile"'), '"pnpm" OR "lockfile"');
  assert.equal(toFtsQuery("x"), '""');
});

test("fts engine (when available) finds the same content", async () => {
  if (!(await ftsAvailable())) {
    // Node 22 fallback path — covered by scanSearch tests.
    return;
  }
  const hits = await ftsSearch(DOCS, "postgres staging", 5);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]!.file, "MEMORY.md");
});

test("searchMemory always answers via some engine", async () => {
  const result = await searchMemory(DOCS, "github actions deploy", 5);
  assert.ok(["fts5", "scan"].includes(result.engine));
  assert.ok(result.hits.length >= 1);
  assert.ok(result.hits[0]!.snippet.toLowerCase().includes("github"));
});

// Entries as memory_write appends them: one bullet per line, no blank lines between.
const LOG = {
  file: "daily/2026-09-02.md",
  content: [
    "# Daily log",
    "",
    ...Array.from({ length: 20 }, (_, i) => `- 09:${10 + i} routine note number ${i} about the build`),
    "- 10:00 部署前要先問使用者",
    "  - the reason is in the ticket",
    "- 10:05 週末不要部署",
  ].join("\n"),
};

test("each list entry is its own hit, with its own line number", async () => {
  for (const hits of [scanSearch([LOG], "ticket", 5), (await searchMemory([LOG], "ticket", 5)).hits]) {
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.line, 23);
    assert.ok(hits[0]!.snippet.includes("部署前要先問使用者"));
    assert.ok(!hits[0]!.snippet.includes("routine"));
  }
});

test("a Chinese word inside a longer run is found and shown", async () => {
  const { hits } = await searchMemory([LOG], "週末", 5);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.snippet, "- 10:05 週末不要部署");
});

test("a Chinese query is not cut short by an entry that has the word on its own", async () => {
  const alone = { file: "MEMORY.md", content: "- 部署 checklist" };
  const { hits } = await searchMemory([alone, LOG], "部署", 5);
  assert.equal(hits.length, 3);
});

test("common English words do not push a Chinese match out of the results", async () => {
  const { hits } = await searchMemory([LOG], "週末 build", 5);
  assert.equal(hits[0]!.snippet, "- 10:05 週末不要部署");
});

test("a single Chinese character and a kana word are searchable", async () => {
  const docs = [{ file: "MEMORY.md", content: "- テスト plan\n- 付錢給房東\n- 自動テストケースを直す\n- 錢 list\n- する list\n- あとでするつもり" }];
  for (const query of ["錢", "テスト", "する"]) {
    assert.equal((await searchMemory(docs, query, 5)).hits.length, 2, query);
  }
  const mixed = [{ file: "MEMORY.md", content: "- bug tracker\n- 修好登入頁面" }];
  assert.equal((await searchMemory(mixed, "修 bug", 5)).hits.length, 2);
});

test("blocks start at bullets, headings and blank lines", () => {
  const content = "## Deploy\r\n- ask first\r\n* never on Friday\r\n  because\r\n## Billing\r\nmonthly\r\n\r\nyearly";
  const blocks = splitBlocks({ file: "MEMORY.md", content }).map((b) => [b.line, b.text.replaceAll("\r", "")]);
  assert.deepEqual(blocks, [
    [1, "## Deploy"],
    [2, "- ask first"],
    [3, "* never on Friday\n  because"],
    [5, "## Billing\nmonthly"],
    [8, "yearly"],
  ]);
});

test("a version number counts in a Chinese query", async () => {
  const docs = [LOG, { file: "MEMORY.md", content: "- pi 1.5.0 moved schema validation" }];
  const { hits } = await searchMemory(docs, "1.5.0 相容性", 5);
  assert.deepEqual(hits.map((h) => h.file), ["MEMORY.md"]);
});

test("entries that match equally are ordered by how often they do", async () => {
  const content = `${"- 部署服務\n".repeat(12)}- 部署規則：部署前先問`;
  const { hits } = await searchMemory([{ file: "MEMORY.md", content }], "部署", 5);
  assert.equal(hits[0]!.line, 13);
});

test("a date in the query favours that day's entries, even a long one", async () => {
  const day = (n: number) => `2026-09-${10 + n}`;
  const long = " an hour late, the migration waited for a lock on the orders table until the nightly export was done";
  const docs = Array.from({ length: 12 }, (_, n) => ({
    file: `/home/me/.pi/agent/memory/daily/${day(n)}.md`,
    content: `# Daily log ${day(n)}\n\n- 10:00 deploy 部署完成${n === 11 ? long : ""}\n- 11:00 lunch\n- 12:00 fixed a flaky login test`,
  }));
  for (const word of ["deploy", "部署"]) {
    const { hits } = await searchMemory(docs, `${word} ${day(11)}`, 5);
    // The day's heading may come first; the entry must be next to it.
    const top = hits.slice(0, 2).filter((h) => h.file.includes(day(11)));
    assert.ok(top.some((h) => h.snippet.includes("部署完成")), word);
  }
});

test("a word in the entry counts for more than one in the file path", async () => {
  const lines = [...Array.from({ length: 12 }, () => "- lunch"), `- ${"some more words ".repeat(16)}review agent`];
  const doc = { file: "/home/me/.pi/agent/memory/MEMORY.md", content: lines.join("\n") };
  assert.equal((await searchMemory([doc], "agent", 5)).hits[0]!.line, 13);
});

test("a Chinese folder name is found and shown as it is", async () => {
  const doc = { file: "/home/me/專案/網店/.pi/memory/MEMORY.md", content: "- ask first" };
  assert.deepEqual((await searchMemory([doc], "網店", 5)).hits.map((h) => h.file), [doc.file]);
});

test("a long block shows the part that matched, with either engine", async () => {
  const filler = "filler ".repeat(100);
  const long = { file: "MEMORY.md", content: `- ${filler}needle ${filler}` };
  for (const [hit] of [scanSearch([long], "needle", 5), (await searchMemory([long], "needle", 5)).hits]) {
    assert.match(hit!.snippet, /^….*needle.*…$/);
    assert.ok(hit!.snippet.length <= 402);
  }
  const chinese = `- ${"前面的說明".repeat(20)}週末不要部署${"後面的說明".repeat(20)}`;
  assert.equal((await searchMemory([{ file: "MEMORY.md", content: chinese }], "週末", 5)).hits[0]!.snippet, chinese);
});

test("an English word written against Chinese text is found", async () => {
  const docs = [{ file: "MEMORY.md", content: "- pnpm notes\n- 專案一律用pnpm安裝套件" }];
  assert.equal((await searchMemory(docs, "pnpm", 5)).hits.length, 2);
});

test("English words and ticket numbers match whole in a Chinese query", async () => {
  const others = Array.from({ length: 20 }, (_, i) => `- ABC-12${i} failed again`).join("\n");
  const docs = [{ file: "MEMORY.md", content: `${others}\n- ABC-12 AI answers cite a source` }];
  for (const query of ["ABC-12 更新", "AI 規則"]) {
    assert.deepEqual((await searchMemory(docs, query, 5)).hits.map((h) => h.line), [21], query);
  }
});

test("a file name also finds entries that name only part of it", async () => {
  const docs = [LOG, { file: "MEMORY.md", content: "- README needs a section" }];
  assert.equal((await searchMemory(docs, "README.md", 5)).hits[0]!.file, "MEMORY.md");
});

test("searchMemory falls back to scan when fts misses partial words", async () => {
  const result = await searchMemory(DOCS, "lockf", 5);
  // "lockf" is a prefix — FTS5 exact-phrase misses it, scan substring finds it.
  assert.ok(result.hits.length >= 1);
});
