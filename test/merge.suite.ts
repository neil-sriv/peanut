import assert from "node:assert/strict";
import path from "node:path";
import MarkdownIt from "markdown-it";
import { markdownBlock, Registry, type Store } from "../src/index.ts";
import type { MergeSnapshot } from "../src/store.ts";
import type { App, Author } from "../src/types.ts";

/** One copy of a store, as on one machine. */
export interface Machine {
  /** Runs `fn` on this copy's store; on a Durable Object, inside that object. */
  run<T>(fn: (store: Store) => T): Promise<T>;
  /** What another copy merges this one from: its file on node, its snapshot on a Durable Object. */
  source(): Promise<string | MergeSnapshot>;
}

export interface MergeHarness {
  test: (name: string, fn: () => Promise<void> | void) => void;
  /** Opens `registry` on a fresh store of its own. */
  machine: (registry: Registry) => Promise<Machine>;
}

const md = new MarkdownIt();
const HUMAN: Author = { name: "adam", kind: "human" };
const AGENT: Author = { name: "agent", kind: "agent", session: "940d8cee" };
const PLAN = "# Plan\n\n## Why\n\nThe two stores drifted apart.\n\n## How\n\nOne library.\n";
const NOTHING = { threads: 0, messages: 0, statuses: 0, deleted: 0 };

function notesApp(pages: Map<string, string>): App {
  return {
    name: "notes",
    anchorTypes: [markdownBlock({ tokenize: (content) => ({ tokens: md.parse(content, {}) }) })],
    documentTypes: [
      {
        name: "notes.page",
        noun: "page",
        anchorTypes: ["markdown.block"],
        readContent: (key: string) => (pages.has(key) ? { content: pages.get(key)! } : null),
        displayName: (key: string) => path.basename(key),
      },
    ],
  };
}

function comment(store: Store, quote = "drifted apart", body = "Why?", author = HUMAN, pending = false): number {
  return store.createThread({ type: "notes.page", key: "a/plan.md", anchorType: "markdown.block", spec: { quote }, body, author, pending });
}

/** What a copy holds, by uid, which is what two copies can agree on. */
function contents(store: Store) {
  const found = store.threadsAt("notes.page", "a/plan.md");
  return (found?.threads ?? [])
    .map((t) => ({ uid: t.uid, status: t.status, quote: t.quote, waitingOn: t.waitingOn, messages: t.messages.map((m) => [m.uid, m.author, m.body]) }))
    .sort((x, y) => x.uid.localeCompare(y.uid));
}

