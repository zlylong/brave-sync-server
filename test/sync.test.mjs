// 针对正在运行的服务器做集成测试。先执行 npm run dev，再执行 npm test。
// SYNC_URL 也可以指向原版 go-sync（同时设置 GO_SYNC=1），用来对照两者的行为。
import assert from "node:assert/strict";
import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import protobuf from "protobufjs";

const BASE = process.env.SYNC_URL ?? "http://127.0.0.1:8295";
// 原版在这些用例上会崩溃或结果不同，属于有意的差别。
const workerOnly = { skip: process.env.GO_SYNC ? "differs from go-sync on purpose" : false };

// 由 go-sync 仓库中的官方 .proto 文件生成，独立于 src/ 里手写的编解码器。
const schema = JSON.parse(readFileSync(new URL("./sync.proto.json", import.meta.url), "utf8"));
// 假装客户端比服务器新，多了一种数据类型。
schema.nested.sync_pb.nested.EntitySpecifics.fields.future = { type: "bytes", id: 2000000 };
const root = protobuf.Root.fromJSON(schema);
const Request = root.lookupType("sync_pb.ClientToServerMessage");
const Response = root.lookupType("sync_pb.ClientToServerResponse");
const Specifics = root.lookupType("sync_pb.EntitySpecifics");

const BOOKMARK = 32904;
const PREFERENCE = 37702;
const NIGORI = 47745;
const DEVICE_INFO = 154522;
const HISTORY = 963985;
const NEW_CLIENT = 9;
const GU_TRIGGER = 12;

function makeToken(keys, time = Date.now()) {
  const timestamp = Buffer.from(String(time));
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const parts = [timestamp, sign(null, timestamp, keys.privateKey), publicKey];
  return Buffer.from(parts.map((part) => part.toString("hex")).join("|"))
    .toString("base64").replaceAll("+", "-").replaceAll("/", "_");
}

const post = (body, headers) => fetch(`${BASE}/v2/command/`, { method: "POST", body, headers });

const chains = [];
// 清空测试建立的同步链，这样对着已部署的服务器测试也不会留下数据。
after(() => Promise.all(chains.map((chain) => chain.send({ messageContents: 5, clearServerData: {} }))));

/** 一条新的同步链。 */
class Chain {
  keys = generateKeyPairSync("ed25519");

  constructor() {
    chains.push(this);
  }

  async send(message, { gzip = false } = {}) {
    const bytes = Request.encode(Request.fromObject({ share: "", ...message })).finish();
    const response = await post(gzip ? gzipSync(bytes) : bytes, {
      Authorization: `Bearer ${makeToken(this.keys)}`,
      ...(gzip && { "Content-Encoding": "gzip" }),
    });
    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(response.status, 200, new TextDecoder().decode(body));
    assert.ok(Math.abs(Number(response.headers.get("Sane-Time-Millis")) - Date.now()) < 5000);
    return Response.toObject(Response.decode(body), { longs: Number });
  }

  async commit(entries, options) {
    const reply = await this.send({ messageContents: 1, commit: { entries, cacheGuid: "device-a" } }, options);
    assert.equal(reply.errorCode, 0);
    return reply.commit.entryResponse;
  }

  async update(types, { origin = GU_TRIGGER, tokens = {}, ...rest } = {}) {
    const fromProgressMarker = types.map((dataTypeId) => ({ dataTypeId, token: tokens[dataTypeId] }));
    const reply = await this.send({
      messageContents: 2,
      getUpdates: { getUpdatesOrigin: origin, fromProgressMarker, ...rest },
    });
    const updates = reply.getUpdates;
    return {
      ...reply,
      entries: updates.entries ?? [],
      more: updates.changesRemaining,
      keys: updates.encryptionKeys,
      tokens: Object.fromEntries((updates.newProgressMarker ?? []).map((m) => [m.dataTypeId, m.token])),
    };
  }

  /** 像客户端那样一直拉取，直到没有剩余。 */
  async updateAll(types) {
    const entries = [];
    let tokens = {};
    for (let i = 0; i < 20; i++) {
      const reply = await this.update(types, { tokens });
      entries.push(...reply.entries);
      tokens = reply.tokens;
      if (!reply.more) return { entries, tokens };
    }
    assert.fail("changes_remaining never reached 0");
  }
}

