import {
  assertSuccess,
  binToHex,
  CashAddressNetworkPrefix,
  CashAddressType,
  deriveHdPathRelative,
  encodeCashAddress,
  HdPrivateNodeValid,
  HdPublicNodeValid,
  hash160,
  hexToBin,
  secp256k1,
  sha256,
  utf8ToBin,
} from "@bitauth/libauth";
import { Config } from "../config.js";
import { isKnownNetwork } from "../network/registry.js";
import { TxI, Utxo } from "../interface.js";
import { walletIdKind } from "../util/walletIdError.js";
import { InvalidWalletIdError } from "../wallet/errors.js";
import { IndexedDbCache } from "./IndexedDbCache.js";
import { CacheProvider } from "./interface.js";

export const stringify = (_: any) =>
  JSON.stringify(_, (key, value) => {
    if (key.includes("Key")) {
      // Watching-only entries have `privateKey === undefined`; preserve that
      // by emitting null rather than calling binToHex on undefined.
      return value === undefined ? null : binToHex(value);
    }
    return typeof value === "bigint" ? value.toString() + "n" : value;
  });
export const parse = (data: string) =>
  JSON.parse(data, (key, value) => {
    if (key.includes("Key")) {
      if (value === null) return undefined;
      if (typeof value === "string") return hexToBin(value);
    }

    if (typeof value === "string" && /^\d+n$/.test(value)) {
      return BigInt(value.slice(0, -1));
    }
    return value;
  });

export interface WalletCacheEntry {
  address: string;
  tokenAddress: string;
  privateKey: Uint8Array | undefined;
  publicKey: Uint8Array;
  publicKeyHash: Uint8Array;
  // An HD entry's place in the stored record: index on branch 0 (false) or 1 (true)
  index?: number;
  change?: boolean;
  status: string | null;
  utxos: Utxo[];
  rawHistory: TxI[];
  // Top block height of confirmed history items, used for incremental fetching
  lastConfirmedHeight: number;
}

// Minimal interface for use in transaction signing
export interface WalletCache {
  get(address: string): { privateKey: Uint8Array | undefined } | undefined;
}

// Full interface for wallet cache management
export interface WalletCacheI extends WalletCache {
  /** @internal Loads the stored record; the wallet calls it as it is set up */
  init(): Promise<void>;
  persist(immediate?: boolean): Promise<void>;
  /** @internal Writes now what a debounced persist() has yet to write, if anything */
  flush(): Promise<void>;
  get(address: string): WalletCacheEntry | undefined;
  /**
   * Conventional (branch × addressIndex) lookup using the standard
   * `${branch}/${index}` derivation path.
   */
  getByIndex(addressIndex: number, branch: number): WalletCacheEntry;
  /**
   * @internal
   * Derive (or fetch from cache) the address at the given relative derivation
   * path. The cache is policy-free -- the caller decides what path to ask
   * for (e.g. arbitrary integer branches).
   */
  getByPath(relativePath: string): WalletCacheEntry;
  /** @internal The wallet's status watch records what it fetched for an address */
  setStatusAndUtxos(
    address: string,
    status: string | null,
    utxos: Utxo[],
    rawHistory: TxI[],
    lastConfirmedHeight: number,
  ): void;
}

function getStorage(): CacheProvider | undefined {
  if (Config.UseIndexedDBCache) return new IndexedDbCache("WalletCache");
  return undefined;
}

const CACHE_KEY_PREFIX = "walletCache-";

// What a record keeps of an entry: everything but its private key, which the wallet's own database
// row already leads to. Each field is named, so that a key cannot come along.
type StoredEntry = Omit<WalletCacheEntry, "privateKey">;
function storedEntry(entry: StoredEntry): StoredEntry {
  return {
    address: entry.address,
    tokenAddress: entry.tokenAddress,
    publicKey: entry.publicKey,
    publicKeyHash: entry.publicKeyHash,
    index: entry.index,
    change: entry.change,
    status: entry.status,
    utxos: entry.utxos,
    rawHistory: entry.rawHistory,
    lastConfirmedHeight: entry.lastConfirmedHeight,
  };
}

