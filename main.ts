// SKYHOOK entry program — hands the game to make.fun's grader.
// Node 22, standard library only. The deliverable is the game/ folder
// next to this file: static files a desktop browser opens offline
// (index.html plus its own ES modules, no libraries, no network).
// This program's only job is to place that folder, the screenshots and
// a dossier into the output directory the grader reads.
//
// Run it outside the grader with MAKEFUN_OUTPUT_DIR standing in for
// /output, e.g.:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts

import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-game.ts';

const root = fileURLToPath(new URL('.', import.meta.url));
const dest = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(dest, { recursive: true });
cpSync(join(root, 'game'), join(dest, 'game'), { recursive: true });

const shotsDir = join(root, 'screenshots');
mkdirSync(join(dest, 'screenshots'), { recursive: true });
if (existsSync(shotsDir)) {
  cpSync(shotsDir, join(dest, 'screenshots'), { recursive: true });
}

// Caps the scorer enforces: keep the dossier text bounded, at most four
// screenshots each under 256 KiB, and the game folder under its file,
// byte and path limits. Anything over those is refused outright.
const dossier = buildDossier(dest, {
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
});
writeFileSync(join(dest, 'dossier.json'), dossier);
