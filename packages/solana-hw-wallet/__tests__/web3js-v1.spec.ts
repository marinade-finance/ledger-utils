import { describeWeb3Wallet } from '../test-utils/web3js-suite'

import type * as FakeLedgerModule from '../test-utils/fake-ledger'

jest.mock(
  '@marinade.finance/ledger-hid-transport',
  () =>
    jest.requireActual<typeof FakeLedgerModule>('../test-utils/fake-ledger')
      .fakeLedgerHidModule,
)

describeWeb3Wallet({
  label: 'web3.js 1.99',
  v1Error:
    '@solana/web3.js 1.x cannot serialize a v1 transaction, use @solana/web3.js 3.x or kit',
})