const bookmark = (title, rest) => ({
  idString: randomUUID(), version: 0, name: title, folder: false,
  specifics: { encrypted: { keyName: "k", blob: title }, bookmark: {} }, ...rest,
});
const preference = (name, rest) => ({
  idString: randomUUID(), version: 0, name, clientTagHash: `pref-${name}`,
  specifics: { preference: { name, value: "1" } }, ...rest,
});
const history = (tag, title, rest) => ({
  idString: "", version: 0, clientTagHash: tag, specifics: { history: { originatorCacheGuid: title } }, ...rest,
});

const SUCCESS = 1;
const CONFLICT = 2;
const INVALID_MESSAGE = 4;

test("answers health checks", async () => {
  assert.equal((await fetch(BASE)).status, 200);
});

test("rejects requests without a valid token", async () => {
  const keys = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const forged = makeToken({ publicKey: keys.publicKey, privateKey: other.privateKey });
  const day = 24 * 60 * 60 * 1000;
  for (const Authorization of [
    "", "Bearer ", "Bearer !!!", `Basic ${makeToken(keys)}`, `Bearer ${forged}`,
    `Bearer ${makeToken(keys, Date.now() - day - 60_000)}`, `Bearer ${makeToken(keys, Date.now() + day + 60_000)}`,
  ]) {
    assert.equal((await post(new Uint8Array(1), { Authorization })).status, 401, Authorization);
  }
});

// 八个低阶点的全部编码，包括 y 没有约减（y = p、p + 1）和多带符号位的写法。
const LOW_ORDER_KEYS = [
  "01" + "00".repeat(31), "01" + "00".repeat(30) + "80", "ee" + "ff".repeat(30) + "7f", "ee" + "ff".repeat(31),
  "ec" + "ff".repeat(30) + "7f", "ec" + "ff".repeat(31),
  "00".repeat(32), "00".repeat(31) + "80", "ed" + "ff".repeat(30) + "7f", "ed" + "ff".repeat(31),
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
];

/**
 * 不用私钥，为低阶公钥 A 造一个签名有效的令牌：只要 H(R‖A‖M) 是 8 的倍数，
 * (R, S) =（基点, 1）就是 M 的有效签名。换几个时间戳就能碰上。
 */
function forgeToken(publicKey) {
  const order = 2n ** 252n + 27742317777372353535851937790883648493n;
  const basePoint = Buffer.from("58" + "66".repeat(31), "hex");
  const one = Buffer.from("01" + "00".repeat(31), "hex");
  for (let time = Date.now(); ; time--) {
    const message = Buffer.from(String(time));
    const hash = createHash("sha512").update(basePoint).update(publicKey).update(message).digest();
    if ((BigInt(`0x${hash.reverse().toString("hex")}`) % order) % 8n !== 0n) continue;
    const parts = [message, Buffer.concat([basePoint, one]), publicKey];
    return Buffer.from(parts.map((part) => part.toString("hex")).join("|")).toString("base64");
  }
}

test("rejects public keys that need no private key", workerOnly, async () => {
  for (const key of LOW_ORDER_KEYS) {
    const Authorization = `Bearer ${forgeToken(Buffer.from(key, "hex"))}`;
    assert.equal((await post(new Uint8Array(1), { Authorization })).status, 401, key);
  }
});

test("rejects a malformed body", async () => {
  const headers = { Authorization: `Bearer ${makeToken(generateKeyPairSync("ed25519"))}` };
  assert.ok((await post(Buffer.from("not a protobuf"), headers)).status >= 400);
  assert.ok((await post(Buffer.from("junk"), { ...headers, "Content-Encoding": "gzip" })).status >= 400);
});

