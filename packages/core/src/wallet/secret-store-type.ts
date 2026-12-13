export type SecretStore = {
  /** Whether this platform has a store vAPI can drive at all. */
  available: boolean;
  platform: NodeJS.Platform;
  /** How to name this store to a person, such as "the macOS Keychain". */
  description: string;
  /** Where cross-process locks for this store's entries live, shared by every vAPI home that sees those entries. */
  lockDirectory?: string;
  /** The stored passphrase of a wallet, or undefined when there is none. */
  get(name: string): Promise<string | undefined>;
  /** Whether a wallet has a stored passphrase, without reading the secret. */
  has(name: string): Promise<boolean>;
  set(name: string, passphrase: string): Promise<void>;
  /** Removes the entry; false when there was nothing to remove. */
  remove(name: string): Promise<boolean>;
  /**
   * The wallet names this store holds, where the platform can answer it
   * without handing back the secrets themselves. Neither platform can today,
   * so callers list the wallets they know and ask `has` about each.
   */
  list?(): Promise<string[]>;
};
