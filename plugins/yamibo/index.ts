import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { DiagnosticPlugin, FindingDraft, Workspace } from "../../src/types.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const NOISE_CSV_PATH = path.resolve(PLUGIN_DIR, "data/forum_noise.csv");
const BGM_DB_PATH = path.resolve(PLUGIN_DIR, "data/bangumi_manga.sqlite");

interface BangumiHit {
  bgmId: number;
  nameJp: string;
  nameCn: string;
  aliases: string[];
  creators: string;
  isAnthology: boolean;
  platform: number;
  authorMatched?: boolean;
}

function normalizeTitle(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function openBangumiRo(): DatabaseSync | null {
  if (!fs.existsSync(BGM_DB_PATH)) return null;
  return new DatabaseSync(BGM_DB_PATH, { readOnly: true });
}

interface RawBgmRow {
  bgm_id: number;
  name_jp: string;
  name_cn: string;
  aliases: string;
  creators: string;
  is_anthology: number;
  platform: number;
}

function parseBgmRow(row: RawBgmRow, authorFilter?: string): BangumiHit {
  let aliases: string[] = [];
  try {
    const parsed = JSON.parse(row.aliases);
    if (Array.isArray(parsed)) {
      aliases = parsed.map(String).slice(0, 5);
    }
  } catch {
    aliases = [];
  }
  const hit: BangumiHit = {
    bgmId: row.bgm_id,
    nameJp: row.name_jp,
    nameCn: row.name_cn,
    aliases,
    creators: row.creators,
    isAnthology: row.is_anthology === 1,
    platform: row.platform,
  };
  if (authorFilter) {
    const normAuthor = normalizeTitle(authorFilter);
    hit.authorMatched =
      normAuthor.length > 0 && normalizeTitle(row.creators).includes(normAuthor);
  }
  return hit;
}

function searchBangumi(
  db: DatabaseSync,
  query: string,
  author?: string,
): BangumiHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const normQuery = normalizeTitle(trimmed);
  const byId = new Map<number, RawBgmRow>();

  if (normQuery.length >= 2) {
    const exactStmt = db.prepare(
      `SELECT bgm_id, name_jp, name_cn, aliases, creators, is_anthology, platform
       FROM bangumi_manga
       WHERE norm_names LIKE ? ESCAPE '\\'
       LIMIT 10`,
    );
    const exactRows = exactStmt.all(`%|${escapeLike(normQuery)}|%`) as unknown as RawBgmRow[];
    for (const r of exactRows) byId.set(r.bgm_id, r);
  }

  // FTS5 trigram requires >= 3 characters and double-quoted phrases to avoid operator crashes (e.g. `citrus+`).
  if (byId.size < 10 && trimmed.length >= 3) {
    try {
      const ftsPhrase = `"${trimmed.replaceAll('"', '""')}"`;
      const ftsStmt = db.prepare(
        `SELECT m.bgm_id, m.name_jp, m.name_cn, m.aliases, m.creators, m.is_anthology, m.platform
         FROM bangumi_fts f
         JOIN bangumi_manga m ON m.bgm_id = f.bgm_id
         WHERE bangumi_fts MATCH ?
         LIMIT 20`,
      );
      const ftsRows = ftsStmt.all(ftsPhrase) as unknown as RawBgmRow[];
      for (const r of ftsRows) {
        if (!byId.has(r.bgm_id)) byId.set(r.bgm_id, r);
      }
    } catch {
      // Fall through to substring LIKE search below
    }
  }

  if (byId.size < 5) {
    const pat = `%${escapeLike(trimmed)}%`;
    const normPat = normQuery ? `%${escapeLike(normQuery)}%` : pat;
    const likeStmt = db.prepare(
      `SELECT bgm_id, name_jp, name_cn, aliases, creators, is_anthology, platform
       FROM bangumi_manga
       WHERE name_cn LIKE ? ESCAPE '\\'
          OR name_jp LIKE ? ESCAPE '\\'
          OR norm_names LIKE ? ESCAPE '\\'
       LIMIT 20`,
    );
    const likeRows = likeStmt.all(pat, pat, normPat) as unknown as RawBgmRow[];
    for (const r of likeRows) {
      if (!byId.has(r.bgm_id)) byId.set(r.bgm_id, r);
    }
  }

  const hits = [...byId.values()].map((r) => parseBgmRow(r, author));
  if (author?.trim()) {
    hits.sort((a, b) => Number(Boolean(b.authorMatched)) - Number(Boolean(a.authorMatched)));
  }
  return hits.slice(0, 12);
}

