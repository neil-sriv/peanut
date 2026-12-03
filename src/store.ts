/**
 * The comment store: one SQLite file per app folder, holding threads on
 * documents and the revisions of those documents they were made on.
 *
 * Nothing can rebuild this data, and peanut never writes a document. A
 * document becomes tracked with its first thread. From then on, every
 * observe() records its content as a new revision when it changed, so each
 * thread can say which revision it was made on. Where a thread's anchor is
 * placed in a later revision is computed on read by its anchor type, never
 * stored.
 *
 * The viewer and any number of CLI processes share the file. WAL mode and a
 * busy timeout serialize their writes, and BEGIN IMMEDIATE keeps two writers
 * from claiming the same revision number. Those pragmas live in the node
 * driver (db-node.ts). The same statements run on a Durable Object through
 * doSqlite, whose SQLite rejects them and takes transactions with
 * transactionSync. PeanutStore (peanut-store.ts) is that store as async
 * methods a Durable Object RPC can call.
 *
 * Deleting is permanent and human-only. The CLI that agents use has no
 * delete verb, so in practice only the viewer deletes.
 *
 * A human's messages can be pending, like comments in a GitHub review that
 * is not yet submitted: stored and shown in the viewer, but hidden from every
 * agent-facing read until the human sends the batch. A pending message has no
 * sent_at yet. Sending stamps them all in one transaction, so an agent sees
 * the whole batch at once. A thread is a draft while its first message is
 * pending, and anything added to a draft joins it.
 */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDb, type Db, type SqlValue } from "./db.ts";
import { nodeSqlite, wrapNode } from "./db-node.ts";
import { StoreError } from "./errors.ts";
import { filterSql } from "./filter.ts";
import type { Registry } from "./registry.ts";
import { decodeResult, encodeResult, REQUESTS_TABLE } from "./requests.ts";
import { CORE_MIGRATIONS, migrate } from "./schema.ts";
import type {
  Author,
  DocumentFilter,
  DocumentInfo,
  JsonObject,
  Message,
  Revision,
  Ref,
  RevisionInput,
  Status,
  StoredRevision,
  ThreadView,
} from "./types.ts";

export const STORE_FILE = "peanut.sqlite3";

export const STATUS_LABELS: Record<Status, string> = { open: "open", suggested: "suggested resolved", resolved: "resolved" };

// The statuses each kind of author may move a thread to, and from which.
// Agents can only say a thread is done. Humans resolve and reopen.
const TRANSITIONS: Record<Author["kind"], Partial<Record<Status, Status[]>>> = {
  agent: { suggested: ["open"] },
  human: { resolved: ["open", "suggested"], open: ["suggested", "resolved"] },
};

const THREAD_ROW = "SELECT t.*, f.first_message_id, f.draft, f.waiting_on FROM threads t JOIN thread_facts f ON f.thread_id = t.id";

// Rows as SQLite returns them, named as the schema (schema.ts) names columns.
interface DocumentRow {
  id: number;
  type: string;
  key: string;
  created_at: string;
}

interface RevisionRow {
  id: number;
  document_id: number;
  seq: number;
  sha256: string;
  content: string;
  meta: string;
  observed_at: string;
}

interface ThreadRow {
  id: number;
  uid: string;
  document_id: number;
  revision_id: number;
  anchor_type: string;
  anchor: string;
  quote: string;
  status: Status;
  status_by: string | null;
  status_at: string | null;
  status_seq: number;
  created_at: string;
  first_message_id: number;
  draft: number;
  waiting_on: Author["kind"] | null;
}

interface MessageRow {
  id: number;
  uid: string;
  thread_id: number;
  author: string;
  author_kind: Author["kind"];
  session: string | null;
  body: string;
  revision_seq: number;
  created_at: string;
  sent_at: string | null;
}

/** A tracked document as documents() lists it. */
export interface DocumentSummary {
  type: string;
  key: string;
  createdAt: string;
  threads: number;
  /** Unresolved threads whose turn is the human's: an agent answered, or suggested resolving. Drafts count on neither side. */
  waitingOnHuman: number;
  /** Unresolved threads whose turn is an agent's: the human spoke last. */
  waitingOnAgent: number;
}

export interface ReadOptions {
  /** The viewer's view: drafts and pending messages too. */
  includePending?: boolean;
  /** Each thread's source text, from its anchor type. */
  excerpts?: boolean;
}

export interface ThreadsAt {
  document: DocumentInfo;
  revision: StoredRevision;
  threads: ThreadView[];
}

export interface CreateThread {
  type: string;
  key: string;
  /** The content the commenter saw. Without it the document type reads the document as it is now. */
  content?: string;
  meta?: JsonObject;
  anchorType: string;
  spec?: unknown;
  body: string;
  author: Author;
  pending?: boolean;
}

export type Action = { reply: Ref; message: string } | { suggestResolve: Ref; message: string };

/** What a merge brought in from the other store. */
export interface MergeReport {
  threads: number;
  messages: number;
  /** Threads whose status the other store's won. */
  statuses: number;
  /** Threads and messages deleted because the other store had deleted them. */
  deleted: number;
}

/**
 * The rows of a store that merge() reads, as plain data: its core migration
 * count, tombstones, documents and revisions, and its sent threads and
 * messages. Drafts and pending messages are left out.
 */
export interface MergeSnapshot {
  coreVersion: number;
  tombstones: { uid: string; kind: string; deleted_at: string }[];
  documents: DocumentRow[];
  revisions: RevisionRow[];
  threads: Omit<ThreadRow, "first_message_id" | "draft" | "waiting_on">[];
  messages: (Omit<MessageRow, "revision_seq"> & { revision_id: number; thread_uid: string })[];
}

