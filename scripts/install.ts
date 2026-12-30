#!/usr/bin/env bun
/**
 * Clean local installer for agy-butler -> ~/.gemini/config/plugins/agy-butler
 *
 * 1. Bundles browser UI (`sidecars/butler/app.ts` -> `sidecars/butler/app.js`) via `bun build`.
 * 2. Copies ONLY runtime plugin payload files (omitting contributor-only files like
 *    AGENTS.md, docs/, tests/, Makefile, tsconfig.json, bun.lock, node_modules, app.ts, install.ts)
 *    so `agy plugin validate --strict` passes with zero warnings and zero node_modules bloat.
 * 3. Sets 0755 permissions on entry scripts and runs `agy plugin validate --strict`.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_TARGET = join(homedir(), '.gemini', 'config', 'plugins', 'agy-butler');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'package.json',
  'README.md',
  'mcp_config.json',
  'hooks.json',
  'assets',
  'lib',
  'mcp',
  'agents',
  'skills',
];

const SIDECAR_RUNTIME_FILES = [
  'sidecar.json',
  'main.ts',
  'index.html',
  'styles.css',
  'app.js',
];

const EXECUTABLE_FILES = [
  'mcp/server.ts',
  'scripts/hook.ts',
  'sidecars/butler/main.ts',
];

function parseArgs(argv: string[]) {
  let target = DEFAULT_TARGET;
  let uninstall = false;
  let skipValidate = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall') uninstall = true;
    else if (a === '--skip-validate') skipValidate = true;
    else if (a.startsWith('--target=')) target = resolve(a.slice('--target='.length));
    else if (a === '--target' && argv[i + 1]) target = resolve(argv[++i]);
  }
  return { target, uninstall, skipValidate };
}

async function buildFrontendUi(): Promise<void> {
  const entrypoint = join(REPO_ROOT, 'sidecars', 'butler', 'app.ts');
  const outdir = join(REPO_ROOT, 'sidecars', 'butler');
  const res = await Bun.build({
    entrypoints: [entrypoint],
    outdir,
    target: 'browser',
    naming: 'app.js',
    minify: false,
  });
  if (!res.success) {
    const details = res.logs.map((l) => l.message).join('\n');
    throw new Error(`Frontend UI bundle failed:\n${details}`);
  }
}

async function main(): Promise<void> {
  const { target, uninstall, skipValidate } = parseArgs(process.argv.slice(2));

  if (uninstall) {
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
      console.log(`Removed plugin at ${target}`);
    } else {
      console.log(`Plugin not installed at ${target}`);
    }
    return;
  }

  await buildFrontendUi();

  const parentDir = dirname(target);
  mkdirSync(parentDir, { recursive: true });
  // Stage outside ~/.gemini/config/plugins/ so Antigravity's live plugin watcher
  // never creates phantom plugin_data/agy-butler.staging-* folders during validation.
  const stagingRoot = join(homedir(), '.gemini');
  const staging = join(stagingRoot, `.agy-butler-staging-${process.pid}-${Date.now()}`);
  const backup = join(stagingRoot, `.agy-butler-prev-${process.pid}-${Date.now()}`);
  mkdirSync(staging, { recursive: true });

  try {
    for (const rel of RUNTIME_ENTRIES) {
      const src = join(REPO_ROOT, rel);
      if (!existsSync(src)) {
        throw new Error(`Missing required plugin entry: ${src}`);
      }
      cpSync(src, join(staging, rel), { recursive: true });
    }

    // Copy curated sidecar runtime files (omitting app.ts source)
    const sidecarTarget = join(staging, 'sidecars', 'butler');
    mkdirSync(sidecarTarget, { recursive: true });
    for (const file of SIDECAR_RUNTIME_FILES) {
      const src = join(REPO_ROOT, 'sidecars', 'butler', file);
      if (!existsSync(src)) {
        throw new Error(`Missing sidecar file: ${src}`);
      }
      cpSync(src, join(sidecarTarget, file));
    }

    // Copy only runtime hook script into scripts/ (omit install.ts)
    mkdirSync(join(staging, 'scripts'), { recursive: true });
    cpSync(join(REPO_ROOT, 'scripts', 'hook.ts'), join(staging, 'scripts', 'hook.ts'));

    for (const rel of EXECUTABLE_FILES) {
      const full = join(staging, rel);
      if (existsSync(full)) {
        chmodSync(full, 0o755);
      }
    }

    if (!skipValidate) {
      console.log('Running agy plugin validate --strict on staged payload ...');
      execFileSync('agy', ['plugin', 'validate', '--strict', staging], { stdio: 'inherit' });
    }

    const moveDirSafe = (srcDir: string, destDir: string): void => {
      try {
        renameSync(srcDir, destDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
          cpSync(srcDir, destDir, { recursive: true });
          rmSync(srcDir, { recursive: true, force: true });
          return;
        }
        throw err;
      }
    };

    const hadExisting = existsSync(target);
    if (hadExisting) {
      moveDirSafe(target, backup);
    }
    try {
      moveDirSafe(staging, target);
    } catch (swapErr) {
      if (hadExisting && existsSync(backup) && !existsSync(target)) {
        moveDirSafe(backup, target);
      }
      throw swapErr;
    }
    if (existsSync(backup)) {
      rmSync(backup, { recursive: true, force: true });
    }
    // Remove any legacy phantom plugin_data/agy-butler.staging-* folders created by older installs
    const pluginDataParent = join(homedir(), '.gemini', 'antigravity', 'plugin_data');
    if (existsSync(pluginDataParent)) {
      for (const name of readdirSync(pluginDataParent)) {
        if (name.startsWith('agy-butler.staging-')) {
          rmSync(join(pluginDataParent, name), { recursive: true, force: true });
        }
      }
    }
  } catch (err) {
    if (existsSync(staging)) {
      rmSync(staging, { recursive: true, force: true });
    }
    throw err;
  }

  console.log(`Installed agy-butler (Bun + TS) to ${target}`);
}

await main();