function createLookupMangaTool(): AgentTool<any> {
  const paramsSchema = Type.Object({
    query: Type.String({
      description: "Manga or book title (JP/CN/alias) to look up in Bangumi archive index.",
    }),
    author: Type.Optional(
      Type.String({
        description: "Optional author or circle name to score matching creators first.",
      }),
    ),
  });

  let cachedDb: DatabaseSync | null | undefined;
  const tool: AgentTool<typeof paramsSchema> = {
    name: "lookup_manga_ref",
    label: "Lookup Bangumi Manga Reference",
    description:
      "Search the offline Bangumi Archive manga index (425k subjects) by title and optional author to verify official CN/JP titles, creators, and whether a work is an official multi-author anthology (isAnthology=true).",
    parameters: paramsSchema,
    execute: async (_id, params) => {
      if (cachedDb === undefined) cachedDb = openBangumiRo();
      if (!cachedDb) {
        return {
          content: [{ type: "text", text: "Bangumi offline index not found." }],
          details: { hits: [] },
        };
      }
      const hits = searchBangumi(cachedDb, params.query, params.author);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ query: params.query, author: params.author ?? null, hits }, null, 2),
          },
        ],
        details: { hits },
      };
    },
  };
  return tool;
}

function hasRequiredColumns(ws: Workspace, required: string[]): boolean {
  const cols = new Set(ws.profile.columns.map((c) => c.name));
  return required.every((name) => cols.has(name));
}