export function registerMergeTests(h: MergeHarness): void {
  /** A machine with its own copy of the pages. */
  async function machine() {
    const pages = new Map([["a/plan.md", PLAN]]);
    return { pages, ...(await h.machine(new Registry().register(notesApp(pages)))) };
  }

  /** `from` merged into `into`. */
  async function merge(into: Machine, from: Machine) {
    const source = await from.source();
    return into.run((store) => store.merge(source));
  }

  /** Two machines, each merging the other in: a full sync. */
  async function sync(a: Machine, b: Machine) {
    const intoA = await merge(a, b);
    const intoB = await merge(b, a);
    return { intoA, intoB };
  }

  async function agree(a: Machine, b: Machine) {
    assert.deepEqual(await a.run(contents), await b.run(contents));
  }

  h.test("a thread and its messages merge into the other copy with the same uids, and merging again changes nothing", async () => {
    const a = await machine();
    const b = await machine();
    const uid = await a.run((store) => {
      const id = comment(store);
      store.reply(id, "Because each app forked it.", AGENT);
      return store.thread(id).thread.uid;
    });

    assert.deepEqual(await merge(b, a), { threads: 1, messages: 2, statuses: 0, deleted: 0 });
    await agree(a, b);
    const onB = await b.run((store) => store.threadsAt("notes.page", "a/plan.md")!.threads[0]!);
    assert.equal(onB.uid, uid);
    assert.equal(onB.waitingOn, "human");
    assert.equal(onB.state, "current");

    assert.deepEqual(await merge(b, a), NOTHING, "merging again is a no-op");
    assert.deepEqual(await merge(a, b), NOTHING, "and the other way has nothing new");
  });

  h.test("a thread is found by its uid as well as its id", async () => {
    const a = await machine();
    await a.run((store) => {
      const id = comment(store);
      const { uid } = store.thread(id).thread;
      assert.equal(store.thread(uid).thread.id, id);
      assert.equal(store.thread(String(id)).thread.uid, uid, "a string of digits is still an id");
      store.reply(uid, "On it.", AGENT);
      store.apply([{ suggestResolve: uid, message: "Done." }], AGENT);
      assert.equal(store.thread(id).thread.status, "suggested");
      const reply = store.thread(id).thread.messages[1]!;
      store.deleteMessage(uid, reply.uid, HUMAN);
      assert.equal(store.thread(id).thread.messages.length, 2);
    });
  });

  h.test("replies written on both machines at once both survive, in send order", async () => {
    const a = await machine();
    const b = await machine();
    const { id, uid } = await a.run((store) => {
      const id = comment(store);
      return { id, uid: store.thread(id).thread.uid };
    });
    await sync(a, b);

    await a.run((store) => store.reply(id, "From the laptop.", HUMAN));
    // Two copies order messages by send time. One sent in the same millisecond on both is ordered by local id, which is not shared.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await b.run((store) => store.reply(uid, "From the desktop.", AGENT));
    await sync(a, b);

    await agree(a, b);
    const [thread] = await a.run(contents);
    assert.deepEqual(thread!.messages.map((m) => m[2]), ["Why?", "From the laptop.", "From the desktop."]);
    assert.equal(thread!.waitingOn, "human");
  });

  h.test("of a resolve and a concurrent suggestion, resolve wins on both copies", async () => {
    const a = await machine();
    const b = await machine();
    const uid = await a.run((store) => store.thread(comment(store)).thread.uid);
    await sync(a, b);

    await a.run((store) => store.setStatus(uid, "resolved", HUMAN));
    await b.run((store) => store.setStatus(uid, "suggested", AGENT, "Fixed on this machine."));
    const { intoA, intoB } = await sync(a, b);

    assert.equal(intoA.statuses, 0, "the resolve stays");
    assert.equal(intoB.statuses, 1, "the suggestion gives way");
    assert.equal(await a.run((store) => store.thread(uid).thread.status), "resolved");
    assert.equal(await b.run((store) => store.thread(uid).thread.status), "resolved");
    await agree(a, b);
  });

  h.test("a reopen made after seeing a resolve survives the merge", async () => {
    const a = await machine();
    const b = await machine();
    const uid = await a.run((store) => {
      const id = comment(store);
      store.setStatus(id, "resolved", HUMAN);
      return store.thread(id).thread.uid;
    });
    await sync(a, b);

    await b.run((store) => store.setStatus(uid, "open", HUMAN, "Not quite."));
    await sync(a, b);

    const thread = await a.run((store) => store.thread(uid).thread);
    assert.equal(thread.status, "open");
    assert.equal(thread.waitingOn, "agent");
    await agree(a, b);
  });

  h.test("a delete on either copy wins, and a later merge does not bring the thread back", async () => {
    const a = await machine();
    const b = await machine();
    const { keptUid, goneUid, replyUid } = await a.run((store) => {
      const kept = comment(store, "One library.");
      const gone = comment(store);
      store.reply(kept, "A reply that goes.", AGENT);
      const keptThread = store.thread(kept).thread;
      return { keptUid: keptThread.uid, goneUid: store.thread(gone).thread.uid, replyUid: keptThread.messages[1]!.uid };
    });
    await sync(a, b);

    await b.run((store) => {
      store.deleteThread(goneUid, HUMAN);
      store.deleteMessage(keptUid, replyUid, HUMAN);
    });
    const { intoA } = await sync(a, b);

    assert.equal(intoA.deleted, 2);
    await a.run((store) => assert.throws(() => store.thread(goneUid), /No thread/));
    await agree(a, b);
    assert.deepEqual(await sync(a, b), { intoA: NOTHING, intoB: NOTHING });
  });

  h.test("a document whose last thread is deleted on one copy goes from both", async () => {
    const a = await machine();
    const b = await machine();
    const id = await a.run((store) => comment(store));
    await sync(a, b);
    await a.run((store) => store.deleteThread(id, HUMAN));
    await sync(a, b);
    assert.deepEqual(await a.run((store) => store.documents()), []);
    assert.deepEqual(await b.run((store) => store.documents()), []);
  });

  h.test("the human's drafts and pending replies stay on the machine they were written on", async () => {
    const a = await machine();
    const b = await machine();
    await a.run((store) => {
      const sent = comment(store);
      comment(store, "One library.", "Still drafting.", HUMAN, true);
      store.reply(sent, "Pending reply.", HUMAN, { pending: true });
    });

    assert.deepEqual(await merge(b, a), { threads: 1, messages: 1, statuses: 0, deleted: 0 });
    assert.equal(await b.run((store) => store.pendingCount()), 0);
    assert.equal(await a.run((store) => store.pendingCount()), 2, "and the source keeps them");
  });

  h.test("a revision only the other copy saw comes in as the next version here, and threads on it stay current", async () => {
    const a = await machine();
    const b = await machine();
    await a.run((store) => comment(store));
    await sync(a, b);
    a.pages.set("a/plan.md", PLAN.replace("One library.", "One shared library."));
    await a.run((store) => comment(store, "shared", "New?"));

    await merge(b, a);
    assert.deepEqual(await b.run((store) => store.revisions("notes.page", "a/plan.md").map((r) => r.seq)), [2, 1]);
    const states = await b.run((store) => store.threadsAt("notes.page", "a/plan.md")!.threads.map((t) => [t.quote, t.state]));
    assert.deepEqual(states, [["drifted apart", "carried"], ["shared", "current"]]);
  });

  h.test("a snapshot from a store migrated differently is refused before anything changes", async () => {
    const a = await machine();
    const b = await machine();
    await a.run((store) => comment(store));
    const old = { ...(await a.run((store) => store.snapshot())), coreVersion: 1 };
    await b.run((store) => assert.throws(() => store.merge(old), /1 core migrations and this store has 2/));
    assert.deepEqual(await b.run((store) => store.documents()), []);
  });

  h.test("a merge that brings something in rings the store's listeners once", async () => {
    const a = await machine();
    const b = await machine();
    await a.run((store) => comment(store));
    const source = await a.source();
    const rings = await b.run((store) => {
      let rings = 0;
      store.onWrite(() => rings++);
      store.merge(source);
      store.merge(source);
      return rings;
    });
    assert.equal(rings, 1);
  });
}
