import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";
import {
  type ClientMessage,
  type CommitEntity,
  CommitResult,
  Contents,
  DataType,
  type EntityRow,
  type EntryResult,
  ErrorCode,
  Origin,
  type ProgressMarker,
  type ServerMessage,
  dataTypeOf,
  decodeToken,
  emptySpecifics,
  encodeEntity,
  encodeEntryResult,
  encodeMarker,
  encodeServerMessage,
  encodeToken,
  parseClientMessage,
} from "./protocol";
import { WireError, Writer } from "./wire";

const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_UPDATES = 500;
/** Stop adding updates past this size; the client asks again for the rest. */
const MAX_UPDATES_BYTES = 10 * 1024 * 1024;
/** A row holds 2 MB, and an entity's ID may be stored twice. */
const MAX_ENTITY_BYTES = 900_000;
const HISTORY_LIFETIME_SECONDS = 14 * 24 * 60 * 60;
/** How long a deleted entity is kept, so that devices that were offline learn of the deletion. */
const TOMBSTONE_LIFETIME_SECONDS = 365 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS chain (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    disabled INTEGER NOT NULL DEFAULT 0,
    initialized INTEGER NOT NULL DEFAULT 0,
    last_mtime INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO chain (id) VALUES (1);
  CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    data_type INTEGER NOT NULL,
    parent_id TEXT,
    version INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    ctime INTEGER NOT NULL,
    name TEXT,
    non_unique_name TEXT,
    server_tag TEXT,
    client_tag TEXT,
    deleted INTEGER NOT NULL,
    originator_cache_guid TEXT,
    originator_client_item_id TEXT,
    specifics BLOB NOT NULL,
    folder INTEGER NOT NULL,
    unique_position BLOB,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS entities_by_mtime ON entities (data_type, mtime);
  -- Only one live entity may use a client tag. History reuses the tag as its ID.
  CREATE UNIQUE INDEX IF NOT EXISTS entities_by_client_tag ON entities (client_tag)
    WHERE client_tag IS NOT NULL AND deleted = 0 AND data_type != ${DataType.HISTORY};
`;

type ChainState = {
  disabled: number;
  initialized: number;
  /** Highest mtime handed out so far. */
  last_mtime: number;
};

/** The result of one entry, and whether what it stored expires and so needs the alarm. */
type StoredResult = EntryResult & { expires?: boolean };

/**
 * Holds the data of one sync chain. A request first reads its body and then
 * runs synchronously, so it sees and changes the chain atomically.
 */
export class SyncChain extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
  }

  override async fetch(request: Request): Promise<Response> {
    let message: ClientMessage;
    try {
      const body = await readBody(request);
      if (!body) return new Response("Request body is too large", { status: 413 });
      message = parseClientMessage(body);
    } catch (error) {
      console.error("Cannot read the request", error);
      return new Response("Invalid request", { status: 400 });
    }

    if (this.loadState().disabled) return reply({ errorCode: ErrorCode.DISABLED_BY_ADMIN });
    try {
      switch (message.contents) {
        case Contents.GET_UPDATES:
          return reply(this.getUpdates(message.getUpdates));
        case Contents.COMMIT:
          return reply(await this.commit(message.commit));
        case Contents.CLEAR_SERVER_DATA:
          return reply(await this.clearServerData());
        default:
          return new Response("Unsupported message type", { status: 400 });
      }
    } catch (error) {
      if (error instanceof WireError) return new Response(error.message, { status: 400 });
      console.error("Cannot handle the request", error);
      return reply({ errorCode: ErrorCode.TRANSIENT_ERROR, errorMessage: "Internal error" });
    }
  }

  /**
   * Deletes expired history and old tombstones. Clients expire their own
   * copies of history, so they are not told.
   */
  override async alarm(): Promise<void> {
    this.sql.exec("DELETE FROM entities WHERE expires_at < ?", unixSeconds());
    const { next } = this.sql
      .exec<{ next: number | null }>("SELECT MIN(expires_at) AS next FROM entities")
      .one();
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next * 1000, Date.now() + DAY_MS));
  }

  private getUpdates(request: ClientMessage["getUpdates"]): ServerMessage {
    const body = new Writer();
    const isNewClient = request.origin === Origin.NEW_CLIENT;
    if (isNewClient) this.createPermanentFolders();

    const markers: ProgressMarker[] = [];
    let count = 0;
    let hasMore = false;
    for (const { dataType, token } of request.markers) {
      let mtime = decodeToken(token);
      // Reads one row more than fits, to learn whether anything is left.
      const rows = this.sql.exec<EntityRow>(
        `SELECT id, parent_id, version, mtime, ctime, name, non_unique_name, server_tag, client_tag,
                deleted, originator_cache_guid, originator_client_item_id, specifics, folder,
                unique_position
         FROM entities
         WHERE data_type = ? AND mtime > ? AND (expires_at IS NULL OR expires_at >= ?)
           AND (? OR folder = 0)
         ORDER BY mtime LIMIT ?`,
        dataType, mtime, unixSeconds(), Number(request.fetchFolders), MAX_UPDATES - count + 1);
      for (const row of rows) {
        if (count >= MAX_UPDATES || body.length >= MAX_UPDATES_BYTES) {
          hasMore = true;
          break;
        }
        body.data(1, encodeEntity(row));
        mtime = row.mtime;
        count++;
      }
      markers.push({ dataType, token: encodeToken(mtime) });
    }

    body.int(4, hasMore);
    for (const marker of markers) body.data(5, encodeMarker(marker));
    if (isNewClient && markers.some((marker) => marker.dataType === DataType.NIGORI)) {
      // The client needs some key to start with and replaces it with its own.
      body.data(6, "1234");
    }
    return { getUpdates: body, errorCode: ErrorCode.SUCCESS };
  }

  private createPermanentFolders(): void {
    const state = this.loadState();
    if (state.initialized) return;
    const bookmarks = crypto.randomUUID();
    const folders: [id: string, parentId: string, dataType: number, name: string, tag: string][] = [
      [crypto.randomUUID(), "0", DataType.NIGORI, "Nigori", "google_chrome_nigori"],
      [bookmarks, "0", DataType.BOOKMARK, "Bookmarks", "google_chrome_bookmarks"],
      [crypto.randomUUID(), bookmarks, DataType.BOOKMARK, "Other Bookmarks", "other_bookmarks"],
      [crypto.randomUUID(), bookmarks, DataType.BOOKMARK, "Synced Bookmarks", "synced_bookmarks"],
      [crypto.randomUUID(), bookmarks, DataType.BOOKMARK, "Bookmark Bar", "bookmark_bar"],
    ];
    this.ctx.storage.transactionSync(() => {
      for (const [id, parentId, dataType, name, tag] of folders) {
        const mtime = nextMtime(state);
        this.sql.exec(
          `INSERT INTO entities (id, data_type, parent_id, version, mtime, ctime, name, server_tag,
                                 deleted, specifics, folder)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, 0, ?, 1)`,
          id, dataType, parentId, mtime, mtime, name, tag, emptySpecifics(dataType));
      }
      state.initialized = 1;
      this.saveState(state);
    });
    // The ID to put in ALLOWED_CLIENT_IDS.
    console.log(`Created sync chain ${this.ctx.id.name}`);
  }

  private async commit(request: ClientMessage["commit"]): Promise<ServerMessage> {
    const body = new Writer();
    let expiring = false;
    this.ctx.storage.transactionSync(() => {
      const state = this.loadState();
      // Maps the IDs the client made up to the IDs assigned here, because an
      // entry may name an earlier one as its parent.
      const ids = new Map<string, string>();
      for (const entity of request.entries) {
        const result = this.commitEntity(entity, request.cacheGuid, state, ids);
        expiring ||= result.expires === true;
        body.group(1, encodeEntryResult(result));
      }
      this.saveState(state);
    });
    // The alarm then keeps itself going for as long as something is left to expire.
    if (expiring && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + HISTORY_LIFETIME_SECONDS * 1000);
    }
    return { commit: body, errorCode: ErrorCode.SUCCESS };
  }

  private commitEntity(
    entity: CommitEntity,
    cacheGuid: string | undefined,
    state: ChainState,
    ids: Map<string, string>,
  ): StoredResult {
    const { specifics, clientTag } = entity;
    if (entity.id === undefined || entity.version === undefined || specifics === undefined) {
      return invalid("id_string, version and specifics are required");
    }
    if (entity.size + (cacheGuid?.length ?? 0) * 3 > MAX_ENTITY_BYTES) return invalid("the entity is too large");
    let dataType: number | undefined;
    try {
      dataType = dataTypeOf(specifics);
    } catch {
      return invalid("malformed specifics");
    }
    if (dataType === undefined) return invalid("specifics have no data type");

    const isHistory = dataType === DataType.HISTORY;
    const expires = isHistory || dataType === DataType.HISTORY_DELETE_DIRECTIVE;
    let id = entity.id;
    if (isHistory) {
      if (clientTag === undefined) return invalid("history needs a client tag");
      id = clientTag;
    } else if (entity.version === 0 && cacheGuid !== undefined) {
      id = crypto.randomUUID();
    }
    const tombstoneExpiry = unixSeconds() + TOMBSTONE_LIFETIME_SECONDS;
    const parentId = entity.parentId === undefined ? null : (ids.get(entity.parentId) ?? entity.parentId);
    const [current] = this.sql
      .exec<{ version: number }>("SELECT version FROM entities WHERE id = ?", id);

    // Clients do not track the versions of history, so the last write wins.
    if (isHistory ? current : entity.version !== 0) {
      if (!current || (!isHistory && current.version !== entity.version)) {
        // What a device deletes may be gone already, like an expired tombstone.
        if (!current && entity.deleted) return { type: CommitResult.SUCCESS, id, version: entity.version };
        return { type: CommitResult.CONFLICT };
      }
      const mtime = nextMtime(state);
      const [updated] = this.sql.exec<{ expires_at: number | null }>(
        // Ignored if it would revive a tag that another entity uses by now.
        `UPDATE OR IGNORE entities SET
           data_type = ?, version = ?, mtime = ?, specifics = ?,
           parent_id = COALESCE(?, parent_id),
           name = COALESCE(?, name),
           non_unique_name = COALESCE(?, non_unique_name),
           deleted = COALESCE(?, deleted),
           folder = COALESCE(?, folder),
           unique_position = COALESCE(?, unique_position),
           expires_at = CASE WHEN ? THEN expires_at WHEN COALESCE(?, deleted) THEN ? ELSE NULL END
         WHERE id = ? RETURNING expires_at`,
        dataType, mtime, mtime, specifics, parentId, entity.name ?? null, entity.nonUniqueName ?? null,
        flag(entity.deleted), flag(entity.folder), entity.uniquePosition ?? null,
        Number(expires), flag(entity.deleted), tombstoneExpiry, id);
      if (!updated) return { type: CommitResult.CONFLICT };
      return { type: CommitResult.SUCCESS, id, version: mtime, expires: updated.expires_at !== null };
    }

    const mtime = nextMtime(state);
    const [inserted] = this.sql.exec<{ expires_at: number | null }>(
      `INSERT OR IGNORE INTO entities (
         id, data_type, parent_id, version, mtime, ctime, name, non_unique_name, server_tag, client_tag,
         deleted, originator_cache_guid, originator_client_item_id, specifics, folder, unique_position,
         expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING expires_at`,
      id, dataType, parentId, mtime, mtime, entity.ctime ?? mtime, entity.name ?? null,
      entity.nonUniqueName ?? null, entity.serverTag ?? null, clientTag ?? null, Number(entity.deleted ?? false),
      cacheGuid ?? null, cacheGuid === undefined ? null : entity.id, specifics, Number(entity.folder ?? false),
      entity.uniquePosition ?? null,
      expires ? unixSeconds() + HISTORY_LIFETIME_SECONDS : entity.deleted ? tombstoneExpiry : null);
    if (!inserted) return { type: CommitResult.CONFLICT, error: "The entity already exists" };
    if (cacheGuid !== undefined) ids.set(entity.id, id);
    return { type: CommitResult.SUCCESS, id, version: mtime, expires: inserted.expires_at !== null };
  }

  /** Deletes the chain's data for good. Its devices can only start a new chain. */
  private async clearServerData(): Promise<ServerMessage> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM entities");
      this.sql.exec("UPDATE chain SET disabled = 1");
    });
    await this.ctx.storage.deleteAlarm();
    return { clearServerData: new Writer(), errorCode: ErrorCode.SUCCESS };
  }

  private loadState(): ChainState {
    return this.sql
      .exec<ChainState>("SELECT disabled, initialized, last_mtime FROM chain")
      .one();
  }

  private saveState(state: ChainState): void {
    this.sql.exec("UPDATE chain SET initialized = ?, last_mtime = ?", state.initialized, state.last_mtime);
  }
}

/**
 * Returns a timestamp later than every earlier one. Clients ask for entities
 * after the last mtime they saw, so one of two entities that share an mtime
 * could be missed, and a Worker's clock stands still while its code runs.
 */
function nextMtime(state: ChainState): number {
  return (state.last_mtime = Math.max(Date.now(), state.last_mtime + 1));
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function flag(value: boolean | undefined): number | null {
  return value === undefined ? null : Number(value);
}

function invalid(error: string): EntryResult {
  return { type: CommitResult.INVALID_MESSAGE, error };
}

function reply(message: ServerMessage): Response {
  return new Response(encodeServerMessage(message), {
    headers: { "Content-Type": "application/octet-stream" },
  });
}

/** Reads the request body, or returns null if it is too large. */
async function readBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const stream: ReadableStream<Uint8Array> =
    request.headers.get("Content-Encoding") === "gzip"
      ? request.body.pipeThrough(new DecompressionStream("gzip"))
      : request.body;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}