// A record is `{ entries }`, keyed `${cacheId}-${index}-${change}`. mainnet-js 3.1.7 and this
// library up to 0.3.3 wrote `{ walletCache, indexCache }`, with the private keys in it. They find
// neither field here, so after a rollback they derive the addresses again instead of taking
// entries they would sign with a missing key.
function writeRecord(entries: Record<string, StoredEntry>): string {
  const stored: Record<string, StoredEntry> = {};
  for (const [key, entry] of Object.entries(entries))
    stored[key] = storedEntry(entry);
  return stringify({ entries: stored });
}

// The entries of a record in either form, without their keys. Throws for one that is not JSON.
function readRecord(data: string, cacheId: string) {
  const parsed = parse(data);
  const entries: Record<string, StoredEntry> = {};
  const prefix = `${cacheId}-`;
  for (const [key, entry] of Object.entries<StoredEntry>(
    parsed.entries ?? parsed.walletCache ?? {},
  )) {
    // entries in another form (next.14 keyed them by path) are not read, and so not written back
    const place = /^(\d+)-(true|false)$/.exec(key.slice(prefix.length));
    if (!key.startsWith(prefix) || !place) continue;
    entries[key] = {
      ...storedEntry(entry),
      index: Number(place[1]),
      change: place[2] === "true",
    };
  }
  return { entries, holdsKeys: parsed.walletCache !== undefined };
}

// Per cache id, the purges running and the purges completed: no HDWalletCache of the id writes
// while one runs, and one made before a purge completed, or while it ran, writes no more
const purgesRunning = new Map<string, number>();
const purgesDone = new Map<string, number>();

function purgedSince(cacheId: string, purgesDoneBefore: number): boolean {
  return (
    purgesRunning.has(cacheId) ||
    (purgesDone.get(cacheId) ?? 0) !== purgesDoneBefore
  );
}

/// The id an HD wallet's cache record is keyed by: a hash of what the wallet derives its addresses
/// from (its seed and derivation path, or its extended key) and its network
export function deriveWalletCacheId(source: string, network: string): string {
  return binToHex(sha256.hash(utf8ToBin(`${source}-${network}`)));
}

/// The cache id of the HD wallet a stored wallet id (`toDbString()`, a database row's `wallet`)
/// stands for, derived the way HDWallet does without constructing one; undefined for a
/// single-address wallet, which keeps no cache record. Throws InvalidWalletIdError for an id no
/// wallet class loads
export function walletCacheIdFromWalletId(
  walletId: string,
): string | undefined {
  const [walletType, network, arg1, arg2] = walletId.split(":");
  const kind = walletIdKind(walletType);
  if (!isKnownNetwork(network)) {
    throw new InvalidWalletIdError("Not a stored wallet id", {
      kind,
      reason: "network",
    });
  }
  if (!arg1) {
    throw new InvalidWalletIdError("Not a stored wallet id", {
      kind,
      reason: "missing-value",
    });
  }

  switch (walletType) {
    case "hd": {
      // HDWallet hashes an extended key on its own, a mnemonic (the only form with spaces) with
      // its derivation path
      if (!arg1.includes(" ")) {
        return deriveWalletCacheId(arg1, network);
      }
      const derivation = arg2 || Config.DefaultParentDerivationPath;
      return deriveWalletCacheId(arg1 + derivation, network);
    }
    case "seed":
    case "privkey":
    case "wif":
    case "watch":
      return undefined;
    default:
      // a known kind only: the type slot of a malformed id may hold the key
      throw new InvalidWalletIdError(
        kind ? `Unsupported wallet type '${kind}'` : "Unsupported wallet type",
        { kind, reason: "kind" },
      );
  }
}

/**
 * Removes the cache record of an HD wallet (its derived addresses with their status, utxos and
 * history) from the cache storage that `Config` selects; a single-address wallet has
 * none. Use it when deleting a wallet, which {@link deleteNamedWallet} does. Once it resolves,
 * wallets of that id made before it resolved, running or stopped, write the record no more: from
 * then on they keep their cache in memory only. If it rejects, the record may still be there, and
 * those wallets go on writing it.
 *
 * That holds in this JavaScript process only: a wallet of that id open in another browser tab
 * still writes its record back. {@link pruneWalletCaches} at a later start removes it.
 *
 * @param walletId the wallet's stored id, as `toDbString()` returns it and a database row holds it
 * @param beforeDone runs once the record is removed, before the purge counts as done, so that a
 * wallet of the id opened meanwhile writes no record either (deleteNamedWallet's row removal)
 */
