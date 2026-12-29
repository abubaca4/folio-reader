import { readFileSync } from 'node:fs';
import path from 'node:path';

export function readAppStyles(): string {
  const stylesDir = path.resolve(__dirname, '..');
  const entry = path.join(stylesDir, 'app.css');
  return readFileSync(entry, 'utf8').replace(/@import\s+['"]([^'"]+)['"]\s*;/g, (_, file: string) =>
    readFileSync(path.resolve(stylesDir, file), 'utf8')
  );
}