/** Reads `db`'s snapshot. A store migrated differently yields only its version, which merge() refuses. */
function readSnapshot(db: Db): MergeSnapshot {
  const coreVersion = Number(db.get<{ version: number }>("SELECT version FROM migrations WHERE namespace = 'core'")?.version ?? 0);
  const snapshot: MergeSnapshot = { coreVersion, tombstones: [], documents: [], revisions: [], threads: [], messages: [] };
  if (coreVersion !== CORE_MIGRATIONS.length) return snapshot;
  // Copied into plain objects: node:sqlite's rows have a null prototype.
  const read = <T>(sql: string): T[] => db.all<T>(sql).map((row) => ({ ...row }));
  snapshot.tombstones = read("SELECT uid, kind, deleted_at FROM tombstones ORDER BY uid");
  snapshot.documents = read("SELECT * FROM documents ORDER BY id");
  snapshot.revisions = read("SELECT * FROM revisions ORDER BY document_id, seq");
  snapshot.threads = read("SELECT t.* FROM threads t JOIN thread_facts f ON f.thread_id = t.id WHERE NOT f.draft ORDER BY t.id");
  snapshot.messages = read(
    "SELECT m.*, t.uid AS thread_uid FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.sent_at IS NOT NULL ORDER BY m.id",
  );
  return snapshot;
}

// Of two concurrent status changes, the one ranked higher wins: resolve wins.
const STATUS_RANK: Record<Status, number> = { open: 0, suggested: 1, resolved: 2 };

type StatusFields = Pick<ThreadRow, "status" | "status_by" | "status_at" | "status_seq">;

/**
 * Whether `incoming`'s status should replace `local`'s in a merge: the later
 * change wins, by status_seq; between concurrent ones, the higher-ranked
 * status, then the later time and author, so both copies pick the same.
 */
