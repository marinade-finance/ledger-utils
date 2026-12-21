import {
  doWithLock,
  logInfo,
  scheduleOnExit,
} from '@marinade.finance/ts-common'
import { formatOffchainMessage } from '@marinade.finance/web3js-kit'
import { getAddressDecoder } from '@solana/addresses'
import { signatureBytes } from '@solana/keys'

import { resolveDevice } from './discovery'
import {
  assertShownAddress,
  assertSignedBy,
  assertTransactionMessageVersion,
  signEach,
  transactionMessageVersion,
} from './signer'
import { WalletType, formatDerivationPath, parseWalletUrl } from './url'

import type { HardwareDevice } from './discovery'
import type {
  HardwareWallet,
  SignatureDictionary,
  SignerConfig,
} from './wallet'
import type Solana from '@ledgerhq/hw-app-solana'
import type Transport from '@ledgerhq/hw-transport'
import type TransportNodeHid from '@marinade.finance/ledger-hid-transport'
import type { getDevices } from '@marinade.finance/ledger-hid-transport'
import type { LoggerPlaceholder } from '@marinade.finance/ts-common'
import type { Address } from '@solana/addresses'
import type { SignatureBytes } from '@solana/keys'

type SolanaTransport = ConstructorParameters<typeof Solana>[0]

const IN_LIB_TRANSPORT_CACHE: Map<string, Promise<Transport>> = new Map()

const LEDGER_APP = 'the Ledger Solana app'
const LOCKED = 'Ledger device is locked. Please, unlock it first.'
const APP_NOT_OPENED =
  'Solana application is not opened. Please, open the Solana app on the Ledger device first.'
const LEDGER_STATUS_MESSAGES: Record<number, string> = {
  0x5515: LOCKED,
  0x5303: LOCKED,
  0x6982: LOCKED,
  0x6985: 'Operation was rejected on the Ledger device.',
  0x6511: APP_NOT_OPENED,
  0x6700: APP_NOT_OPENED,
  0x6d00: APP_NOT_OPENED,
  0x6d02: APP_NOT_OPENED,
  0x6e00: APP_NOT_OPENED,
  0x6e01: APP_NOT_OPENED,
  0x6a80:
    'Ledger Solana app rejected the message as invalid. Consider updating the Solana app.',
  0x6a81: 'Ledger Solana app rejected the message header as invalid.',
  0x6a82: 'Ledger Solana app rejected the message format as invalid.',
  0x6a83: 'Ledger Solana app rejected the message size as invalid.',
  0x6a85:
    'Ledger Solana app does not support the transaction version. Consider updating the Solana app.',
}

class LedgerDevice implements HardwareDevice {
  constructor(
    public readonly api: Solana,
    private readonly hidPath: string,
  ) {}

  // wallets of one device share its transport, which fails on overlapping exchanges
  run<R>(action: () => Promise<R>): Promise<R> {
    return doWithLock(`solana-hw-wallet:ledger:${this.hidPath}`, action)
  }

  async getAddress(derivationPath: number[]): Promise<Address> {
    const { address } = await this.run(() =>
      this.api.getAddress(formatDerivationPath(derivationPath)),
    )
    return getAddressDecoder().decode(address)
  }
}

export class LedgerWallet implements HardwareWallet {
  // From url usb://ledger[/<pubkey>][?key=<derivation-path>] opens Ledger via '@ledgerhq/hw-app-solana'
  static async instance(
    ledgerUrl = 'usb://ledger',
    logger: LoggerPlaceholder | undefined = undefined,
  ): Promise<LedgerWallet> {
    const parsed = parseWalletUrl(ledgerUrl)
    if (parsed.walletType !== WalletType.LEDGER) {
      throw new Error(`Not a Ledger wallet url: ${ledgerUrl}`)
    }
    try {
      const { devices, unopened } = await openLedgerDevices()
      const { device, derivationPath } = await resolveDevice({
        walletType: WalletType.LEDGER,
        devices,
        unopened,
        walletId: parsed.walletId,
        derivationPath: parsed.derivationPath,
        explicitKey: parsed.explicitKey,
        logger,
      })
      return new LedgerWallet(
        device,
        formatDerivationPath(derivationPath),
        await device.getAddress(derivationPath),
        logger,
      )
    } catch (e) {
      throw toLedgerError(e)
    }
  }

