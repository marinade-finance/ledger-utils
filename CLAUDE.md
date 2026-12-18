# CLAUDE.md

pnpm workspace. `packages/solana-hw-wallet` is the library (Ledger + Trezor signing for Node.js CLIs). It replaces `@marinade.finance/ledger-utils` 3.x, whose `parseLedgerWallet` is now `parseHardwareWallet`.
`packages/ledger-hid-transport` is the Ledger USB HID transport it uses: a `@ledgerhq/hw-transport` `Transport` on node-hid 3 with its own HID framing and bounded reads, replacing the deprecated `@ledgerhq/hw-transport-node-hid-noevents`. Publish it before solana-hw-wallet.

## Commands

- `pnpm fix` after every change, then `pnpm build` and `pnpm test`.
- `pnpm check` also typechecks `src` against web3.js 3.x (`typecheck:web3js-v3`).
- `pnpm -C packages/solana-hw-wallet test:emulator` runs the Trezor firmware emulator e2e. It needs a running `trezor-user-env` container, locally under docker:
  `docker run -d --rm --name trezor-user-env --network host -e SDL_VIDEODRIVER=dummy -e XDG_RUNTIME_DIR=/var/tmp ghcr.io/trezor/trezor-user-env@sha256:984e507c7dd3be0532b6d59b3835995146bcdb142b2a451fe3432735e5fa64fd`
- `pnpm -C packages/solana-hw-wallet test:emulator:ledger` runs the Ledger e2e against the Solana app on Speculos. `bash packages/solana-hw-wallet/emulator/speculos.sh` builds the app into `build/ledger-app` once and starts the `speculos` container.
- `pnpm -C packages/solana-hw-wallet test:uhid` runs the real HID transport over a virtual `/dev/uhid` Ledger backed by Speculos. It needs sudo, the `uhid` kernel module, and no real Ledger plugged in. Run it from a terminal, sudo asks for a password.

## SDK design

- The core is kit-native. `LedgerWallet` / `TrezorWallet` (`src/ledger.ts`, `src/trezor.ts`) implement the `HardwareWallet` interface (`src/wallet.ts`). They carry an `Address` and sign raw message bytes via `signTransactionMessage`. They are structural kit `TransactionPartialSigner` + `MessagePartialSigner`, with no type or runtime import of `@solana/signers`.
- `@solana/web3.js` (1.99 or 3.x) is reached only through `toWeb3Wallet` in `src/web3js.ts`, by `await import()`. Every other file imports it as `import type` only. `__tests__/no-web3.spec.ts` guards this.
- The `Web3HardwareWallet` it returns carries the device wallet as `hardwareWallet`. web3.js 3.x also takes the `HardwareWallet` directly as a kit signer (`tx.partialSign`, `vtx.sign`).
- The package has a single entry point. Consumers compile with moduleResolution `node` (CommonJS) and `nodenext`, so subpath exports are off the table.
- Runtime dependencies are `@marinade.finance/web3js-kit` (off-chain message format and verify helpers) and `@solana/*` 8.x leaf packages, including the leaves web3js-kit peers on. The vendor libraries and web3.js are optional peers, loaded lazily with an install hint.
- Tests use kit leaf packages as devDependencies. `@solana/kit` (also pulled in by web3.js 3.x) would re-resolve the `@solana/sysvars` peer of `@trezor/connect`'s `token-2022` to 8.x, so an override in `pnpm-workspace.yaml` pins it.

## Signing semantics

- v1 transactions:
  - The Ledger Solana app signs v1 since 1.18.0 and parses it as v0 before (LedgerHQ/app-solana#248). `LedgerWallet` reads the app version before a batch with v1 and refuses an older app.
  - Trezor firmware signs v1 since 2.13.1, but `@trezor/connect` 10.0.1 refuses it. Its v1 support is on trezor-suite `develop`, unreleased. `TrezorWallet` refuses v1 before any device call until a connect release ships it.
  - web3.js 1.99 can deserialize `MessageV1` but not serialize it, nor the signed transaction. `toWeb3Wallet` refuses v1 there.
- kit `signMessages` gets the encoded off-chain message (signing domain + preamble + body):
  - Ledger passes the bytes unchanged. The app accepts v0 formats 0/1 and v1.
  - Trezor decodes v1 into text + signers, because the firmware builds the envelope itself. It refuses v0.

## Testing

- `test-utils/fake-ledger.ts` speaks APDUs and `test-utils/fake-trezor.ts` stands in for `@trezor/connect`. Both use SLIP-10 keys from `test-utils/slip10.ts`. Expected keys and signatures are the trezor-suite fixtures for the `all` x12 mnemonic.
- Jest cannot `require` the ESM `@trezor/connect`, so specs `jest.mock` it with the fake and `jest.resetModules()` per test. The module keeps per-process connect state.
- The emulator e2e uses `node:test` on the compiled output, not Jest.
- `test-utils/web3js-suite.ts` holds the web3.js Wallet cases. `web3js-v1.spec.ts` runs them on 1.99, `web3js-v3.spec.ts` on 3.x through the `web3js-v3` npm alias and `jest.mock('@solana/web3.js')`.