export async function purgeWalletCache(
  walletId: string,
  beforeDone?: () => Promise<void>,
): Promise<void> {
  const cacheId = walletCacheIdFromWalletId(walletId);
  if (cacheId === undefined) {
    await beforeDone?.();
    return;
  }
  const storage = getStorage();
  purgesRunning.set(cacheId, (purgesRunning.get(cacheId) ?? 0) + 1);
  try {
    if (storage) {
      // a write already started lands before the removal: IndexedDB runs a store's readwrite
      // transactions in the order they were made
      await storage.init();
      try {
        await storage.removeItem(CACHE_KEY_PREFIX + cacheId);
      } finally {
        await storage.close();
      }
    }
    await beforeDone?.();
    purgesDone.set(cacheId, (purgesDone.get(cacheId) ?? 0) + 1);
  } finally {
    const running = purgesRunning.get(cacheId)! - 1;
    if (running === 0) purgesRunning.delete(cacheId);
    else purgesRunning.set(cacheId, running);
  }
}

/**
 * Removes the cache record of every wallet but the given ones from the cache storage that
 * `Config` selects, e.g. records that wallets deleted without {@link purgeWalletCache} left
 * behind. Pass the stored id of every wallet that is kept, from all databases.
 *
 * An id that cannot be read is skipped and keeps nothing: no wallet class loads it, so no
 * record is its own. The others are pruned as usual.
 *
 * @param keepWalletIds the stored ids of the wallets whose records stay
 * @returns the positions in `keepWalletIds` of the ids that could not be read, empty when
 * every one was read
 */
export async function pruneWalletCaches(
  keepWalletIds: string[],
): Promise<number[]> {
  const keep = new Set<string>();
  const unreadable: number[] = [];
  keepWalletIds.forEach((walletId, position) => {
    let cacheId: string | undefined;
    try {
      cacheId = walletCacheIdFromWalletId(walletId);
    } catch (error) {
      if (!(error instanceof InvalidWalletIdError)) throw error;
      unreadable.push(position);
      return;
    }
    if (cacheId !== undefined) keep.add(CACHE_KEY_PREFIX + cacheId);
  });
  const storage = getStorage();
  if (!storage) return unreadable;
  await storage.init();
  try {
    for (const key of await storage.keys()) {
      if (key.startsWith(CACHE_KEY_PREFIX) && !keep.has(key)) {
        await storage.removeItem(key);
      }
    }
  } finally {
    await storage.close();
  }
  return unreadable;
}

/**
 * Rewrites every HD wallet's cache record that still holds private keys, as mainnet-js 3.1.7 and
 * this library up to 0.3.3 wrote them, without the keys. Opening a wallet does this for its own
 * record; an app that encrypts its stored wallet ids calls this for the wallets not opened since.
 * A record that cannot be read is removed: it is only a cache, and may hold keys.
 *
 * The browser may keep the overwritten bytes on disk until it compacts its database files.
 */
export async function removeCachedPrivateKeys(): Promise<void> {
  const storage = getStorage();
  if (!storage) return;
  await storage.init();
  try {
    for (const key of await storage.keys()) {
      if (!key.startsWith(CACHE_KEY_PREFIX)) continue;
      const cacheId = key.slice(CACHE_KEY_PREFIX.length);
      const purgesDoneBefore = purgesDone.get(cacheId) ?? 0;
      const data = await storage.getItem(key);
      if (data === null) continue;
      let record;
      try {
        record = readRecord(data, cacheId);
      } catch {
        await storage.removeItem(key);
        continue;
      }
      // a wallet deleted meanwhile does not get its record back
      if (!record.holdsKeys || purgedSince(cacheId, purgesDoneBefore)) continue;
      await storage.setItem(key, writeRecord(record.entries));
    }
  } finally {
    await storage.close();
  }
}

// How far a discovery started from the cache subscribes in its first round, so that a damaged
// record cannot make it subscribe an unbounded range; a wallet used further is found by discovery
// extending its window from there.
const USED_LENGTH_LIMIT = 2000;

/// Cache for single-address wallets (WatchWallet, Wif), in memory only as in mainnet-js 3.1.7: the
/// wallet's own database record already holds its key, and a cache record would be a second copy
export class SingleAddressWalletCache implements WalletCacheI {
  private entry: WalletCacheEntry;

