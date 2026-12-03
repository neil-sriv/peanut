import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore, Registry, STORE_FILE } from "../src/index.ts";
import { registerMergeTests } from "./merge.suite.ts";

registerMergeTests({
  test,
  machine: async (registry) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peanut-merge-"));
    const store = await openStore({ registry, dir });
    return { run: async (fn) => fn(store), source: async () => path.join(dir, STORE_FILE) };
  },
});

test("a store file migrated differently is refused before anything changes", async () => {
  const store = await openStore({ registry: new Registry(), dir: fs.mkdtempSync(path.join(os.tmpdir(), "peanut-merge-")) });
  const old = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "peanut-merge-old-")), STORE_FILE);
  const db = new DatabaseSync(old);
  db.exec("CREATE TABLE migrations (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO migrations VALUES ('core', 1);");
  db.close();
  assert.throws(() => store.merge(old), /1 core migrations and this store has 2/);
});
