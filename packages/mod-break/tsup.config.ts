import { defineConfig } from 'tsup';

export default defineConfig({ entry: ['src/index.ts', 'src/harness.ts'], format: ['esm'], dts: false, sourcemap: false, clean: true, splitting: false, target: 'es2022' });
