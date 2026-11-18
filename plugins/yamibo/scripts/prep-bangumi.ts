import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { resolveCacheRoot } from "../../../src/cache.js";

const LATEST_META_URL =
  "https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json";
const OUTPUT_DB = path.resolve(
  "plugins/yamibo/data/bangumi_manga.sqlite",
);

interface LatestMeta {
  name: string;
  size: number;
  browser_download_url: string;
}

interface SubjectRow {
  bgmId: number;
  nameJp: string;
  nameCn: string;
  aliases: string[];
  creators: string[];
  isAnthology: boolean;
  platform: number;
}

async function ensureDumpZip(cacheRoot: string): Promise<string> {
  const dumpDir = path.join(cacheRoot, "bangumi-dump");
  fs.mkdirSync(dumpDir, { recursive: true });

  const existing = fs
    .readdirSync(dumpDir)
    .filter((f) => f.endsWith(".zip") && !f.endsWith(".tmp"))
    .sort()
    .pop();

  try {
    const resp = await fetch(LATEST_META_URL);
    if (resp.ok) {
      const meta = (await resp.json()) as LatestMeta;
      const target = path.join(dumpDir, meta.name);
      if (fs.existsSync(target) && fs.statSync(target).size === meta.size) {
        return target;
      }
      console.log(`Downloading ${meta.name} (${(meta.size / 1048576).toFixed(1)} MB)...`);
      const tmp = `${target}.tmp`;
      execFileSync(
        "curl",
        ["-L", "--retry", "3", "-C", "-", "-o", tmp, meta.browser_download_url],
        { stdio: "inherit" },
      );
      fs.renameSync(tmp, target);
      return target;
    }
  } catch (err) {
    if (existing) {
      console.warn(`Failed fetching latest.json, reusing cached ${existing}: ${err}`);
      return path.join(dumpDir, existing);
    }
    throw err;
  }

  if (existing) return path.join(dumpDir, existing);
  throw new Error("Could not fetch Bangumi Archive dump");
}

async function streamZipJsonl(
  zipPath: string,
  entryName: string,
  onLine: (obj: Record<string, unknown>) => void,
): Promise<void> {
  const child = spawn("unzip", ["-p", zipPath, entryName], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      onLine(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      // Skip malformed JSON line if any
    }
  }

  await new Promise<void>((resolve, reject) => {
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`unzip ${entryName} exited ${code}: ${stderr}`));
    });
  });
}

function normalizeName(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function parseInfobox(infobox: string): {
  aliases: string[];
  creators: string[];
  isAnthology: boolean;
} {
  const aliases: string[] = [];
  const creators: string[] = [];
  if (!infobox) return { aliases, creators, isAnthology: false };

  const aliasBlockMatch = infobox.match(/\|别名=\{\s*([\s\S]*?)\r?\n\}/);
  if (aliasBlockMatch) {
    for (const rawLine of aliasBlockMatch[1].split(/\r?\n/)) {
      const m = rawLine.match(/^\s*\[(.*?)\]\s*$/);
      if (!m) continue;
      let val = m[1];
      const pipeIdx = val.indexOf("|");
      if (pipeIdx !== -1) val = val.slice(pipeIdx + 1);
      val = val.trim();
      if (val) aliases.push(val);
    }
  }

  const versionNameRe = /\[(?:版本名|别名)\|([^\]]+)\]/g;
  for (const m of infobox.matchAll(versionNameRe)) {
    const val = m[1].trim();
    if (val) aliases.push(val);
  }

  const creatorFieldRe = /^\|(?:作者|作画|原作|插图|绘)[ \t]*=[ \t]*([^\r\n]+)$/gm;
  for (const m of infobox.matchAll(creatorFieldRe)) {
    const rawVal = m[1].trim();
    if (!rawVal || rawVal.startsWith("{")) continue;
    for (const part of rawVal.split(/[、,，/×&]+/)) {
      const cleaned = part.trim();
      if (cleaned) creators.push(cleaned);
    }
  }

  const isAnthology = /(?:アンソロジー|anthology|官方同人|同人合集|短篇集)/i.test(infobox);
  return { aliases: [...new Set(aliases)], creators: [...new Set(creators)], isAnthology };
}

