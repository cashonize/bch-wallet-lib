import { WalletDbEntryI } from "./interface.js";

/**
 * The wallet storage `BaseWallet.StorageProvider` takes: a class constructed with a database
 * name, as `IndexedDBProvider` is. A provider `implements` it; its constructor throws, so it
 * cannot be extended.
 */
export default abstract class StorageProvider {
  public constructor(..._args: any[]) {
    throw new Error("StorageProvider is abstract and cannot be instantiated");
  }

  /**
   * Ensure the database exists and is open
   * @throws {Error} If the wallet could not be opened.
   * @returns the storage provider
   */
  abstract init(): Promise<StorageProvider>;

  /**
   * Manually close the database
   * @throws {Error} If the wallet could not be opened.
   * @returns the storage provider
   */
  abstract close(): Promise<StorageProvider>;

  /**
   * Add a wallet to the database
   * @param name A user defined name for the wallet, and the walletId.
   * @param walletId String used to reconstruct the wallet.
   * @throws {Error} If the wallet could not be saved.
   * @returns if the operation was successful.
   */
  abstract addWallet(name: string, walletId: string): Promise<boolean>;

  /**
   * @returns All saved wallets.
   */
  abstract getWallets(): Promise<Array<WalletDbEntryI>>;

  /**
   * Get a named wallet from the database
   * @param name A user defined name for the wallet.
   * @throws {Error} If the wallet could not be saved.
   * @returns The requested wallet.
   */
  abstract getWallet(name: string): Promise<WalletDbEntryI | undefined>;

  /**
   * Update named wallet in the database
   * @param name A user defined name for the wallet, and the walletId.
   * @param walletId String used to reconstruct the wallet.
   * @throws {Error} If the wallet could not be saved.
   */
  abstract updateWallet(name: string, walletId: string): Promise<void>;

  /**
   * Check if wallet exists in the database
   * @param name A user defined name for the wallet, and the walletId.
   */
  abstract walletExists(name: string): Promise<boolean>;

  /**
   * Delete a named wallet from the database. No-op if the row does not exist.
   * Removes only the row: `deleteNamedWallet` also purges the wallet's cache record, which holds
   * its derived addresses and history.
   * @param name The user-defined name of the wallet to remove.
   * @throws {Error} If the deletion fails for reasons other than absence.
   */
  abstract deleteWallet(name: string): Promise<void>;
}