  constructor(address: string, tokenAddress: string) {
    this.entry = {
      address,
      tokenAddress,
      privateKey: undefined,
      publicKey: new Uint8Array(),
      publicKeyHash: new Uint8Array(),
      status: null,
      utxos: [],
      rawHistory: [],
      lastConfirmedHeight: 0,
    };
  }

  public async init() {}

  public async persist() {}

  public async flush() {}

  public get(address: string) {
    return address === this.entry.address ? this.entry : undefined;
  }

  public getByIndex(_index: number, _branch: number) {
    return this.entry;
  }

  public getByPath(_path: string) {
    return this.entry;
  }

  public setStatusAndUtxos(
    address: string,
    status: string | null,
    utxos: Utxo[],
    rawHistory: TxI[],
    lastConfirmedHeight: number,
  ) {
    if (address !== this.entry.address) return;
    this.entry.status = status;
    this.entry.utxos = utxos;
    this.entry.rawHistory = rawHistory;
    this.entry.lastConfirmedHeight = lastConfirmedHeight;
  }
}

// Only the paths `0/index` and `1/index` have a place in a stored record; others (more branches)
// are cached in memory only.
const STORED_PATH = /^([01])\/(\d+)$/;

export class HDWalletCache implements WalletCacheI {
  private _storage: CacheProvider | undefined;
  private walletCache: Record<string, WalletCacheEntry> = {};
  private indexCache: Record<string, { index: number; change: boolean }> = {};
  private memoryCache: Record<string, WalletCacheEntry> = {};
  // address -> relative path of the entries in memoryCache
  private memoryPaths: Record<string, string> = {};
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  // purges of walletId completed before this cache was made; a later one stops its writes
  private readonly purgesDoneAtStart: number;

  constructor(
    public readonly walletId: string,
    public hdNode: HdPublicNodeValid | HdPrivateNodeValid,
    public networkPrefix: string,
    public writeTimeout: number = 2000,
  ) {
    if (!this.hdNode) {
      throw new Error("HDNode is undefined");
    }
    this.purgesDoneAtStart = purgesDone.get(walletId) ?? 0;
  }

  public async init() {
    // a watch-only wallet's cache stays in memory: 3.1.7 never wrote one, its write threw on the
    // missing private keys
    if (!("privateKey" in this.hdNode)) return;
    this._storage = getStorage();
    await this._storage?.init();
    const data = await this._storage?.getItem(CACHE_KEY_PREFIX + this.walletId);
    if (!data) return;
    let record;
    try {
      record = readRecord(data, this.walletId);
    } catch {
      return; // the next write replaces it
    }
    for (const [key, entry] of Object.entries(record.entries)) {
      const { index, change } = entry as { index: number; change: boolean };
      this.walletCache[key] = this.withKey(entry, `${change ? 1 : 0}/${index}`);
      this.indexCache[entry.address] = { index, change };
    }
    // a failed write leaves the keys for the next one, or the next load, to remove
    if (record.holdsKeys) await this.persist(true).catch(() => {});
  }