async function main(): Promise<void> {
  const cacheRoot = resolveCacheRoot();
  const zipPath = await ensureDumpZip(cacheRoot);
  console.log(`Reading Bangumi Archive: ${zipPath}`);

  const subjects = new Map<number, SubjectRow>();
  await streamZipJsonl(zipPath, "subject.jsonlines", (obj) => {
    if (obj.type !== 1) return;
    const bgmId = Number(obj.id);
    const nameJp = String(obj.name ?? "").replaceAll("\0", "").trim();
    const nameCn = String(obj.name_cn ?? "").replaceAll("\0", "").trim();
    const infobox = String(obj.infobox ?? "").replaceAll("\0", "");
    const platform = Number(obj.platform ?? 0);
    const parsed = parseInfobox(infobox);
    const titleAnthology = /(?:アンソロジー|anthology|官方同人集|官方同人)/i.test(
      `${nameJp} ${nameCn} ${parsed.aliases.join(" ")}`,
    );
    subjects.set(bgmId, {
      bgmId,
      nameJp,
      nameCn,
      aliases: parsed.aliases,
      creators: parsed.creators,
      isAnthology: parsed.isAnthology || titleAnthology,
      platform,
    });
  });
  console.log(`Filtered type=1 (book/manga/novel) subjects: ${subjects.size}`);

  const linkedPersonIds = new Map<number, number[]>();
  await streamZipJsonl(zipPath, "subject-persons.jsonlines", (obj) => {
    const sid = Number(obj.subject_id);
    if (!subjects.has(sid)) return;
    // Exclude publishers (2004) and serialization magazines (2005)
    const pos = Number(obj.position ?? 0);
    if (pos === 2004 || pos === 2005) return;
    const pid = Number(obj.person_id);
    const list = linkedPersonIds.get(pid);
    if (list) list.push(sid);
    else linkedPersonIds.set(pid, [sid]);
  });

  const personNames = new Map<number, string>();
  await streamZipJsonl(zipPath, "person.jsonlines", (obj) => {
    const pid = Number(obj.id);
    if (!linkedPersonIds.has(pid)) return;
    const name = String(obj.name ?? "").replaceAll("\0", "").trim();
    if (name) personNames.set(pid, name);
  });

  for (const [pid, sids] of linkedPersonIds.entries()) {
    const pname = personNames.get(pid);
    if (!pname) continue;
    for (const sid of sids) {
      const sub = subjects.get(sid);
      if (sub && !sub.creators.includes(pname)) {
        sub.creators.push(pname);
      }
    }
  }

  fs.mkdirSync(path.dirname(OUTPUT_DB), { recursive: true });
  const tmpDb = `${OUTPUT_DB}.${process.pid}.tmp`;
  if (fs.existsSync(tmpDb)) fs.rmSync(tmpDb, { force: true });

  const db = new DatabaseSync(tmpDb);
  try {
    db.exec("PRAGMA journal_mode = OFF;");
    db.exec("PRAGMA synchronous = OFF;");
    db.exec(`
      CREATE TABLE bangumi_manga (
        bgm_id INTEGER PRIMARY KEY,
        name_jp TEXT NOT NULL,
        name_cn TEXT NOT NULL,
        norm_names TEXT NOT NULL,
        aliases TEXT NOT NULL,
        creators TEXT NOT NULL,
        is_anthology INTEGER NOT NULL,
        platform INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE bangumi_fts USING fts5(
        bgm_id UNINDEXED,
        search_text,
        tokenize='trigram'
      );
    `);

    const insMain = db.prepare(
      "INSERT INTO bangumi_manga (bgm_id, name_jp, name_cn, norm_names, aliases, creators, is_anthology, platform) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insFts = db.prepare(
      "INSERT INTO bangumi_fts (bgm_id, search_text) VALUES (?, ?)",
    );

    db.exec("BEGIN;");
    for (const sub of subjects.values()) {
      const allNames = [sub.nameJp, sub.nameCn, ...sub.aliases].filter(Boolean);
      const normSet = new Set(allNames.map(normalizeName).filter(Boolean));
      const normJoined = `|${[...normSet].join("|")}|`;
      const aliasesJson = JSON.stringify(sub.aliases);
      const creatorsList = [...new Set(sub.creators)];
      const creatorsJoined = creatorsList.join(" / ");
      const isAnth = sub.isAnthology || creatorsList.length >= 4 ? 1 : 0;

      insMain.run(
        sub.bgmId,
        sub.nameJp,
        sub.nameCn,
        normJoined,
        aliasesJson,
        creatorsJoined,
        isAnth,
        sub.platform,
      );
      insFts.run(
        sub.bgmId,
        `${sub.nameJp} ${sub.nameCn} ${sub.aliases.join(" ")} ${creatorsJoined}`,
      );
    }
    db.exec("COMMIT;");
    db.exec("CREATE INDEX idx_bgm_name_jp ON bangumi_manga(name_jp);");
    db.exec("CREATE INDEX idx_bgm_name_cn ON bangumi_manga(name_cn);");
    db.exec("PRAGMA journal_mode = DELETE;");
    db.close();
    fs.renameSync(tmpDb, OUTPUT_DB);
    console.log(`Built ${OUTPUT_DB} (${subjects.size} entries, ${(fs.statSync(OUTPUT_DB).size / 1048576).toFixed(1)} MB)`);
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore
    }
    if (fs.existsSync(tmpDb)) fs.rmSync(tmpDb, { force: true });
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
