// The parts of Chromium's sync.proto that the server reads and writes.
import { Reader, WireError, Writer } from "./wire";

export const Contents = { COMMIT: 1, GET_UPDATES: 2, CLEAR_SERVER_DATA: 5 } as const;
export const Origin = { NEW_CLIENT: 9 } as const;
export const ErrorCode = { SUCCESS: 0, TRANSIENT_ERROR: 8, DISABLED_BY_ADMIN: 10 } as const;
export const CommitResult = { SUCCESS: 1, CONFLICT: 2, INVALID_MESSAGE: 4 } as const;
export const DataType = {
  BOOKMARK: 32904,
  NIGORI: 47745,
  HISTORY_DELETE_DIRECTIVE: 150251,
  HISTORY: 963985,
} as const;

const STORE_BIRTHDAY = "1";
const POLL_INTERVAL_SECONDS = 30;
const MAX_COMMIT_BATCH_SIZE = 90;
/** Brave sends at most the 90 entries the reply allows, and one marker per data type. */
const MAX_COMMIT_ENTRIES = 500;
const MAX_MARKERS = 500;

/** A SyncEntity as a client commits it. Absent fields stay undefined. */
export interface CommitEntity {
  /** Size of the encoded entity in bytes. */
  size: number;
  id?: string;
  parentId?: string;
  version?: number;
  ctime?: number;
  name?: string;
  nonUniqueName?: string;
  serverTag?: string;
  deleted?: boolean;
  specifics?: Uint8Array;
  folder?: boolean;
  clientTag?: string;
  uniquePosition?: Uint8Array;
}

export interface ProgressMarker {
  dataType: number;
  token: Uint8Array;
}

export interface ClientMessage {
  contents: number;
  commit: { entries: CommitEntity[]; cacheGuid?: string };
  getUpdates: { fetchFolders: boolean; origin: number; markers: ProgressMarker[] };
}

export function parseClientMessage(bytes: Uint8Array): ClientMessage {
  const message: ClientMessage = {
    contents: 0,
    commit: { entries: [] },
    getUpdates: { fetchFolders: true, origin: 0, markers: [] },
  };
  const r = new Reader(bytes);
  while (r.next()) {
    if (r.no === 3) message.contents = r.num;
    else if (r.no === 4) parseCommit(r.bytes, message.commit);
    else if (r.no === 5) parseGetUpdates(r.bytes, message.getUpdates);
  }
  return message;
}

function parseCommit(bytes: Uint8Array, commit: ClientMessage["commit"]): void {
  const r = new Reader(bytes);
  while (r.next()) {
    if (r.no === 1) {
      // Checked while reading, before the entries of a huge request fill the memory.
      if (commit.entries.length >= MAX_COMMIT_ENTRIES) throw new WireError("too many entries");
      commit.entries.push(parseEntity(r.bytes));
    } else if (r.no === 2) commit.cacheGuid = r.text;
  }
}

function parseGetUpdates(bytes: Uint8Array, getUpdates: ClientMessage["getUpdates"]): void {
  const r = new Reader(bytes);
  while (r.next()) {
    if (r.no === 3) getUpdates.fetchFolders = r.num !== 0;
    else if (r.no === 6) {
      if (getUpdates.markers.length >= MAX_MARKERS) throw new WireError("too many progress markers");
      getUpdates.markers.push(parseMarker(r.bytes));
    } else if (r.no === 9) getUpdates.origin = r.num;
  }
}

function parseMarker(bytes: Uint8Array): ProgressMarker {
  const marker: ProgressMarker = { dataType: 0, token: new Uint8Array(0) };
  const r = new Reader(bytes);
  while (r.next()) {
    if (r.no === 1) marker.dataType = r.num;
    else if (r.no === 2) marker.token = r.bytes;
  }
  return marker;
}