test("sets up a new chain once", async () => {
  const chain = new Chain();
  const first = await chain.update([NIGORI, BOOKMARK], { origin: NEW_CLIENT });
  assert.equal(first.errorCode, 0);
  assert.equal(first.storeBirthday, "1");
  assert.deepEqual(first.clientCommand, { setSyncPollInterval: 30, maxCommitBatchSize: 90 });
  assert.deepEqual(first.keys.map((key) => Buffer.from(key).toString()), ["1234"]);
  assert.equal(first.more, 0);

  const byTag = Object.fromEntries(first.entries.map((e) => [e.serverDefinedUniqueTag, e]));
  assert.deepEqual(Object.keys(byTag).sort(), [
    "bookmark_bar", "google_chrome_bookmarks", "google_chrome_nigori", "other_bookmarks", "synced_bookmarks",
  ]);
  const bookmarks = byTag.google_chrome_bookmarks;
  assert.equal(bookmarks.parentIdString, "0");
  for (const tag of ["bookmark_bar", "other_bookmarks", "synced_bookmarks"]) {
    assert.equal(byTag[tag].parentIdString, bookmarks.idString);
  }
  for (const entry of first.entries) {
    assert.equal(entry.version, 1);
    assert.equal(entry.folder, true);
    assert.equal(entry.deleted, false);
  }
  assert.ok(byTag.google_chrome_nigori.specifics.nigori);

  const second = await chain.update([NIGORI, BOOKMARK], { origin: NEW_CLIENT });
  assert.deepEqual(second.entries.map((e) => e.idString).sort(), first.entries.map((e) => e.idString).sort());
  assert.equal((await chain.update([BOOKMARK], { fetchFolders: false })).entries.length, 0);
});

test("sends a commit to other devices unchanged", async () => {
  const chain = new Chain();
  const folder = bookmark("文件夹", { folder: true, parentIdString: "root", ctime: 12345 });
  const child = bookmark("child", {
    parentIdString: folder.idString,
    uniquePosition: { customCompressedV1: randomBytes(20) },
  });
  const results = await chain.commit([folder, child]);
  assert.deepEqual(results.map((r) => r.responseType), [SUCCESS, SUCCESS]);

  const { entries, tokens } = await chain.updateAll([BOOKMARK]);
  assert.deepEqual(entries.map((e) => e.idString), results.map((r) => r.idString));
  assert.deepEqual(entries.map((e) => e.version), results.map((r) => r.version));
  assert.notEqual(entries[0].idString, folder.idString);
  assert.equal(entries[0].name, "文件夹");
  assert.equal(entries[0].parentIdString, "root");
  assert.equal(entries[0].ctime, 12345);
  assert.equal(entries[0].folder, true);
  assert.equal(entries[0].originatorCacheGuid, "device-a");
  assert.equal(entries[0].originatorClientItemId, folder.idString);
  assert.equal(entries[1].parentIdString, entries[0].idString);
  assert.deepEqual(Buffer.from(entries[1].uniquePosition.customCompressedV1), child.uniquePosition.customCompressedV1);
  assert.deepEqual(
    Specifics.encode(Specifics.fromObject(entries[1].specifics)).finish(),
    Specifics.encode(Specifics.fromObject(child.specifics)).finish());

  const again = await chain.update([BOOKMARK], { tokens });
  assert.equal(again.entries.length, 0);
  assert.deepEqual(again.tokens, tokens);
  assert.equal((await new Chain().update([BOOKMARK])).entries.length, 0, "chains are separate");
});

test("updates an entity only from its current version", async () => {
  const chain = new Chain();
  const [created] = await chain.commit([bookmark("old", { parentIdString: "p" })]);
  const change = { idString: created.idString, version: created.version, specifics: { bookmark: {} } };
  const [updated] = await chain.commit([{ ...change, nonUniqueName: "new" }]);
  assert.equal(updated.responseType, SUCCESS);
  assert.ok(updated.version > created.version);
  assert.equal((await chain.commit([change]))[0].responseType, CONFLICT);
  assert.equal((await chain.commit([{ ...change, idString: "missing" }]))[0].responseType, CONFLICT);

  const { entries } = await chain.updateAll([BOOKMARK]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].version, updated.version);
  assert.equal(entries[0].name, "old", "absent fields keep their value");
  assert.equal(entries[0].nonUniqueName, "new");
  assert.equal(entries[0].parentIdString, "p");
});