  private constructor(
    private readonly device: LedgerDevice,
    public readonly derivationPath: string,
    public readonly address: Address,
    public readonly logger: LoggerPlaceholder | undefined = undefined,
  ) {}

  public async signTransactionMessage(
    messageBytes: Uint8Array,
  ): Promise<SignatureBytes> {
    const bytes = Uint8Array.from(messageBytes)
    assertTransactionMessageVersion(bytes, LEDGER_APP, 1)
    await this.assertAppSignsV1([bytes])
    return this.signTransactionBytes(bytes)
  }

  // kit TransactionPartialSigner
  public async signTransactions(
    transactions: readonly { messageBytes: ArrayLike<number> }[],
    config?: SignerConfig,
  ): Promise<readonly SignatureDictionary[]> {
    const messages = transactions.map(t => Uint8Array.from(t.messageBytes))
    messages.forEach(m => assertTransactionMessageVersion(m, LEDGER_APP, 1))
    config?.abortSignal?.throwIfAborted()
    await this.assertAppSignsV1(messages)
    return signEach(this.address, messages, config, bytes =>
      this.signTransactionBytes(bytes),
    )
  }

  // an app older than 1.18.0 parses a v1 message as v0, see LedgerHQ/app-solana#248
  private async assertAppSignsV1(
    messages: readonly ArrayLike<number>[],
  ): Promise<void> {
    if (!messages.some(m => transactionMessageVersion(m) === 1)) {
      return
    }
    let version: string
    try {
      ;({ version } = await this.device.run(() =>
        this.device.api.getAppConfiguration(),
      ))
    } catch (e) {
      throw toLedgerError(e)
    }
    const [major = 0, minor = 0] = version.split('.').map(Number)
    if (
      !Number.isInteger(major) ||
      !Number.isInteger(minor) ||
      major < 1 ||
      (major === 1 && minor < 18)
    ) {
      throw new Error(
        `Ledger Solana app ${version} does not sign v1 transactions, update it to 1.18.0 or newer`,
      )
    }
  }

  private async signTransactionBytes(
    messageBytes: Uint8Array,
  ): Promise<SignatureBytes> {
    const signature = await this.withApproval(async () => {
      const { signature } = await this.device.api.signTransaction(
        this.derivationPath,
        Buffer.from(messageBytes),
      )
      return signatureBytes(signature)
    })
    return assertSignedBy(this.address, messageBytes, signature, 'Ledger')
  }

  // kit MessagePartialSigner, content is an encoded off-chain message the Solana app accepts (v0, v1)
  public async signMessages(
    messages: readonly { content: ArrayLike<number> }[],
    config?: SignerConfig,
  ): Promise<readonly SignatureDictionary[]> {
    return signEach(
      this.address,
      messages.map(m => m.content),
      config,
      bytes => this.signOffchainBytes(bytes),
    )
  }

  // off-chain message format v0, applicationDomain is base58 of 32 bytes, verify with verifyOffchainMessage
  public async signOffchainMessage(
    message: string,
    applicationDomain: string,
  ): Promise<SignatureBytes> {
    return this.signOffchainBytes(
      formatOffchainMessage(message, applicationDomain, this.address),
    )
  }

  private async signOffchainBytes(bytes: Uint8Array): Promise<SignatureBytes> {
    const signature = await this.withApproval(async () => {
      const { signature } = await this.device.api.signOffchainMessage(
        this.derivationPath,
        Buffer.from(bytes),
      )
      return signatureBytes(signature)
    })
    return assertSignedBy(this.address, bytes, signature, 'Ledger')
  }