function parseEntity(bytes: Uint8Array): CommitEntity {
  const entity: CommitEntity = { size: bytes.length };
  const r = new Reader(bytes);
  while (r.next()) {
    if (r.no === 1) entity.id = r.text;
    else if (r.no === 2) entity.parentId = r.text;
    else if (r.no === 4) entity.version = r.num;
    else if (r.no === 6) entity.ctime = r.num;
    else if (r.no === 7) entity.name = r.text;
    else if (r.no === 8) entity.nonUniqueName = r.text;
    else if (r.no === 10) entity.serverTag = r.text;
    else if (r.no === 18) entity.deleted = r.num !== 0;
    else if (r.no === 21) entity.specifics = r.bytes;
    else if (r.no === 22) entity.folder = r.num !== 0;
    else if (r.no === 23) entity.clientTag = r.text;
    else if (r.no === 25) entity.uniquePosition = r.bytes;
  }
  return entity;
}

/**
 * Returns the data type of an EntitySpecifics message, which is the field
 * number of its oneof variant. Field 1 holds the encrypted payload instead.
 */
export function dataTypeOf(specifics: Uint8Array): number | undefined {
  let dataType: number | undefined;
  const r = new Reader(specifics);
  while (r.next()) if (r.no !== 1) dataType = r.no;
  return dataType;
}

/** An EntitySpecifics message with an empty variant of the given type. */
export function emptySpecifics(dataType: number): Uint8Array {
  return new Writer().data(dataType, new Uint8Array(0)).finish();
}

// A progress token is the mtime of the last entity the client received,
// written as a zigzag varint and padded to ten bytes, like go-sync does.

export function encodeToken(mtime: number): Uint8Array {
  const token = new Uint8Array(10);
  let value = mtime * 2;
  let i = 0;
  for (; value >= 0x80; value = Math.floor(value / 128)) token[i++] = (value % 128) | 0x80;
  token[i] = value;
  return token;
}

export function decodeToken(token: Uint8Array): number {
  if (token.length === 0) return 0;
  const value = new Reader(token).varint();
  if (value < 0 || value % 2 !== 0) throw new WireError("invalid progress token");
  return value / 2;
}

/** A stored entity. This is a type alias because SQL rows need an index signature. */
export type EntityRow = {
  id: string;
  parent_id: string | null;
  version: number;
  mtime: number;
  ctime: number;
  name: string | null;
  non_unique_name: string | null;
  server_tag: string | null;
  client_tag: string | null;
  deleted: number | null;
  originator_cache_guid: string | null;
  originator_client_item_id: string | null;
  specifics: ArrayBuffer;
  folder: number | null;
  unique_position: ArrayBuffer | null;
};

export function encodeEntity(row: EntityRow): Writer {
  return new Writer()
    .data(1, row.id)
    .data(2, row.parent_id)
    .int(4, row.version)
    .int(5, row.mtime)
    .int(6, row.ctime)
    .data(7, row.name)
    .data(8, row.non_unique_name)
    .data(10, row.server_tag)
    .int(18, row.deleted)
    .data(19, row.originator_cache_guid)
    .data(20, row.originator_client_item_id)
    .data(21, row.specifics)
    .int(22, row.folder)
    .data(23, row.client_tag)
    .data(25, row.unique_position);
}

export function encodeMarker(marker: ProgressMarker): Writer {
  return new Writer().int(1, marker.dataType).data(2, marker.token);
}

export interface EntryResult {
  type: number;
  id?: string;
  /** Also the mtime of the entity. */
  version?: number;
  error?: string;
}

export function encodeEntryResult(result: EntryResult): Writer {
  return new Writer()
    .int(2, result.type)
    .data(3, result.id)
    .int(6, result.version)
    .data(9, result.error)
    .int(10, result.version);
}

export interface ServerMessage {
  commit?: Writer;
  getUpdates?: Writer;
  clearServerData?: Writer;
  errorCode: number;
  errorMessage?: string;
}

export function encodeServerMessage(message: ServerMessage): Uint8Array {
  return new Writer()
    .data(1, message.commit)
    .data(2, message.getUpdates)
    .int(4, message.errorCode)
    .data(5, message.errorMessage)
    .data(6, STORE_BIRTHDAY)
    .data(7, new Writer().int(1, POLL_INTERVAL_SECONDS).int(3, MAX_COMMIT_BATCH_SIZE))
    .data(15, message.clearServerData)
    .finish();
}
