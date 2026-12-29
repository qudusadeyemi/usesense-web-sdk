import { defineConfig } from 'tsup';

// USESENSE_DEBUG=1 builds the screenshot-rig variant into dist-debug/ with the
// capture engine's test hooks compiled in. The published build (dist/) has
// __USESENSE_DEBUG__ = false, so esbuild removes every hook.
const debug = process.env.USESENSE_DEBUG === '1';

// Two entry points: the core (`@usesense/web-sdk`) and the address check
// (`@usesense/web-sdk/address`). Code splitting puts the modules both use in
// shared chunks, so the address entry shares the core's runner, registry and
// capture engine (one copy of each) and the core never contains address code.
// esbuild splits ESM natively; tsup's splitting flag does the same for CJS.
export default defineConfig({
  entry: { index: 'src/index.ts', address: 'src/address/index.ts' },
  format: ['esm', 'cjs'],
  dts: !debug,
  splitting: true,
  sourcemap: true,
  clean: true,
  outDir: debug ? 'dist-debug' : 'dist',
  external: ['react', 'react-dom'],
  define: { __USESENSE_DEBUG__: debug ? 'true' : 'false' },
});
