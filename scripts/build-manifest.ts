/**
 * The last step of `pnpm run build`: writes `qauth-plugin.json`, the manifest
 * the package ships beside its code, from the compiled package. A QAuth
 * process that serves the admin API reads it and never runs the plugin; one
 * that serves sign-in refuses to start when the two differ. Never edit or
 * commit the file.
 */
import { writeFileSync } from 'node:fs';

import { AUTH_METHOD_PLUGIN_MANIFEST_FILE, authMethodPluginManifest } from '@qauth-labs/plugin-sdk';

const plugin: Readonly<Record<string, unknown>> = await import(
  new URL('../dist/index.js', import.meta.url).href
);

writeFileSync(
  new URL(`../${AUTH_METHOD_PLUGIN_MANIFEST_FILE}`, import.meta.url),
  `${JSON.stringify(authMethodPluginManifest(plugin), null, 2)}\n`
);
