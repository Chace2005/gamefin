import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

export const PORT = Number(process.env.PORT || 8097);
export const HOST = process.env.HOST || '0.0.0.0';
export const DATA_DIR = path.resolve(
  process.env.GAMEFIN_DATA_DIR || path.join(ROOT_DIR, 'data')
);
export const DB_PATH = path.join(DATA_DIR, 'gamefin.db');
export const COVERS_DIR = path.join(DATA_DIR, 'covers');
export const SAVES_DIR = path.join(DATA_DIR, 'saves');
export const WEB_DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, COVERS_DIR, SAVES_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