  // Solana CLI --confirm-key: user verifies the address shown on the device
  public async confirmPublicKey(): Promise<Address> {
    const shown = await this.withApproval(async () => {
      const { address } = await this.device.api.getAddress(
        this.derivationPath,
        true,
      )
      return getAddressDecoder().decode(address)
    })
    return assertShownAddress(this.address, shown, 'Ledger')
  }

  private async withApproval<R>(action: () => Promise<R>): Promise<R> {
    return this.device.run(async () => {
      logInfo(
        this.logger,
        `Waiting for your approval on Ledger hardware wallet ${
          this.derivationPath
        } [[${this.address}]]`,
      )
      try {
        const result = await action()
        logInfo(this.logger, '✅ Approved')
        return result
      } catch (e) {
        throw toLedgerError(e)
      }
    })
  }
}

export function toLedgerError(e: unknown): Error {
  if (!(e instanceof Error)) {
    return new Error(`Ledger device failure: ${String(e)}`)
  }
  let message: string | undefined
  const statusCode = (e as { statusCode?: unknown }).statusCode
  if (typeof statusCode === 'number') {
    message = LEDGER_STATUS_MESSAGES[statusCode]
  }
  if (e.name === 'LockedDeviceError') {
    message = LOCKED
  } else if (e.message.includes('enabling blind signature')) {
    message =
      'Solana application does not permit blind signatures. ' +
      'Please, enable it in the Solana app settings on the Ledger device first.'
  } else if (e.message.includes('Invalid channel')) {
    message =
      'Ledger device seems not being acknowledged to have opened the manager. ' +
      'Please, open ledger manager first on your device.'
  }
  return message === undefined ? e : new Error(message, { cause: e })
}

async function loadLedgerModules(): Promise<{
  Solana: typeof Solana
  TransportNodeHid: typeof TransportNodeHid
  getDevices: typeof getDevices
}> {
  try {
    const [solanaModule, transportModule] = await Promise.all([
      import('@ledgerhq/hw-app-solana'),
      import('@marinade.finance/ledger-hid-transport'),
    ])
    return {
      Solana: solanaModule.default,
      TransportNodeHid: transportModule.default,
      getDevices: transportModule.getDevices,
    }
  } catch (e) {
    throw new Error(
      'Ledger support requires packages @ledgerhq/hw-app-solana and ' +
        '@marinade.finance/ledger-hid-transport to be installed',
      { cause: e },
    )
  }
}

async function openLedgerDevices(): Promise<{
  devices: LedgerDevice[]
  unopened: unknown[]
}> {
  const { Solana, TransportNodeHid, getDevices } = await loadLedgerModules()
  const opening: { path: string; transport: Promise<Transport> }[] = []
  for (const { path } of await getDevices()) {
    let transport = IN_LIB_TRANSPORT_CACHE.get(path)
    if (transport === undefined) {
      // concurrent wallets share one transport, two handles on one path would interleave frames
      transport = TransportNodeHid.open(path).then(opened => {
        scheduleOnExit(() => {
          opened.close().catch(() => {
            /* ignore errors on closing transport */
          })
        })
        opened.on('disconnect', () => IN_LIB_TRANSPORT_CACHE.delete(path))
        return opened
      })
      IN_LIB_TRANSPORT_CACHE.set(path, transport)
      void transport.catch(() => IN_LIB_TRANSPORT_CACHE.delete(path))
    }
    opening.push({ path, transport })
  }
  // a device held by another application must not hide the other devices, it counts as unreadable
  const opened = await Promise.allSettled(
    opening.map(
      async ({ path, transport }) =>
        new LedgerDevice(
          // hw-app-solana pins its own @ledgerhq/hw-transport copy, the runtime class is identical
          new Solana((await transport) as unknown as SolanaTransport),
          path,
        ),
    ),
  )
  return {
    devices: opened.flatMap(result =>
      result.status === 'fulfilled' ? [result.value] : [],
    ),
    unopened: opened.flatMap(result =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    ),
  }
}
