import { getPublicKeyFromAddress } from '@solana/addresses'
import { verifySignature } from '@solana/keys'

import type { SignatureDictionary, SignerConfig } from './wallet'
import type { Address } from '@solana/addresses'
import type { SignatureBytes } from '@solana/keys'

export function transactionMessageVersion(
  messageBytes: ArrayLike<number>,
): 'legacy' | number {
  const prefix = messageBytes[0] ?? 0
  return (prefix & 0x80) === 0 ? 'legacy' : prefix & 0x7f
}

export function assertTransactionMessageVersion(
  messageBytes: ArrayLike<number>,
  device: string,
  maxVersion: number,
): void {
  const version = transactionMessageVersion(messageBytes)
  if (version !== 'legacy' && version > maxVersion) {
    throw new Error(
      `Transaction version ${version} is not supported by ${device}, ` +
        `sign a legacy or v0${maxVersion > 0 ? `-v${maxVersion}` : ''} transaction instead`,
    )
  }
}

// a device re-plugged with another seed after the wallet opened signs with another key
export async function assertSignedBy(
  address: Address,
  bytes: Uint8Array,
  signature: SignatureBytes,
  device: string,
): Promise<SignatureBytes> {
  if (
    !(await verifySignature(
      await getPublicKeyFromAddress(address),
      signature,
      bytes,
    ))
  ) {
    throw new Error(
      `${device} signed with another key than ${address}, check the connected device`,
    )
  }
  return signature
}

export function assertShownAddress(
  address: Address,
  shown: Address,
  device: string,
): Address {
  if (shown !== address) {
    throw new Error(
      `${device} shows key ${shown} instead of ${address}, check the connected device`,
    )
  }
  return shown
}

// one device signs one request at a time, the abort signal is checked before each device call
export async function signEach(
  address: Address,
  items: readonly ArrayLike<number>[],
  config: SignerConfig | undefined,
  sign: (bytes: Uint8Array) => Promise<SignatureBytes>,
): Promise<readonly SignatureDictionary[]> {
  const signatures: SignatureDictionary[] = []
  for (const item of items) {
    config?.abortSignal?.throwIfAborted()
    signatures.push({ [address]: await sign(Uint8Array.from(item)) })
  }
  return signatures
}
