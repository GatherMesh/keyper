import { build } from 'esbuild';
import { resolve } from 'node:path';

// Compile the same domain handlers as the legacy deployment. No cloud SDK
// or functions/node_modules is required by this build or runtime.
const result = await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/main.mjs',
  metafile: true,
  external: ['express', 'pg', 'mqtt', 'cookie'],
  plugins: [
    {
      name: 'portable-platform',
      setup(builder) {
        builder.onResolve({ filter: /^firebase-(admin|functions)\// }, ({ path }) => ({
          path: resolve(
            path === 'firebase-admin/firestore' ? 'src/documents.ts' : 'src/runtime.ts',
          ),
        }));
        builder.onResolve({ filter: /^#keyper-(mqtt|version)$/ }, ({ path }) => ({
          path: resolve(path === '#keyper-mqtt' ? 'src/messaging.ts' : 'src/version.ts'),
        }));
      },
    },
  ],
});
for (const file of Object.keys(result.metafile.inputs)) {
  if (file.includes('node_modules/') || file.endsWith('/mqtt-transport.ts'))
    throw Error('Unexpected bundled dependency ' + file);
}
