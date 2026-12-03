import { it } from "vitest";
import { doSqlite } from "../src/db.ts";
import { openStoreOn, type Store } from "../src/index.ts";
import { registerMergeTests } from "../test/merge.suite.ts";
import { durableObject } from "./harness.ts";

registerMergeTests({
  test: it,
  machine: async (registry) => {
    const inObject = durableObject();
    let store: Store | undefined;
    const run = <T>(fn: (store: Store) => T) => inObject((storage) => fn((store ??= openStoreOn(doSqlite(storage), registry))));
    return { run, source: () => run((s) => s.snapshot()) };
  },
});