  public async persist(immediate = false) {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (immediate) {
      this.debounceTimer = undefined;
      await this.write();
    } else {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = undefined;
        // a failed write is redone by the next one, which writes the whole cache
        this.write().catch(() => {});
      }, this.writeTimeout);
    }
  }

  public async flush() {
    if (this.debounceTimer) await this.persist(true);
  }

  private write(): Promise<void> {
    const stopped = purgedSince(this.walletId, this.purgesDoneAtStart);
    if (!this._storage || stopped) return Promise.resolve();
    return this._storage.setItem(
      CACHE_KEY_PREFIX + this.walletId,
      writeRecord(this.walletCache),
    );
  }

  // The entry with its private key, derived when it is first read: most entries are only ever
  // looked at, and a stored one has none
  private withKey(
    entry: StoredEntry,
    relativePath: string,
    derived?: Uint8Array,
  ): WalletCacheEntry {
    const hdNode = this.hdNode;
    let privateKey = derived;
    return {
      ...entry,
      get privateKey() {
        if (!privateKey && "privateKey" in hdNode) {
          privateKey = deriveHdPathRelative(hdNode, relativePath).privateKey;
        }
        return privateKey;
      },
    };
  }

  private derive(
    relativePath: string,
    place?: { index: number; change: boolean },
  ): WalletCacheEntry {
    const node = deriveHdPathRelative(this.hdNode, relativePath);

    const privateKey = "privateKey" in node ? node.privateKey : undefined;
    const publicKey =
      "publicKey" in node
        ? node.publicKey
        : assertSuccess(secp256k1.derivePublicKeyUncompressed(privateKey!));
    const publicKeyCompressed = assertSuccess(
      secp256k1.compressPublicKey(publicKey),
    );
    const publicKeyHash = hash160(publicKeyCompressed);

    const address = encodeCashAddress({
      throwErrors: true,
      prefix: this.networkPrefix as CashAddressNetworkPrefix,
      type: CashAddressType.p2pkh,
      payload: publicKeyHash,
    }).address;

    const tokenAddress = encodeCashAddress({
      throwErrors: true,
      prefix: this.networkPrefix as CashAddressNetworkPrefix,
      type: CashAddressType.p2pkhWithTokens,
      payload: publicKeyHash,
    }).address;

    const entry: StoredEntry = {
      address,
      tokenAddress,
      publicKey,
      publicKeyHash,
      ...place,
      status: null,
      utxos: [],
      rawHistory: [],
      lastConfirmedHeight: 0,
    };
    return this.withKey(entry, relativePath, privateKey);
  }

  /**
   * The index after the highest address of branch 0 or 1 with a stored status: how far the wallet
   * was used when the cache was last written, read from the stored entries alone, and at most
   * USED_LENGTH_LIMIT. 0 for other branches, which are not stored.
   */
  public usedLength(branch: number): number {
    if (branch !== 0 && branch !== 1) return 0;
    const change = branch === 1;
    let length = 0;
    for (const entry of Object.values(this.walletCache)) {
      if (entry.change !== change || typeof entry.status !== "string") continue;
      if (entry.index !== undefined && entry.index + 1 > length)
        length = entry.index + 1;
    }
    return Math.min(length, USED_LENGTH_LIMIT);
  }

  /**
   * Derive (or fetch from cache) the address at the given relative derivation
   * path. The cache is policy-free -- the caller decides what path to ask
   * for (e.g. arbitrary integer branches).
   */
  public getByPath(relativePath: string): WalletCacheEntry {
    const match = STORED_PATH.exec(relativePath);
    if (!match) {
      if (!this.memoryCache[relativePath]) {
        const entry = this.derive(relativePath);
        this.memoryCache[relativePath] = entry;
        this.memoryPaths[entry.address] = relativePath;
      }
      return this.memoryCache[relativePath];
    }

    const index = Number(match[2]);
    const change = match[1] === "1";
    const id = `${this.walletId}-${index}-${change}`;
    if (!this.walletCache[id]) {
      const entry = this.derive(relativePath, { index, change });
      this.walletCache[id] = entry;
      this.indexCache[entry.address] = { index, change };

      void this.persist(); // debounced, only schedules the write
    }

    return this.walletCache[id];
  }

  /**
   * Conventional (branch × addressIndex) lookup. Thin wrapper around
   * {@link getByPath} that uses the standard `${branch}/${index}` convention.
   */
  public getByIndex(addressIndex: number, branch: number): WalletCacheEntry {
    return this.getByPath(`${branch}/${addressIndex}`);
  }

  public get(address: string) {
    const place = this.indexCache[address];
    if (place) {
      const entry = this.getByPath(`${place.change ? 1 : 0}/${place.index}`);
      // only the entry of that address, whatever the stored map says
      if (entry.address === address) return entry;
    }
    const path = this.memoryPaths[address];
    if (path === undefined) return undefined;
    return this.memoryCache[path];
  }

  public setStatusAndUtxos(
    address: string,
    status: string | null,
    utxos: Utxo[],
    rawHistory: TxI[],
    lastConfirmedHeight: number,
  ) {
    const entry = this.get(address);
    if (!entry) {
      return;
    }
    entry.status = status;
    entry.utxos = utxos;
    entry.rawHistory = rawHistory;
    entry.lastConfirmedHeight = lastConfirmedHeight;

    void this.persist(); // debounced, only schedules the write
  }
}
