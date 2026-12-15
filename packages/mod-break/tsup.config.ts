import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/harness.ts'], format: ['esm'], splitting: false, dts: false, sourcemap: false, clean: true, target: 'es2022',
});
