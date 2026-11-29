// gera o ficheiro estatico data/live-availability.json usado no github pages
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshAllLiveAvailability, closeSeatsioBrowser } from '../lib/availability.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = path.join(ROOT, 'data', 'live-availability.json');

try {
  const snapshot = await refreshAllLiveAvailability({ force: true });
  const entries = Object.values(snapshot.cities || {});
  const cityCount = entries.length;
  const liveCities = entries.filter((c) => c.sessions?.some((s) => s.live)).length;

  if (cityCount === 0 || liveCities === 0) {
    console.error(`Live fetch failed (${liveCities}/${cityCount} live); preserving existing snapshot if present.`);
    process.exit(1);
  }

  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`Generated ${OUTPUT_PATH} (${liveCities}/${cityCount} live cities at ${snapshot.checkedAt})`);
} finally {
  await closeSeatsioBrowser().catch(() => {});
}
