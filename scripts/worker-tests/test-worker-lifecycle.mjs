import { test } from "node:test";

import { testHeatmap } from "./worker-lifecycle-heatmap.mjs";
import { testLocator } from "./worker-lifecycle-locator.mjs";
import { testNotifications } from "./worker-lifecycle-notifications.mjs";
import { testPersistence } from "./worker-lifecycle-persistence.mjs";
import { testPublicReads } from "./worker-lifecycle-public-reads.mjs";
import { createLifecycleRuntime } from "./worker-lifecycle-runtime.mjs";

// Separate runtimes keep provider modes, sockets and stored state within their domain.
for (const [name, scenarios] of [
  ["locator", testLocator],
  ["notifications", testNotifications],
  ["public reads", testPublicReads],
  ["persistence", testPersistence],
  ["heatmap", testHeatmap],
]) {
  await test(`native Workers: ${name}`, async (t) => {
    const runtime = await createLifecycleRuntime(t, { heatmap: name === "heatmap" });
    await scenarios(t, runtime);
  });
}