test("keeps client tags unique among live entities", async () => {
  const chain = new Chain();
  const [first] = await chain.commit([preference("a")]);
  assert.equal((await chain.commit([preference("a")]))[0].responseType, CONFLICT);

  const tombstone = preference("a", { idString: first.idString, version: first.version, deleted: true });
  const [deleted] = await chain.commit([tombstone]);
  assert.equal(deleted.responseType, SUCCESS);
  const [second] = await chain.commit([preference("a")]);
  assert.equal(second.responseType, SUCCESS);

  const { entries } = await chain.updateAll([PREFERENCE]);
  assert.deepEqual(entries.map((e) => [e.idString, e.deleted]), [[first.idString, true], [second.idString, false]]);
});

test("refuses to revive a tag that is in use again", workerOnly, async () => {
  const chain = new Chain();
  const [first] = await chain.commit([preference("a")]);
  const old = { idString: first.idString, version: first.version };
  const [deleted] = await chain.commit([preference("a", { ...old, deleted: true })]);
  await chain.commit([preference("a")]);
  const [revived] = await chain.commit([preference("a", { ...old, version: deleted.version, deleted: false })]);
  assert.equal(revived.responseType, CONFLICT);
});

test("identifies history by its tag and lets the last write win", async () => {
  const chain = new Chain();
  const [first] = await chain.commit([history("h1", "one")]);
  assert.equal(first.idString, "h1");
  assert.equal((await chain.commit([history("h1", "two")]))[0].responseType, SUCCESS);
  assert.equal((await chain.commit([history("h1", "three", { version: 5 })]))[0].responseType, SUCCESS);
  const { entries } = await chain.updateAll([HISTORY]);
  assert.deepEqual(entries.map((e) => e.specifics.history.originatorCacheGuid), ["three"]);
});

test("reports invalid entries without dropping the valid ones", async () => {
  const chain = new Chain();
  const results = await chain.commit([
    { version: 0, specifics: { bookmark: {} } },
    { idString: "x", specifics: { bookmark: {} } },
    { idString: "x", version: 0 },
    bookmark("fine"),
  ]);
  assert.deepEqual(results.map((r) => r.responseType), [INVALID_MESSAGE, INVALID_MESSAGE, INVALID_MESSAGE, SUCCESS]);
  assert.equal((await chain.updateAll([BOOKMARK])).entries.length, 1);
});

test("delivers every entity exactly once across pages", async () => {
  const chain = new Chain();
  const ids = [];
  for (let batch = 0; batch < 7; batch++) {
    const entries = Array.from({ length: 90 }, (_, i) => bookmark(`${batch}-${i}`));
    ids.push(...(await chain.commit(entries)).map((r) => r.idString));
  }
  ids.push(...(await chain.commit([preference("a"), preference("b")])).map((r) => r.idString));

  const first = await chain.update([BOOKMARK, PREFERENCE]);
  assert.equal(first.entries.length, 500);
  assert.equal(first.more, 1);
  const { entries } = await chain.updateAll([BOOKMARK, PREFERENCE]);
  assert.deepEqual(entries.map((e) => e.idString), ids);
});

test("reports leftover types when one type fills the page", workerOnly, async () => {
  const chain = new Chain();
  for (let i = 0; i < 5; i++) await chain.commit(Array.from({ length: 100 }, (_, j) => bookmark(`${i}-${j}`)));
  await chain.commit([preference("a")]);
  assert.equal((await chain.update([BOOKMARK, PREFERENCE])).more, 1);
  assert.equal((await chain.updateAll([BOOKMARK, PREFERENCE])).entries.length, 501);
});

test("gives each entity its own mtime", workerOnly, async () => {
  const results = await new Chain().commit(Array.from({ length: 90 }, (_, i) => bookmark(String(i))));
  assert.equal(new Set(results.map((r) => r.mtime)).size, 90);
});

test("resolves commits racing for the same version", async () => {
  const chain = new Chain();
  const [created] = await chain.commit([bookmark("x")]);
  const change = { idString: created.idString, version: created.version, specifics: { bookmark: {} } };
  const results = await Promise.all(Array.from({ length: 8 }, () => chain.commit([change])));
  assert.equal(results.filter(([r]) => r.responseType === SUCCESS).length, 1);
  assert.equal(results.filter(([r]) => r.responseType === CONFLICT).length, 7);
});