function statusWins(incoming: StatusFields, local: StatusFields): boolean {
  const key = (t: StatusFields) => [Number(t.status_seq), STATUS_RANK[t.status], t.status_at ?? "", t.status_by ?? ""] as const;
  const [a, b] = [key(incoming), key(local)];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Whether `ref` is an integer id (a number, or a string of digits) rather than a uid. */
function isId(ref: Ref): boolean {
  return typeof ref === "number" || /^\d+$/.test(ref);
}

function isRef(ref: unknown): ref is Ref {
  return Number.isInteger(ref) || (typeof ref === "string" && ref.length > 0);
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Opens the store in `dir` (from findFolder() and prepareFolder()), creating
 * it on first use, and migrates the core's and `registry`'s apps' tables.
 * node:sqlite loads lazily, so a Node without it fails here instead of at
 * import time.
 */
export async function openStore({ registry, dir }: { registry: Registry; dir: string }): Promise<Store> {
  return openStoreOn(await nodeSqlite(path.join(dir, STORE_FILE)), registry);
}

/**
 * Migrates `db` and returns the store on it. openStore() uses this for the
 * file; a Durable Object uses it for doSqlite(ctx.storage).
 */
export function openStoreOn(db: Db, registry: Registry): Store {
  migrate(db, registry);
  enableForeignKeys(db);
  return new Store(db, registry);
}

function enableForeignKeys(db: Db): void {
  try {
    db.exec("PRAGMA foreign_keys = ON");
  } catch (err) {
    // Node always accepts this. The schema spike found Durable Object SQLite
    // accepts it too; if a runtime rejects it, foreign keys stay at the
    // engine default instead of refusing to open.
    if (db.kind === "node") throw err;
  }
}

interface PeerWrites {
  sharedWrites(): number;
  setSharedWrites(n: number): void;
}

export class Store {
  #db: Db;
  /** The node:sqlite handle, when this store has one. Apps prepare() their own statements on it. */
  #sqlite: DatabaseSync | undefined;
  #facade: DatabaseSync | undefined;
  #registry: Registry;
  #writes = 0;
  /** Set only for doSqlite, so two handles on one Durable Object share a change token. */
  #peer: PeerWrites | undefined;
  #listeners = new Set<() => void>();
  /** Set by withRequest while a write runs, so the transaction can record its result. */
  #requestId: string | undefined;

  constructor(db: DatabaseSync | Db, registry: Registry) {
    const driver = isDb(db) ? db : wrapNode(db);
    this.#db = driver;
    this.#registry = registry;
    this.#sqlite = nodeHandle(driver);
    this.#peer = peerWrites(driver);
  }

  close(): void {
    this.#db.close();
  }

  /** The SQLite handle, for reading an app's own tables. Write them with write(), so readers hear about it. */
  get db(): DatabaseSync {
    if (this.#sqlite) return this.#sqlite;
    return (this.#facade ??= facadeFor(this.#db));
  }

  /**
   * Runs `fn` under the write lock, for an app's writes to its own tables
   * (diffview's viewed marks, say). It counts as a write: the change token
   * moves and onWrite() listeners hear about it once it commits. A throw
   * rolls back everything `fn` did.
   */
  write<T>(fn: (db: DatabaseSync) => T): T {
    return this.#transaction(() => {
      this.#wrote();
      return fn(this.db);
    });
  }

  /**
   * Runs `fn` once per `requestId`. A later call with the same id returns the
   * first result and does not write again. PeanutStore uses this; a store
   * opened with openStore() has no requests table, so it never sets an id.
   * The result must be JSON. An empty id is refused so every write does not
   * collapse onto one row.
   */
  withRequest<T>(requestId: string | undefined, fn: () => T): T {
    if (requestId === undefined) return fn();
    if (!requestId.trim()) throw new StoreError("A requestId must not be empty.");
    const prior = this.#readRequest(requestId);
    if (prior.hit) return prior.value as T;
    this.#requestId = requestId;
    try {
      return fn();
    } catch (err) {
      // A second process can commit the same id between the read and the
      // insert. Its row wins; ours rolled back with the failed insert.
      const raced = this.#readRequest(requestId);
      if (raced.hit) return raced.value as T;
      throw err;
    } finally {
      this.#requestId = undefined;
    }
  }

  /** Changes whenever this process or another one writes to the store. */
  changeToken(): string {
    // Node: data_version moves when another process commits, #writes when
    // this one does. A Durable Object has one connection, so data_version
    // does not see the other handle; #peer is that handle's shared count.
    const version = this.#dataVersion();
    const writes = this.#peer ? this.#peer.sharedWrites() : this.#writes;
    return `${version}:${writes}`;
  }

  /** Calls `listener` after each write this process commits. Returns a function that stops it. */
  onWrite(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The tracked document, or null when it has no threads. */
  document(type: string, key: string): DocumentRow | null {
    return this.#get<DocumentRow>("SELECT * FROM documents WHERE type = ? AND key = ?", type, key) ?? null;
  }

  /** Tracked documents matching `filter`, by type and key, with how many threads each has, and whose turn its unresolved ones are. */
  documents(filter: DocumentFilter = null): DocumentSummary[] {
    const where = filterSql(filter);
    return this.#all<DocumentSummary>(
      `SELECT d.type, d.key, d.created_at AS createdAt, (SELECT count(*) FROM threads t WHERE t.document_id = d.id) AS threads,
         (SELECT count(*) FROM threads t JOIN thread_facts f ON f.thread_id = t.id WHERE t.document_id = d.id AND f.waiting_on = 'human') AS waitingOnHuman,
         (SELECT count(*) FROM threads t JOIN thread_facts f ON f.thread_id = t.id WHERE t.document_id = d.id AND f.waiting_on = 'agent') AS waitingOnAgent
       FROM documents d WHERE ${where.sql} ORDER BY d.type, d.key`,
      ...where.params,
    );
  }

  /**
   * Records a tracked document's content as a new revision when it changed.
   * `input` is what the caller already read; without it the document type
   * reads it. Returns {document, revision}, or null for a document without
   * threads. A document that is gone keeps its last revision.
   */
  observe(type: string, key: string, input?: RevisionInput): { document: DocumentRow; revision: StoredRevision } | null {
    const document = this.document(type, key);
    if (!document) return null;
    const current = input ?? this.#registry.documentType(type).readContent(key);
    if (!current) return { document, revision: this.#info(this.#latestRevision(document.id)!) };
    return this.#transaction(() => ({ document, revision: this.#info(this.#recordRevision(document.id, current)) }));
  }

  /** A tracked document's stored content with hash `sha`, or null. */
  contentForSha(type: string, key: string, sha: string): string | null {
    const document = this.document(type, key);
    return (document && this.#revisionBySha(document.id, sha)?.content) ?? null;
  }

  /**
   * Starts a thread on what the commenter saw and returns its id.
   * `anchorType` pins the thread from `spec`. The document becomes tracked
   * if it was not already. A `pending` thread stays hidden from agents until
   * the human sends the batch.
   */
  createThread({ type, key, content, meta, anchorType, spec = {}, body, author, pending = false }: CreateThread): number {
    if (!body?.trim()) throw new StoreError("A comment needs a message.");
    if (pending && author.kind !== "human") throw new StoreError("Only a human batches comments.");
    const documentType = this.#registry.documentType(type);
    if (!this.#registry.allows(type, anchorType)) {
      throw new StoreError(`A thread on a ${documentType.noun} cannot be pinned with ${anchorType}. It allows ${documentType.anchorTypes.join(", ")}.`);
    }
    const input = content !== undefined ? { content, meta } : documentType.readContent(key);
    if (!input) throw new StoreError(`${documentType.displayName(key)} is gone, so there is nothing to comment on.`);
    const seen: Revision = { seq: null, sha256: sha256(input.content), content: input.content, meta: input.meta ?? {} };

    // Pin before taking the write lock: an anchor type may read files or git to do it.
    const pinned = this.#registry.anchorType(anchorType).create(seen, spec);
    return this.#transaction(() => {
      const document = this.#findOrInsertDocument(type, key);
      const revision = this.#revisionBySha(document.id, seen.sha256) ?? this.#recordRevision(document.id, input);
      const thread = this.#get<{ id: number }>(
        `INSERT INTO threads (uid, document_id, revision_id, anchor_type, anchor, quote, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        randomUUID(),
        document.id,
        revision.id,
        anchorType,
        JSON.stringify(pinned.anchor ?? {}),
        pinned.quote ?? "",
        now(),
      )!;
      this.#insertMessage(thread.id, revision.id, body, author, pending);
      this.#wrote();
      return Number(thread.id);
    });
  }

  /**
   * Adds a message. A human reply to a suggested thread reopens it at once;
   * if the reply is `pending`, the thread still waits on the human until the
   * batch is sent. A reply to a draft thread is pending too, so no agent ever
   * sees a reply before the comment it answers.
   */
  reply(threadId: Ref, body: string, author: Author, { pending = false } = {}): void {
    if (!body?.trim()) throw new StoreError("A reply needs a message.");
    if (pending && author.kind !== "human") throw new StoreError("Only a human batches comments.");
    this.#transaction(() => {
      const thread = this.#visibleThreadRow(threadId, author);
      this.#insertMessage(thread.id, this.#latestRevision(thread.document_id)!.id, body, author, pending || Boolean(thread.draft));
      if (author.kind === "human" && thread.status === "suggested") this.#updateStatus(thread.id, "open", author);
      this.#wrote();
    });
  }

  /**
   * Moves a thread to `status` if `author` may: agents suggest resolving,
   * which needs a message saying what changed, and humans resolve or reopen.
   * An optional `body` is added as a message first. A reopen without one
   * records "Reopened." so the thread shows it waits on the agent again.
   * With `pending`, that message joins the human's batch.
   */
  setStatus(threadId: Ref, status: Status, author: Author, body?: string, { pending = false } = {}): void {
    this.#transaction(() => this.#setStatus(threadId, status, author, body, { pending }));
  }

  /**
   * Applies a list of agent actions in one transaction, all or none. One
   * write wakes the viewer once, however many threads it answers.
   */
  apply(actions: Action[], author: Author): void {
    if (!Array.isArray(actions) || !actions.length) throw new StoreError("Give a non-empty list of actions.");
    this.#transaction(() => {
      actions.forEach((action, i) => {
        const where = `Action ${i + 1}`;
        if (typeof action?.message !== "string" || !action.message.trim()) throw new StoreError(`${where} needs a message.`);
        if ("reply" in action && isRef(action.reply)) {
          const thread = this.#visibleThreadRow(action.reply, author);
          this.#insertMessage(thread.id, this.#latestRevision(thread.document_id)!.id, action.message, author, false);
          this.#wrote();
        } else if ("suggestResolve" in action && isRef(action.suggestResolve)) {
          this.#setStatus(action.suggestResolve, "suggested", author, action.message, { pending: false });
        } else {
          throw new StoreError(`${where} must name a thread with "reply" or "suggestResolve".`);
        }
      });
    });
  }

  /** How many messages wait in the human's unsent batch. */
  pendingCount(): number {
    return Number(this.#get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE sent_at IS NULL")!.n);
  }

  /**
   * Sends every pending message in one transaction and returns how many went.
   * Each takes a send time later than every sent message, so a reply drafted
   * before an agent's answer still reads as the latest word, even when both
   * land in the same millisecond.
   */
  sendPending(author: Author): number {
    if (author.kind !== "human") throw new StoreError("Only a human sends a batch.");
    return this.#transaction(() => {
      const latest = this.#get<{ at: string | null }>("SELECT max(sent_at) AS at FROM messages")!.at;
      const at = new Date(Math.max(Date.now(), latest ? Date.parse(latest) + 1 : 0)).toISOString();
      const changes = Number(this.#run("UPDATE messages SET sent_at = ? WHERE sent_at IS NULL", at));
      if (changes) this.#wrote();
      return changes;
    });
  }

  /** Deletes every pending message, and every thread that was only a draft. Returns how many messages went. */
  discardPending(author: Author): number {
    if (author.kind !== "human") throw new StoreError("Only a human discards a batch.");
    return this.#transaction(() => {
      const drafts = this.#all<{ id: number; document_id: number }>(
        "SELECT t.id, t.document_id FROM threads t JOIN thread_facts f ON f.thread_id = t.id WHERE f.draft",
      );
      const count = Number(this.#run("DELETE FROM messages WHERE sent_at IS NULL"));
      for (const draft of drafts) this.#deleteThreadRows(draft.id, draft.document_id);
      if (count) this.#wrote();
      return count;
    });
  }

  /**
   * Permanently deletes a thread and its messages. Only a human may. When it
   * was the document's last thread, its stored revisions go too, because only
   * documents with threads keep copies.
   */
  deleteThread(threadId: Ref, author: Author): void {
    if (author.kind !== "human") throw new StoreError("Only a human deletes comments.");
    this.#transaction(() => {
      const thread = this.#threadRow(threadId);
      this.#tombstone(thread.uid, "thread");
      this.#deleteThreadRows(thread.id, thread.document_id);
      this.#wrote();
    });
  }

  /** Permanently deletes one reply. Only a human may. The first message goes only with its thread. */
  deleteMessage(threadId: Ref, messageId: Ref, author: Author): void {
    if (author.kind !== "human") throw new StoreError("Only a human deletes comments.");
    this.#transaction(() => {
      const thread = this.#threadRow(threadId);
      const message = this.#get<{ id: number; uid: string }>(
        `SELECT id, uid FROM messages WHERE ${isId(messageId) ? "id" : "uid"} = ? AND thread_id = ?`,
        isId(messageId) ? Number(messageId) : String(messageId),
        thread.id,
      );
      if (!message) throw new StoreError(`Thread #${thread.id} has no message ${messageId}.`);
      if (message.id === thread.first_message_id) throw new StoreError("The first message is the comment itself. Delete the thread instead.");
      this.#tombstone(message.uid, "message");
      this.#run("DELETE FROM messages WHERE id = ?", message.id);
      this.#wrote();
    });
  }

  /** One stored revision of a tracked document, with its content, or null. */
  revisionAt(type: string, key: string, seq: number): StoredRevision | null {
    const document = this.document(type, key);
    const revision = document && this.#get<RevisionRow>("SELECT * FROM revisions WHERE document_id = ? AND seq = ?", document.id, seq);
    return revision ? this.#info(revision) : null;
  }

  /** A tracked document's revisions, newest first, with how many threads each one started. */
  revisions(type: string, key: string): (StoredRevision & { threads: number })[] {
    const document = this.document(type, key);
    if (!document) return [];
    return this.#all<RevisionRow & { threads: number }>(
      `SELECT r.*, (SELECT count(*) FROM threads t WHERE t.revision_id = r.id) AS threads
       FROM revisions r WHERE r.document_id = ? ORDER BY r.seq DESC`,
      document.id,
    ).map((row) => ({ ...this.#info(row), threads: row.threads }));
  }

  /**
   * Ids of threads waiting on an agent in documents matching `filter`, and
   * with a sent message newer than message id `after` when given. Cheap
   * enough to run on every doorbell ring.
   */
  waitingOnAgent({ filter = null, after = 0 }: { filter?: DocumentFilter; after?: number } = {}): number[] {
    const where = filterSql(filter);
    return this.#all<{ id: number }>(
      `SELECT t.id FROM threads t
       JOIN thread_facts f ON f.thread_id = t.id JOIN documents d ON d.id = t.document_id
       WHERE f.waiting_on = 'agent' AND ${where.sql}
         AND (SELECT max(id) FROM messages WHERE thread_id = t.id AND sent_at IS NOT NULL) > ?
       ORDER BY t.id`,
      ...where.params,
      after,
    ).map((row) => Number(row.id));
  }

  /** The newest sent message's id: the cursor `wait --after` takes. 0 in an empty store. */
  cursor(): number {
    return Number(this.#get<{ id: number | null }>("SELECT max(id) AS id FROM messages WHERE sent_at IS NOT NULL")!.id ?? 0);
  }

  /**
   * Every thread on a document, placed in one of its revisions: the one
   * whose content hashes to `sha`, or the latest. Threads made after that
   * revision are left out, and so are drafts and pending messages unless
   * `includePending` (the viewer) asks for them. Returns null when the
   * document has no threads or no such revision.
   */
  threadsAt(type: string, key: string, { sha, ...options }: ReadOptions & { sha?: string } = {}): ThreadsAt | null {
    const document = this.document(type, key);
    if (!document) return null;
    const revision = sha ? this.#revisionBySha(document.id, sha) : this.#latestRevision(document.id);
    if (!revision) return null;
    const rows = this.#all<ThreadRow>(
      `${THREAD_ROW} WHERE t.document_id = ? AND t.revision_id IN (SELECT id FROM revisions WHERE document_id = ? AND seq <= ?) ORDER BY t.id`,
      document.id,
      document.id,
      revision.seq,
    );
    return { document: this.#documentInfo(document), revision: this.#info(revision), threads: this.#views(document, revision, rows, options) };
  }

  /** threadsAt() for every tracked document matching `filter`, at its latest revision, leaving out documents with nothing to show. */
  threadsIn(filter: DocumentFilter, options: ReadOptions = {}): ThreadsAt[] {
    return this.documents(filter)
      .map((d) => this.threadsAt(d.type, d.key, options))
      .filter((group): group is ThreadsAt => Boolean(group?.threads.length));
  }

  /** One thread, placed in its document's latest revision. A draft does not exist for agents. */
  thread(threadId: Ref, options: ReadOptions = {}): { document: DocumentInfo; revision: StoredRevision; thread: ThreadView } {
    const row = this.#threadRow(threadId);
    const document = this.#documentById(row.document_id);
    const revision = this.#latestRevision(document.id)!;
    const [view] = this.#views(document, revision, [row], options);
    if (!view) throw new StoreError(`No thread #${threadId}.`);
    return { document: this.#documentInfo(document), revision: this.#info(revision), thread: view };
  }

  /**
   * Moves a tracked document from `from` to `to`, threads and revisions with
   * it. Ids stay. Archiving a spec is this plus the file move. Refuses a key
   * that is already tracked, so two documents never collapse into one.
   */
  renameDocument(type: string, from: string, to: string): void {
    if (!type || !from || !to) throw new StoreError("A document needs a type and two keys.");
    this.#transaction(() => {
      const document = this.document(type, from);
      if (!document) throw new StoreError(`No tracked document "${from}".`);
      if (from === to) return;
      if (this.document(type, to)) throw new StoreError(`A document is already tracked at "${to}".`);
      this.#run("UPDATE documents SET key = ? WHERE id = ?", to, document.id);
      this.#wrote();
    });
  }

  /** The document a thread is on, so callers can observe it before acting. */
  documentOf(threadId: Ref): { type: string; key: string } {
    const document = this.#documentById(this.#threadRow(threadId).document_id);
    return { type: document.type, key: document.key };
  }

  /**
   * Merges another copy of this store (from a second machine, say) into this
   * one, and reports what came in. `source` is that copy's file (node only),
   * a Db open on it, or its snapshot(); a Durable Object, which cannot reach
   * another object's storage, merges the snapshot that object returns. The
   * source is only read. Run on both copies in turn, or on one copy that is
   * then shared, it leaves them agreeing: merging is commutative and
   * idempotent, so a sync that merges whenever both sides changed converges.
   *
   * - Documents match by type and key, revisions by content hash, threads
   *   and messages by uid. A revision the source alone has takes the next
   *   seq here, so "v3" can differ between copies; uids never do. Rows that
   *   come in get new local integer ids, so "#12" is local to a store too.
   * - A thread's status follows its latest change, counted by status_seq.
   *   Of two concurrent changes (the same count), resolve wins, then
   *   suggested, so a reopen made after seeing a resolve survives a merge,
   *   while a resolve made at the same time as an agent's suggestion wins.
   * - Deletes win: a thread or message either copy deleted is deleted in
   *   both, through tombstones.
   * - The human's drafts and pending messages stay where they were written.
   *   Only sent messages, and threads whose first message is sent, merge.
   * - Apps' own tables are the apps' to merge.
   */
  merge(source: string | Db | MergeSnapshot): MergeReport {
    const snapshot = typeof source === "string" ? this.#readFile(source) : isDb(source) ? readSnapshot(source) : source;
    if (snapshot.coreVersion !== CORE_MIGRATIONS.length) {
      const name = typeof source === "string" ? source : "The other store";
      throw new StoreError(
        `${name} has ${snapshot.coreVersion} core migrations and this store has ${CORE_MIGRATIONS.length}. Open it with this version of peanut first, so both are migrated alike.`,
      );
    }
    return this.#transaction(() => this.#mergeFrom(snapshot));
  }

  /** What merge() reads from this copy, as plain rows that can cross a Durable Object RPC. */
  snapshot(): MergeSnapshot {
    return readSnapshot(this.#db);
  }

  #readFile(file: string): MergeSnapshot {
    if (!this.#sqlite) throw new StoreError("Only a store on node:sqlite merges a file. Pass the other store's snapshot() instead.");
    const Database = this.#sqlite.constructor as new (file: string, options: { readOnly: boolean }) => DatabaseSync;
    const other = wrapNode(new Database(file, { readOnly: true }));
    try {
      return readSnapshot(other);
    } finally {
      other.close();
    }
  }

  #mergeFrom(source: MergeSnapshot): MergeReport {
    const report: MergeReport = { threads: 0, messages: 0, statuses: 0, deleted: 0 };

    for (const t of source.tombstones) {
      this.#run("INSERT INTO tombstones (uid, kind, deleted_at) VALUES (?, ?, ?) ON CONFLICT (uid) DO NOTHING", t.uid, t.kind, t.deleted_at);
    }
    const dead = (uid: string) => Boolean(this.#get("SELECT 1 FROM tombstones WHERE uid = ?", uid));

    // Documents and revisions first: incoming threads and messages point at them.
    const documents = new Map<number, number>();
    const revisions = new Map<number, number>();
    const localRevision = (sourceId: number): number => {
      const id = revisions.get(sourceId);
      if (id === undefined) throw new StoreError(`The source store has no revision ${sourceId}.`);
      return id;
    };
    for (const d of source.documents) {
      const local =
        this.document(d.type, d.key) ??
        this.#get<DocumentRow>("INSERT INTO documents (type, key, created_at) VALUES (?, ?, ?) RETURNING *", d.type, d.key, d.created_at)!;
      documents.set(Number(d.id), Number(local.id));
    }
    for (const r of source.revisions) {
      const documentId = documents.get(Number(r.document_id));
      if (documentId === undefined) throw new StoreError(`The source store has no document ${r.document_id}.`);
      const found =
        this.#revisionBySha(documentId, r.sha256) ??
        this.#get<RevisionRow>(
          `INSERT INTO revisions (document_id, seq, sha256, content, meta, observed_at)
           VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM revisions WHERE document_id = ?), ?, ?, ?, ?) RETURNING *`,
          documentId,
          documentId,
          r.sha256,
          r.content,
          r.meta,
          r.observed_at,
        )!;
      revisions.set(Number(r.id), Number(found.id));
    }

    // Threads: new ones come in, known ones take the winning status.
    for (const t of source.threads) {
      if (dead(t.uid)) continue;
      const local = this.#get<StatusFields & { id: number }>("SELECT id, status, status_by, status_at, status_seq FROM threads WHERE uid = ?", t.uid);
      if (!local) {
        this.#run(
          `INSERT INTO threads (uid, document_id, revision_id, anchor_type, anchor, quote, status, status_by, status_at, status_seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          t.uid,
          documents.get(Number(t.document_id))!,
          localRevision(Number(t.revision_id)),
          t.anchor_type,
          t.anchor,
          t.quote,
          t.status,
          t.status_by,
          t.status_at,
          t.status_seq,
          t.created_at,
        );
        report.threads++;
      } else if (statusWins(t, local)) {
        this.#run("UPDATE threads SET status = ?, status_by = ?, status_at = ?, status_seq = ? WHERE id = ?", t.status, t.status_by, t.status_at, t.status_seq, local.id);
        report.statuses++;
      }
    }

    // Sent messages on threads this store has.
    for (const m of source.messages) {
      if (dead(m.uid) || this.#get("SELECT 1 FROM messages WHERE uid = ?", m.uid)) continue;
      const thread = this.#get<{ id: number }>("SELECT id FROM threads WHERE uid = ?", m.thread_uid);
      if (!thread) continue;
      this.#run(
        `INSERT INTO messages (uid, thread_id, revision_id, author, author_kind, session, body, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.uid,
        thread.id,
        localRevision(Number(m.revision_id)),
        m.author,
        m.author_kind,
        m.session,
        m.body,
        m.created_at,
        m.sent_at,
      );
      report.messages++;
    }

    // Deletes either copy made.
    for (const { uid, kind } of this.#all<{ uid: string; kind: string }>("SELECT uid, kind FROM tombstones")) {
      if (kind === "thread") {
        const thread = this.#get<{ id: number; document_id: number }>("SELECT id, document_id FROM threads WHERE uid = ?", uid);
        if (thread) {
          this.#deleteThreadRows(thread.id, thread.document_id);
          report.deleted++;
        }
      } else if (this.#run("DELETE FROM messages WHERE uid = ?", uid)) {
        report.deleted++;
      }
    }

    // A document whose every thread was a draft there, or deleted here, came over empty.
    for (const id of documents.values()) {
      if (!this.#get("SELECT 1 FROM threads WHERE document_id = ?", id)) {
        this.#run("DELETE FROM revisions WHERE document_id = ?", id);
        this.#run("DELETE FROM documents WHERE id = ?", id);
      }
    }

    if (report.threads || report.messages || report.statuses || report.deleted) this.#wrote();
    return report;
  }

  #tombstone(uid: string, kind: "thread" | "message"): void {
    this.#run("INSERT INTO tombstones (uid, kind, deleted_at) VALUES (?, ?, ?) ON CONFLICT (uid) DO NOTHING", uid, kind, now());
  }

  // Rows come back named as each query aliases them. node:sqlite's have a null prototype; #info copies the ones callers keep.
  #get<T>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#db.get<T>(sql, ...params);
  }

  #all<T>(sql: string, ...params: SqlValue[]): T[] {
    return this.#db.all<T>(sql, ...params);
  }

  /** Runs a write and returns how many rows it changed. */
  #run(sql: string, ...params: SqlValue[]): number {
    return this.#db.run(sql, ...params).changes;
  }

  /** Runs `fn` under the write lock. Listeners hear about its writes only after they commit. */
  #transaction<T>(fn: () => T): T {
    const before = this.#writes;
    const beforePeer = this.#peer?.sharedWrites();
    try {
      const result = this.#db.transaction(() => {
        const value = fn();
        this.#remember(value);
        return value;
      });
      if (this.#writes !== before) for (const listener of this.#listeners) listener();
      return result;
    } catch (err) {
      this.#writes = before;
      if (beforePeer !== undefined) this.#peer?.setSharedWrites(beforePeer);
      throw err;
    }
  }

  #wrote(): void {
    this.#writes++;
    if (this.#peer) this.#peer.setSharedWrites(this.#peer.sharedWrites() + 1);
  }

  #dataVersion(): number {
    try {
      return Number(this.#get<{ data_version: number }>("PRAGMA data_version")?.data_version ?? 0);
    } catch {
      return 0;
    }
  }

  #readRequest(id: string): { hit: true; value: unknown } | { hit: false } {
    const row = this.#get<{ result: string | null }>(`SELECT result FROM ${REQUESTS_TABLE} WHERE id = ?`, id);
    if (!row) return { hit: false };
    return { hit: true, value: decodeResult(row.result) };
  }

  /** Records the open requestId's result in the transaction `fn` already holds. */
  #remember(value: unknown): void {
    if (!this.#requestId) return;
    this.#run(
      `INSERT INTO ${REQUESTS_TABLE} (id, result, created_at) VALUES (?, ?, ?)`,
      this.#requestId,
      encodeResult(value),
      now(),
    );
  }

  #setStatus(threadId: Ref, status: Status, author: Author, body: string | undefined, { pending }: { pending: boolean }): void {
    if (pending && author.kind !== "human") throw new StoreError("Only a human batches comments.");
    if (!Object.hasOwn(STATUS_LABELS, status)) throw new StoreError(`Unknown status "${status}".`);
    const allowedFrom = TRANSITIONS[author.kind]?.[status];
    if (!allowedFrom) {
      throw new StoreError(
        author.kind === "agent"
          ? "Only a human resolves or reopens a thread. Use suggest-resolve to say it is done."
          : "Suggesting is for agents. Resolve the thread instead.",
      );
    }
    if (status === "suggested" && !body?.trim()) throw new StoreError("Say what changed when suggesting a thread is resolved.");
    const thread = this.#visibleThreadRow(threadId, author);
    if (thread.status === status) throw new StoreError(`Thread #${thread.id} is already ${STATUS_LABELS[status]}.`);
    if (!allowedFrom.includes(thread.status)) {
      throw new StoreError(`Thread #${thread.id} is ${STATUS_LABELS[thread.status]}, so it cannot become ${STATUS_LABELS[status]}.`);
    }
    const message = body?.trim() || (status === "open" ? "Reopened." : "");
    if (message) this.#insertMessage(thread.id, this.#latestRevision(thread.document_id)!.id, message, author, pending || Boolean(thread.draft));
    this.#updateStatus(thread.id, status, author);
    this.#wrote();
  }

  /** Returns the document's latest revision, inserting `input` as the next one when its content differs. */
  #recordRevision(documentId: number, { content, meta = {} }: RevisionInput): RevisionRow {
    const sha = sha256(content);
    const latest = this.#latestRevision(documentId);
    // Only the content is what threads are on: a change to meta alone (a rebase that moves no code) is not a revision.
    if (latest?.sha256 === sha) return latest;
    this.#wrote();
    return this.#get<RevisionRow>(
      "INSERT INTO revisions (document_id, seq, sha256, content, meta, observed_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
      documentId,
      (latest?.seq ?? 0) + 1,
      sha,
      content,
      JSON.stringify(meta ?? {}),
      now(),
    )!;
  }

  #findOrInsertDocument(type: string, key: string): DocumentRow {
    return this.document(type, key) ?? this.#get<DocumentRow>("INSERT INTO documents (type, key, created_at) VALUES (?, ?, ?) RETURNING *", type, key, now())!;
  }

  #documentById(id: number): DocumentRow {
    return this.#get<DocumentRow>("SELECT * FROM documents WHERE id = ?", id)!;
  }

  #documentInfo(document: DocumentRow): DocumentInfo {
    const type = this.#registry.documentType(document.type);
    return { type: document.type, key: document.key, displayName: type.displayName(document.key) };
  }

  #threadRow(id: Ref): ThreadRow {
    const row = isId(id) ? this.#get<ThreadRow>(`${THREAD_ROW} WHERE t.id = ?`, Number(id)) : this.#get<ThreadRow>(`${THREAD_ROW} WHERE t.uid = ?`, String(id));
    if (!row) throw new StoreError(`No thread #${id}.`);
    return row;
  }

  /** A thread's row, refusing agents a thread that is still a human's draft, as if it did not exist. */
  #visibleThreadRow(id: Ref, author: Author): ThreadRow {
    const row = this.#threadRow(id);
    if (author.kind !== "human" && row.draft) throw new StoreError(`No thread #${id}.`);
    return row;
  }

  #deleteThreadRows(threadId: number, documentId: number): void {
    this.#run("DELETE FROM messages WHERE thread_id = ?", threadId);
    this.#run("DELETE FROM threads WHERE id = ?", threadId);
    if (this.#get<{ n: number }>("SELECT count(*) AS n FROM threads WHERE document_id = ?", documentId)!.n === 0) {
      this.#run("DELETE FROM revisions WHERE document_id = ?", documentId);
      this.#run("DELETE FROM documents WHERE id = ?", documentId);
    }
  }

  #latestRevision(documentId: number): RevisionRow | undefined {
    return this.#get<RevisionRow>("SELECT * FROM revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1", documentId);
  }

  #revisionBySha(documentId: number, sha: string): RevisionRow | undefined {
    return this.#get<RevisionRow>("SELECT * FROM revisions WHERE document_id = ? AND sha256 = ? ORDER BY seq DESC LIMIT 1", documentId, sha);
  }

  #revisionById(id: number): RevisionRow {
    return this.#get<RevisionRow>("SELECT * FROM revisions WHERE id = ?", id)!;
  }

  /** A revision row as anchor types and callers see it. Rows from node:sqlite have a null prototype, so this also makes a plain object. */
  #info(row: RevisionRow): StoredRevision {
    return { id: Number(row.id), seq: row.seq, sha256: row.sha256, content: row.content, meta: JSON.parse(row.meta) as JsonObject, observedAt: row.observed_at };
  }

  #insertMessage(threadId: number, revisionId: number, body: string, author: Author, pending = false): void {
    const at = now();
    this.#run(
      `INSERT INTO messages (uid, thread_id, revision_id, author, author_kind, session, body, created_at, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      threadId,
      revisionId,
      author.name,
      author.kind,
      author.session ?? null,
      body.trim(),
      at,
      pending ? null : at,
    );
  }

  #updateStatus(threadId: number, status: Status, author: Author): void {
    this.#run("UPDATE threads SET status = ?, status_by = ?, status_at = ?, status_seq = status_seq + 1 WHERE id = ?", status, author.name, now(), threadId);
  }

  #messagesFor(threadIds: number[]): Map<number, Message[]> {
    const byThread = new Map<number, Message[]>(threadIds.map((id) => [id, []]));
    if (!threadIds.length) return byThread;
    // Sent messages go by send time, so a sent batch follows anything posted while it was drafted; pending ones come last.
    const rows = this.#all<MessageRow>(
      `SELECT m.*, r.seq AS revision_seq FROM messages m JOIN revisions r ON r.id = m.revision_id
       WHERE m.thread_id IN (${threadIds.map(() => "?").join(",")}) ORDER BY m.sent_at IS NULL, m.sent_at, m.id`,
      ...threadIds,
    );
    for (const m of rows) {
      byThread.get(Number(m.thread_id))?.push({
        id: Number(m.id),
        uid: m.uid,
        author: m.author,
        authorKind: m.author_kind,
        session: m.session,
        body: m.body,
        revisionSeq: m.revision_seq,
        createdAt: m.created_at,
        sentAt: m.sent_at,
        pending: m.sent_at === null,
      });
    }
    return byThread;
  }

  /**
   * Thread rows as callers see them, placed in `revisionRow`. Without
   * `includePending`, drafts and pending messages are left out.
   *
   * The state is the core's, the same for every anchor type: current when
   * made on this revision, carried when made earlier and still placed,
   * outdated when the anchor type cannot place it here. An outdated thread
   * shows where it was (madeOn) and, when the anchor type can guess, what
   * its text became (nowReads).
   */
  #views(document: DocumentRow, revisionRow: RevisionRow, rows: ThreadRow[], { includePending = false, excerpts = false }: ReadOptions): ThreadView[] {
    const documentType = this.#registry.documentType(document.type);
    const documentInfo = this.#documentInfo(document);
    const revision = this.#info(revisionRow);
    const revisions = new Map<number, StoredRevision>([[revision.id, revision]]);
    const revisionOf = (id: number): StoredRevision => {
      let found = revisions.get(id);
      if (!found) revisions.set(id, (found = this.#info(this.#revisionById(id))));
      return found;
    };
    const visible = includePending ? rows : rows.filter((row) => !row.draft);
    const messages = this.#messagesFor(visible.map((r) => Number(r.id)));

    return visible.map((row) => {
      const anchorType = this.#registry.anchorType(row.anchor_type);
      const anchor = JSON.parse(row.anchor) as JsonObject;
      const origin = revisionOf(Number(row.revision_id));
      const madeHere = origin.id === revision.id;
      const placement: JsonObject | null = anchorType.place(anchor, revision);
      const madeOnPlacement: JsonObject | null = madeHere ? placement : anchorType.place(anchor, origin);
      const state = !placement ? "outdated" : madeHere ? "current" : "carried";
      const next: JsonObject | null = !placement && madeOnPlacement && anchorType.successor ? anchorType.successor(anchor, origin, revision) : null;
      // An outdated thread is shown where it was, in the revision it was made on.
      const shown = placement ? { placement, revision } : { placement: madeOnPlacement, revision: origin };
      const all = messages.get(Number(row.id)) ?? [];
      const view: ThreadView = {
        id: Number(row.id),
        uid: row.uid,
        status: row.status,
        pending: Boolean(row.draft),
        waitingOn: row.waiting_on,
        document: documentInfo,
        anchorType: row.anchor_type,
        anchor,
        state,
        placement,
        label: anchorType.label(anchor, shown.placement, documentType),
        madeOn: { seq: origin.seq, placement: madeOnPlacement },
        nowReads: next && { placement: next, label: anchorType.label(anchor, next, documentType) },
        quote: row.quote,
        statusBy: row.status_by,
        statusAt: row.status_at,
        createdAt: row.created_at,
        messages: includePending ? all : all.filter((m) => !m.pending),
      };
      if (excerpts && anchorType.excerpt) {
        view.excerpt = shown.placement ? { seq: shown.revision.seq, text: anchorType.excerpt(anchor, shown.placement, shown.revision) } : null;
        if (view.nowReads && next) view.nowReads.excerpt = anchorType.excerpt(anchor, next, revision);
      }
      return view;
    });
  }
}

function nodeHandle(db: Db): DatabaseSync | undefined {
  if (db.kind !== "node") return undefined;
  return (db as Db & { sqlite: DatabaseSync }).sqlite;
}

function peerWrites(db: Db): PeerWrites | undefined {
  const candidate = db as Db & Partial<PeerWrites>;
  if (typeof candidate.sharedWrites !== "function" || typeof candidate.setSharedWrites !== "function") return undefined;
  return candidate as PeerWrites;
}

/** prepare/get/run for a driver that is not node:sqlite, so app tables can be read the same way. */
function facadeFor(db: Db): DatabaseSync {
  const facade = {
    prepare(sql: string) {
      return {
        get: (...params: SqlValue[]) => db.get(sql, ...params),
        all: (...params: SqlValue[]) => db.all(sql, ...params),
        run: (...params: SqlValue[]) => {
          const { changes } = db.run(sql, ...params);
          const id = db.get<{ id: number | bigint }>("SELECT last_insert_rowid() AS id");
          return { changes, lastInsertRowid: Number(id?.id ?? 0) };
        },
      };
    },
    exec(sql: string) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
  return facade as unknown as DatabaseSync;
}
