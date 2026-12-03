/**
 * Lets Node run the plugin's modules the way the host loads them.
 *
 * The plugin's modules import one another as `./name.js`, the form the host's
 * strict check accepts: it type-checks every module with its own settings and
 * refuses an import that ends in `.ts`. The host finds `name.ts` behind that
 * name; Node does not, so every command here that runs those modules starts
 * Node with this file under `--import`. A `.js` file that exists is still the
 * one imported. When Node starts the pane host suite, hand that file to the
 * real host, which supplies its own testing module.
 */

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const hostSuite = new URL("../plugins/llm-fleet/tests/pane.test.ts", import.meta.url);
const hostRunner = new URL("./host-pane-runner.ts", import.meta.url);

/** The pane suite Node starts, and the runner that hands it to the host. */
export const HOST_SUITE = hostSuite.href;
export const HOST_RUNNER = hostRunner.href;

/**
 * Whether this run is Node starting the pane suite: only under Node's own test
 * runner, and only for that one file, is the file swapped for the host's runner.
 */
export function hostSuiteHandoff(url: string): boolean {
  return Boolean(process.env.NODE_TEST_CONTEXT) && url === hostSuite.href;
}

registerHooks({
  load(url, context, nextLoad) {
    if (hostSuiteHandoff(url)) {
      return { format: "module", shortCircuit: true,
        source: "import " + JSON.stringify(hostRunner.href) + ";" };
    }
    return nextLoad(url, context);
  },
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative && context.parentURL !== undefined) {
      // Read the path from the URL, not the specifier, so a query or a hash
      // after `.js` neither hides the extension nor is lost from the import.
      const written = new URL(specifier, context.parentURL);
      if (written.pathname.endsWith(".js")) {
        const source = new URL(written.href);
        source.pathname = written.pathname.slice(0, -".js".length) + ".ts";
        if (!existsSync(fileURLToPath(written)) && existsSync(fileURLToPath(source))) {
          return nextResolve(source.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