export const yamiboPlugin: DiagnosticPlugin = {
  name: "yamibo",
  description: "Yamibo manga section (forum_id=30) series-grouping diagnostic & Bangumi archive plugin.",
  cacheVersion: "2.0.0",

  async setup(ws) {
    const tools: AgentTool<any>[] = [];
    if (fs.existsSync(NOISE_CSV_PATH) && !ws.getAttachedTables().includes("ref_forum_noise")) {
      await ws.mountReferenceTable("ref_forum_noise", NOISE_CSV_PATH);
    }
    if (fs.existsSync(BGM_DB_PATH)) {
      if (!ws.getAttachedTables().some((t) => t.startsWith("bgm."))) {
        await ws.attachDatabase("bgm", BGM_DB_PATH);
      }
      tools.push(createLookupMangaTool());
    }

    const promptHint = [
      "Yamibo series-grouping domain notes:",
      "- Attached tables: `ref_forum_noise(token, category, match_mode, note)` & `bgm.bangumi_manga` / `bgm.bangumi_fts` (`TEXT` booleans `'t'/'f'`, `series_size` is TEXT).",
      "- Sole objective: diagnose `series_id` grouping errors — (1) Under-grouping (same serial, bilingual JP/CN work, bracket-misaligned post, or official anthology fragmented across multiple `series_id`s/singletons) and (2) Over-grouping (unrelated works merged into one `series_id` via group/IP tags, empty `series_key`, or author collisions).",
      "- Ignore: chapter number issues (`chapter_index`/`chapter_name`), `image_count`, `local_reply_count`, `capture_mode`, and field noise inside truly standalone single-post oneshots.",
      "- Official multi-author anthologies (or Bangumi `isAnthology=true`) SHOULD share one `series_id`: fragmented singletons are under-grouping errors; already unified buckets are clean.",
      "- Never taint rows inside a clean dominant `series_id` (>=5 rows) when flagging stray orphans; do not merge homonymous standalone oneshots by different authors.",
    ].join("\n");

    return { tools, promptHint };
  },

  async runChecks(ws) {
    if (
      !hasRequiredColumns(ws, [
        "tid",
        "author_guess",
        "series_id",
        "series_size",
        "series_key",
        "series_name",
        "core_title_guess",
        "raw_title",
      ])
    ) {
      return [];
    }

    if (fs.existsSync(NOISE_CSV_PATH) && !ws.getAttachedTables().includes("ref_forum_noise")) {
      await ws.mountReferenceTable("ref_forum_noise", NOISE_CSV_PATH);
    }

    const candidates: FindingDraft[] = [
      {
        id: "yamibo-split-series-key-orphans",
        kind: "entity_topology",
        tier: "deterministic",
        severity: "high",
        columns: ["series_id", "series_size", "series_key", "series_name", "author_guess"],
        title: "同一「series_key」作品或官方多作者合集被拆散至多个「series_id」（已排除正常主桶）",
        selector: {
          type: "sql",
          query: `SELECT "tid" FROM (
  SELECT
    d."tid",
    d."series_id",
    CAST(d."series_size" AS INTEGER) AS ssize,
    MIN(d."series_id") OVER (PARTITION BY LOWER(TRIM(d."series_key"))) AS min_sid_key,
    MAX(d."series_id") OVER (PARTITION BY LOWER(TRIM(d."series_key"))) AS max_sid_key,
    MAX(CAST(d."series_size" AS INTEGER)) OVER (PARTITION BY LOWER(TRIM(d."series_key"))) AS max_size_key,
    MIN(
      CASE
        WHEN TRIM(COALESCE(d."author_guess", '')) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM ref_forum_noise r
           WHERE (r.match_mode = 'exact' AND TRIM(d."author_guess") = r.token)
              OR (r.match_mode = 'contains' AND INSTR(d."author_guess", r.token) > 0)
         )
        THEN d."series_id" ELSE NULL
      END
    ) OVER (PARTITION BY LOWER(TRIM(d."series_key")), TRIM(COALESCE(d."author_guess", ''))) AS min_sid_ka,
    MAX(
      CASE
        WHEN TRIM(COALESCE(d."author_guess", '')) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM ref_forum_noise r
           WHERE (r.match_mode = 'exact' AND TRIM(d."author_guess") = r.token)
              OR (r.match_mode = 'contains' AND INSTR(d."author_guess", r.token) > 0)
         )
        THEN d."series_id" ELSE NULL
      END
    ) OVER (PARTITION BY LOWER(TRIM(d."series_key")), TRIM(COALESCE(d."author_guess", ''))) AS max_sid_ka,
    CASE
      WHEN COALESCE(d."raw_title", '') || ' ' || COALESCE(d."series_name", '') LIKE '%アンソロジー%'
        OR LOWER(COALESCE(d."raw_title", '') || ' ' || COALESCE(d."series_name", '')) LIKE '%anthology%'
        OR COALESCE(d."raw_title", '') || ' ' || COALESCE(d."series_name", '') LIKE '%官方同人%'
        OR COALESCE(d."raw_title", '') || ' ' || COALESCE(d."series_name", '') LIKE '%同人集%'
        OR COALESCE(d."raw_title", '') || ' ' || COALESCE(d."series_name", '') LIKE '%漫画选集%'
      THEN 1 ELSE 0
    END AS is_anthology_title
  FROM dataset d
  WHERE TRIM(COALESCE(d."series_id", '')) <> ''
    AND LENGTH(TRIM(COALESCE(d."series_key", ''))) >= 2
    AND TRIM(d."series_key") GLOB '*[^0-9]*'
    AND LOWER(TRIM(d."series_key")) NOT IN ('短篇', '连载', '完结', '完結', '同人合集', '推特同人合集', '漫画', '漫畫', '四格', '公式', '百合', 'p站短漫', 'p站短篇')
)
WHERE min_sid_key <> max_sid_key
  AND NOT (ssize >= 5 AND ssize = max_size_key)
  AND (
    (min_sid_ka IS NOT NULL AND max_sid_ka IS NOT NULL AND min_sid_ka <> max_sid_ka)
    OR (ssize = 1 AND max_size_key >= 3)
    OR is_anthology_title = 1
  )`,
        },
        rootCause:
          "同作品因作者缺省/写法差异、汉化组前缀不一致或官方多作者合集各话画师不同，在 `series_id` 归并阶段未能按同作品合桶而散落成孤儿单帖或碎片桶。",
        suggestion:
          "以规范化 `series_key`（结合同作者或官方合集标题识别）将桶外孤儿与碎片并入对应主 `series_id` 桶，避免连坐修改已正常归并的大主桶。",
      },
      {
        id: "yamibo-polluted-series-bucket",
        kind: "entity_topology",
        tier: "deterministic",
        severity: "high",
        columns: ["series_id", "series_key", "series_name", "author_guess"],
        title: "同一「series_id」多帖归并桶内混入空「series_key」或噪声标签导致的冲突作品键",
        selector: {
          type: "sql",
          query: `SELECT "tid" FROM (
  SELECT
    d."tid",
    COUNT(*) OVER (PARTITION BY d."series_id") AS bucket_n,
    SUM(CASE WHEN TRIM(COALESCE(d."series_key", '')) = '' THEN 1 ELSE 0 END) OVER (PARTITION BY d."series_id") AS empty_skey_n,
    MIN(NULLIF(TRIM(COALESCE(d."series_key", '')), '')) OVER (PARTITION BY d."series_id") AS min_skey,
    MAX(NULLIF(TRIM(COALESCE(d."series_key", '')), '')) OVER (PARTITION BY d."series_id") AS max_skey,
    MAX(
      CASE
        WHEN TRIM(COALESCE(d."author_guess", '')) <> '' AND EXISTS (
          SELECT 1 FROM ref_forum_noise r
          WHERE (r.match_mode = 'exact' AND TRIM(d."author_guess") = r.token)
             OR (r.match_mode = 'contains' AND INSTR(d."author_guess", r.token) > 0)
        ) THEN 1 ELSE 0
      END
    ) OVER (PARTITION BY d."series_id") AS has_noise_ag
  FROM dataset d
  WHERE TRIM(COALESCE(d."series_id", '')) <> ''
)
WHERE bucket_n >= 2
  AND (
    empty_skey_n > 0
    OR (min_skey IS NOT NULL AND max_skey IS NOT NULL AND min_skey <> max_skey AND has_noise_ag = 1)
  )`,
        },
        rootCause:
          "同一个多帖 `series_id` 桶内存在 `series_key=''` 的兜底失败记录，或存在多个相异 `series_key` 且桶内包含 `ref_forum_noise` 非作者占位标签（如 IP 标签/专刊名），把多部无关作品强行并进同桶。",
        suggestion:
          "拆出空 `series_key` 兜底桶与噪声标签混桶，在剔除 `ref_forum_noise` 标签与括号前缀后按 `norm_names + 真实作者` 重新分桶。",
      },
    ];

    const drafts: FindingDraft[] = [];
    for (const draft of candidates) {
      if (draft.selector.type === "sql") {
        const ids = await ws.queryIds(draft.selector.query);
        if (ids.length > 0) drafts.push(draft);
      }
    }
    return drafts;
  },
};

export default yamiboPlugin;
