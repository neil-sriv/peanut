import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openStore, STORE_FILE, type Registry } from "../src/index.ts";
import { registerStoreTests } from "./store.suite.ts";

const index = new URL("../src/index.ts", import.meta.url).href;
// Each child loads peanut first, then waits for one shared moment, so their opens collide instead of trickling in as their imports finish.
const child = `import { openStore, Registry } from ${JSON.stringify(index)};
  while (Date.now() < Number(process.argv[2]));
  try { (await openStore({ registry: new Registry(), dir: process.argv[1] })).close(); console.log("ok"); }
  catch (err) { console.log(err.message); }`;

registerStoreTests({
  test,
  sqliteFileExists: (dir) => fs.existsSync(path.join(dir, STORE_FILE)),
  open: async (registry) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peanut-store-"));
    const store = await openStore({ registry, dir });
    return { store, dir, again: (next: Registry) => openStore({ registry: next, dir }) };
  },
  processes: {
    freshDir: () => fs.mkdtempSync(path.join(os.tmpdir(), "peanut-race-")),
    open: (dir, at) =>
      new Promise<string>((resolve) => {
        let out = "";
        const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", child, dir, String(at)]);
        p.stdout.on("data", (chunk) => (out += chunk));
        p.on("close", () => resolve(out.trim()));
      }),
  },
});
