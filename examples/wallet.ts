/**
 * The wallet manager through the SDK: list what this machine holds, create a
 * capped wallet for an agent, and lower an existing one's caps.
 *
 * Run it with `pnpm example:wallet agent-demo`. Nothing here prints a
 * secret: `create` returns a recovery phrase, and this example deliberately
 * shows the user where to read it instead of writing it to a terminal an agent
 * may be watching.
 */
import { WalletStore, formatUsdc, getVapiPaths, usdToAtomic } from "@vapi-network/core";

const name = process.argv[2] ?? "agent-demo";

const store = await WalletStore.open(getVapiPaths().directory);

// list() reads addresses and caps without opening the vault. Vault accounts
// unlock with the device key, so nothing below needs a passphrase.
console.log("Wallets on this machine:");
for (const wallet of await store.list()) {
  const caps = `${formatUsdc(BigInt(wallet.spendCaps.perCallAtomic))} per call, ${formatUsdc(
    BigInt(wallet.spendCaps.perDayAtomic),
  )} per day`;
  console.log(
    [
      wallet.isDefault ? "*" : " ",
      wallet.name.padEnd(16),
      (wallet.address ?? "no address").padEnd(44),
      caps,
      wallet.label ?? "",
    ].join(" "),
  );
}

if (store.has(name)) {
  console.log(`\nWallet ${name} already exists; lowering its caps instead of creating it.`);
} else {
  console.log(`\nCreating wallet ${name} in the device vault.`);
  // The passphrase argument is ignored: vault accounts are encrypted with the device key.
  const created = await store.create(name, "", {
    label: "created by examples/wallet.ts",
    spendCaps: { perCallAtomic: String(usdToAtomic(0.05)), perDayAtomic: String(usdToAtomic(1)) },
  });
  console.log(`Created ${created.name} at ${created.account.address}.`);
  console.log(`Write its recovery phrase down with: vapi backup --account ${created.name}`);
}

// Caps belong to the wallet, so an agent's allowance is independent of yours.
// Each cap only moves down: a wallet already capped lower keeps its own value.
const lower = (current: string, usd: number) => {
  const target = usdToAtomic(usd);
  return String(BigInt(current) < target ? BigInt(current) : target);
};
const capped = await store.updateSpendCaps(name, (current) => ({
  perCallAtomic: lower(current.perCallAtomic, 0.02),
  perDayAtomic: lower(current.perDayAtomic, 0.5),
}));
console.log(
  `${name} may now spend ${formatUsdc(BigInt(capped.spendCaps.perCallAtomic))} per call and ${formatUsdc(
    BigInt(capped.spendCaps.perDayAtomic),
  )} per day.`,
);
console.log(`Unlock it for an agent with: vapi vault unlock`);
