import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(
  fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version?: string };

export default defineConfig({
  plugins: [react()],
  define: {
    __ATRIS_MOBILE_VERSION__: JSON.stringify(pkg.version || '0.1.0'),
  },
});