test("accepts gzip and large entities", async () => {
  const chain = new Chain();
  const value = randomBytes(150_000).toString("hex");
  const entry = preference("big", { specifics: { preference: { name: "big", value } } });
  assert.equal((await chain.commit([entry], { gzip: true }))[0].responseType, SUCCESS);
  assert.equal((await chain.updateAll([PREFERENCE])).entries[0].specifics.preference.value, value);
});

test("limits the size of a request", workerOnly, async () => {
  const chain = new Chain();
  const status = async (message) => {
    const body = Request.encode(Request.fromObject({ share: "", ...message })).finish();
    return (await post(body, { Authorization: `Bearer ${makeToken(chain.keys)}` })).status;
  };
  const entries = Array.from({ length: 501 }, (_, i) => bookmark(String(i)));
  assert.equal(await status({ messageContents: 1, commit: { entries, cacheGuid: "device-a" } }), 400);
  const fromProgressMarker = Array.from({ length: 501 }, (_, i) => ({ dataTypeId: 40000 + i }));
  assert.equal(await status({ messageContents: 2, getUpdates: { fromProgressMarker } }), 400);

  const huge = bookmark("huge", { specifics: { encrypted: { keyName: "k", blob: "x".repeat(1_000_000) }, bookmark: {} } });
  const results = await chain.commit([bookmark("a"), huge, bookmark("b")]);
  assert.deepEqual(results.map((r) => r.responseType), [SUCCESS, INVALID_MESSAGE, SUCCESS]);
  assert.equal((await chain.updateAll([BOOKMARK])).entries.length, 2);
});

test("accepts the deletion of an entity that is gone", workerOnly, async () => {
  const gone = { idString: "gone", version: 7, deleted: true, specifics: { bookmark: {} } };
  assert.equal((await new Chain().commit([gone]))[0].responseType, SUCCESS);
});

// npm run check 会另外启动两个服务器，一个白名单里只有一条链，一个白名单为空，并设置这三个变量。
const allowlist = { skip: process.env.ALLOWLIST_URL ? false : "needs servers with an allowlist" };
test("serves only the chains on the allowlist", allowlist, async () => {
  const request = (url, keys) => fetch(`${url}/v2/command/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${makeToken(keys)}` },
    body: Request.encode(Request.fromObject({ share: "", messageContents: 2, getUpdates: {} })).finish(),
  });
  const privateKey = createPrivateKey(process.env.ALLOWLIST_KEY);
  const listed = { privateKey, publicKey: createPublicKey(privateKey) };
  assert.equal((await request(process.env.ALLOWLIST_URL, listed)).status, 200);
  assert.equal((await request(process.env.ALLOWLIST_URL, generateKeyPairSync("ed25519"))).status, 401);
  assert.equal((await request(process.env.EMPTY_ALLOWLIST_URL, listed)).status, 401, "an empty list lets nobody in");
});

test("stores data types it does not know", workerOnly, async () => {
  const chain = new Chain();
  const entry = { idString: "x", version: 0, specifics: { future: Buffer.from("hi") } };
  assert.equal((await chain.commit([entry]))[0].responseType, SUCCESS);
  const { entries } = await chain.updateAll([2000000]);
  assert.deepEqual(entries.map((e) => Buffer.from(e.specifics.future).toString()), ["hi"]);
});

test("does not limit the devices in a chain", workerOnly, async () => {
  const chain = new Chain();
  const device = (_, i) => ({
    idString: randomUUID(), version: 0, clientTagHash: `device-${i}`, specifics: { deviceInfo: { cacheGuid: `${i}` } },
  });
  await chain.commit(Array.from({ length: 60 }, device));
  assert.equal((await chain.update([NIGORI], { origin: NEW_CLIENT })).errorCode, 0);
  assert.equal((await chain.update([DEVICE_INFO])).entries.length, 60);
});

test("clears and disables a chain", async () => {
  const chain = new Chain();
  await chain.commit([bookmark("x"), preference("a"), history("h", "t")]);
  const cleared = await chain.send({ messageContents: 5, clearServerData: {} });
  assert.equal(cleared.errorCode, 0);
  assert.ok(cleared.clearServerData);
  const reply = await chain.send({ messageContents: 2, getUpdates: { fromProgressMarker: [{ dataTypeId: BOOKMARK }] } });
  assert.equal(reply.errorCode, 10);
  assert.equal(reply.getUpdates, undefined);
});
