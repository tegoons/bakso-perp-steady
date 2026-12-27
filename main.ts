// Entrypoint sandbox: salin file prediksi ke folder output.
// Prediksi sudah disiapkan sebagai PREDICTED.json di samping file ini,
// jadi tugas main.ts cuma memastikan file itu sampai ke /output utuh.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "PREDICTED.json");
const outDir = "/output";
const dest = join(outDir, "PREDICTED.json");

if (!existsSync(source)) {
  console.error(`PREDICTED.json tidak ditemukan di ${source}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
copyFileSync(source, dest);
console.log(`PREDICTED.json tersalin ke ${dest}`);
