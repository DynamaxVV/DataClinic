import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ASTRLINK_MANIFEST,
  copyAstrLinkModelFromLocal,
  pullAstrLinkModel,
} from '../src/privacy/ner/manifest.js';

function defaultTargetDir(): string {
  const envDir = process.env.DATACLINIC_NER_MODEL_DIR?.trim();
  if (envDir) return resolve(envDir);
  const craftRoot = process.env.CRAFT_CACHE_ROOT?.trim();
  if (craftRoot) return resolve(join(craftRoot, 'dataclinic', 'models', 'astrlink-guard'));
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return resolve(join(xdgCache, 'dataclinic', 'models', 'astrlink-guard'));
}

function parseArgs(argv: readonly string[]): {
  fromLocal?: string;
  online: boolean;
  targetDir: string;
} {
  let fromLocal: string | undefined;
  let online = false;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from-local') {
      const next = argv[++i];
      if (!next) throw new Error('Missing directory after --from-local');
      fromLocal = resolve(next);
    } else if (arg === '--online') {
      online = true;
    } else if (arg === '--out' || arg === '--dir') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing directory after ${arg}`);
      outDir = resolve(next);
    } else if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (Boolean(fromLocal) === online) {
    throw new Error('Specify exactly one of --from-local <dir> or --online');
  }

  return {
    fromLocal,
    online,
    targetDir: outDir ?? defaultTargetDir(),
  };
}

function printUsage(): void {
  console.log(
    [
      'Usage:',
      '  npx tsx scripts/pull-ner-model.ts --from-local <dir> [--out <targetDir>]',
      '  npx tsx scripts/pull-ner-model.ts --online [--out <targetDir>]',
      '',
      'Defaults targetDir to $DATACLINIC_NER_MODEL_DIR, $CRAFT_CACHE_ROOT/dataclinic/models/astrlink-guard, or ~/.cache/dataclinic/models/astrlink-guard.',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const { fromLocal, online, targetDir } = parseArgs(process.argv.slice(2));
  if (fromLocal) {
    await copyAstrLinkModelFromLocal(fromLocal, targetDir);
  } else if (online) {
    await pullAstrLinkModel(targetDir, { mode: 'online' });
  }
  console.log(
    JSON.stringify(
      {
        status: 'verified',
        repository: ASTRLINK_MANIFEST.repository,
        revision: ASTRLINK_MANIFEST.revision,
        source: fromLocal ?? 'huggingface-online',
        targetDir,
        files: ASTRLINK_MANIFEST.files.map((f) => ({
          file: f.path.split('/').pop(),
          size: f.size,
          sha256: f.sha256,
        })),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  printUsage();
  process.exit(1);
});
