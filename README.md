# @bitsocial/tipping-challenge

A [pkc-js](https://github.com/pkcprotocol/pkc-js) challenge that lets a community show verified tips. It implements the `tipping/v1` contract, which [BSIP-24](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md) specifies and which publishing clients code against.

> **Status: experimental.** [BSIP-24](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md) is the specification of `tipping/v1`. This README describes how this package applies it, and `src/` follows this README. Where the two disagree, BSIP-24 is right and this package has a bug. The package is published to npm as `@bitsocial/tipping-challenge`.

Where to read what:

- **Building a client that sends or shows tips:** [BSIP-24, "Clients"](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#clients) for the rules, and [For UI client developers](#for-ui-client-developers) here for code.
- **Running a community that accepts tips:** [Installation](#installation) and [Configuration](#configuration).
- **What the community node checks:** [The `tipping/v1` contract](#the-tippingv1-contract) below, which restates the community side of BSIP-24 as this package implements it.

## What it does

An author tips another author by sending them a token directly, wallet to wallet, and then replying to the comment being tipped. The reply is published with the hash of the transaction as a challenge pre-answer. The community node looks the transaction up on chain and, if it really is a transfer from the replier's wallet to the wallet of the author being replied to, accepts the reply and writes the verified amount into that reply's comment update.

There is no tipping contract and no chain of its own. The payment is an ERC-20 transfer, ERC-721 transfer or native coin send, with a short suffix naming the parent comment appended to its data.

Four things follow from that design:

- **The community cannot intercept a tip.** The money moves before the reply is published, straight to the recipient.
- **The community can hide a tip but cannot fake one.** The verified result includes the transaction hash, so any client can check it against the chain.
- **A payment is made for one comment.** The transaction carries a suffix naming the parent comment, so it cannot back a tip on another comment or in another community. See [The parent binding](#the-parent-binding).
- **Replies without a tip are not affected.** The challenge never prompts anyone. It passes everything that carries no tip claim, except a comment that carries its own `tip` field. See [A comment cannot carry `tip`](#a-comment-cannot-carry-tip).

## The `tipping/v1` contract

A client has to recognise "this community accepts tips, in these tokens" from the published community record alone. The record does not say which challenge package produced it: `name` and `options` are stripped, and only `publicOptions` survives. So the signal is an option key that names a **contract** rather than a package:

| Public option | Required | Meaning |
|---|---|---|
| `tipping/v1/tokens` | yes | JSON array of the accepted tokens. Its presence is what identifies the contract |
| `tipping/v1/minConfirmations` | no | JSON object of chain ID to the [confirmations](#confirmations) a claimed transaction needs. A chain ID left out needs 1 |

This package is one implementation. Anything that publishes `tipping/v1/tokens` with the semantics below claims the contract.

### The token list

`tipping/v1/tokens` is a JSON array. Each entry:

| Field | Required | Meaning |
|---|---|---|
| `chainId` | yes | The numeric chain ID, as a JSON number: `1` for Ethereum mainnet, `8453` for Base. A positive integer, never a string |
| `type` | yes | `native`, `erc20` or `erc721` |
| `address` | for `erc20` and `erc721` | The token contract. Left out for `native` |
| `minAmount` | no | Smallest tip accepted. Not allowed for `erc721`. Set it on every `native` and `erc20` entry: see below |
| `fees` | no | The [fees](#fees) every tip in this token owes. Leave out to charge nothing |

`fees` is an object with one or two members. Each key is the address of a fee's recipient, and each value says what that recipient is owed:

| Value | Allowed for | Meaning |
|---|---|---|
| `{ "percent": "2.5" }` | `native`, `erc20` | A percentage of the tip, paid in the tipped token, on top of the tip. At most 4 decimal places, greater than 0, at most 100 |
| `{ "amount": "500" }` | `native`, `erc20` | A flat amount per tip, paid in the tipped token. Greater than 0 |
| `{ "amount": "500" }` | `erc721` | A flat amount per tip, paid in the chain's native coin |
| `{ "amount": "1000000", "token": "0x…" }` | `erc721` | A flat amount per tip, paid in the named ERC-20 on the same chain. `token` is not allowed on a `native` or `erc20` entry |

The recipient is in the list itself, so there is no separate option for it. Two recipients let a community split what a tip owes, for example one part to its owner and one part burned.

Chains are identified by chain ID only. There is no `chainTicker` anywhere in this contract: a ticker is a label that anyone can reuse for another network, while a chain ID is what a wallet and an RPC actually agree on. An entry that carries `chainTicker` is invalid.

Rules that apply to the whole list:

- Every amount is a **string holding an unsigned integer in the token's smallest unit** (wei for ETH, 6-decimal units for a 6-decimal token). There are no decimals, so there is no rounding.
- A token appears once. Two entries with the same `chainId` and contract (compared without regard to case), or two `native` entries on one chain ID, are rejected.
- Addresses are literal `0x` addresses, never names. This includes each key of `fees`. A mixed-case address must carry a valid EIP-55 checksum; all lowercase is accepted. Addresses are compared without regard to letter case.
- A `fees` object with no member, with more than two, or with two keys that are the same address in different letter case, is rejected.
- At most 64 entries. Unknown keys are rejected.

A percentage fee is rounded **down**: `fee = floor(amount × percent / 100)`. A client may pay more. A tip for which a fee comes to 0 is [rejected](#fees).

**Set `minAmount` to keep out zero-amount tips.** An ERC-20 `transfer` of 0 succeeds and emits a `Transfer` event, so on an `erc20` entry without `minAmount` and without fees it verifies as a tip with `amount: "0"`. It costs the tipper only gas. A native coin tip must already have a value above 0, but a tip of one unit is as cheap, so a `minAmount` is recommended there too.

**An entry with a percentage fee must have a `minAmount`**, high enough that every percentage fee on a tip of `minAmount` is at least 1. With a fee of 2.5% that is a `minAmount` of at least `"40"`. This package refuses to save a list that breaks this. The contract itself only recommends it, so a client must still [check the fee before it pays](#3-send-the-payment).

Example. The ERC-20 is Bitsocial's $BSO on Ethereum mainnet: a tip in it owes 2.5% to one address and has 2.5% burned. The other addresses are placeholders, not real tokens or wallets:

```json
[
  { "chainId": 1, "type": "native", "minAmount": "1000000000000000",
    "fees": { "0xcccccccccccccccccccccccccccccccccccc0001": { "percent": "2.5" } } },
  { "chainId": 1, "type": "erc20", "address": "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A", "minAmount": "1000000000000000000",
    "fees": {
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001": { "percent": "2.5" },
      "0x0000000000000000000000000000000000000000": { "percent": "2.5" }
    } },
  { "chainId": 1, "type": "erc721", "address": "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0001",
    "fees": { "0xcccccccccccccccccccccccccccccccccccc0001": { "amount": "100000000000000" } } },
  { "chainId": 8453, "type": "native" }
]
```

### The tip claim

A tip is a **reply** to the comment being tipped. The client sends the tip claim as a **challenge pre-answer**: an entry in the `challengeAnswers` of the publish request, keyed by the index of the tipping challenge, holding the claim as JSON text.

```js
challengeAnswers: {
  "2": JSON.stringify({ chainId: 1, txHash: "0x…", feeTxHashes: { "0x0000000000000000000000000000000000000000": "0x…" } })
}
```

| Field | Required | Meaning |
|---|---|---|
| `chainId` | yes | The numeric chain ID the transactions are on, as a number |
| `txHash` | yes | The transaction that carries the tip |
| `feeTxHashes` | when the tip owes a fee | An object from the recipient of each fee the tip owes to the hash of the transaction that carries that fee, which can be `txHash` |

- **`feeTxHashes` says where every fee is.** The community looks for a recipient's fee in the transaction `feeTxHashes` gives for that recipient, and nowhere else. When the fee is in the tip's transaction, the value is `txHash` itself.
- **The recipient of every fee the tip owes must be a key.** A fee whose recipient is not a key is not paid, and the tip is rejected. The community does not look for it in `txHash`. A tip that owes no fee needs no `feeTxHashes`.
- `feeTxHashes` is an object, never an array, and never holds `null`. It has at most two members.
- The keys are addresses, all lowercase or with a valid EIP-55 checksum. Two keys that are the same address in different letter case make the claim invalid.
- Two fees may be in the same transaction. Both recipients then have the same value.
- A key that is not the recipient of a fee the tip owes is ignored: that transaction is not read, not checked and not marked as used.
- Hashes are compared by value. The community brings every hash of a claim to lowercase before it compares one, looks one up or marks one as used.

Examples, for a tip in transaction `0xaaa…`. `R1` and `R2` stand for the addresses of fee recipients:

| The tip owes | Where the fees are | Claim | The community |
|---|---|---|---|
| No fee | | `{ "chainId": 1, "txHash": "0xaaa…" }` | Looks for no fee |
| A fee to `R1` | In the tip's transaction | `{ "chainId": 1, "txHash": "0xaaa…", "feeTxHashes": { "R1": "0xaaa…" } }` | Looks for the fee in `0xaaa…` |
| A fee to `R1` | In `0xbbb…` | `{ "chainId": 1, "txHash": "0xaaa…", "feeTxHashes": { "R1": "0xbbb…" } }` | Looks for the fee in `0xbbb…` |
| Fees to `R1` and `R2` | Both in `0xbbb…` | `{ "chainId": 1, "txHash": "0xaaa…", "feeTxHashes": { "R1": "0xbbb…", "R2": "0xbbb…" } }` | Looks for both fees in `0xbbb…` |
| Fees to `R1` and `R2` | `R1` in the tip's transaction, `R2` in `0xccc…` | `{ "chainId": 1, "txHash": "0xaaa…", "feeTxHashes": { "R1": "0xaaa…", "R2": "0xccc…" } }` | Looks for one fee in `0xaaa…` and the other in `0xccc…` |
| A fee to `R1` | In the tip's transaction | `{ "chainId": 1, "txHash": "0xaaa…" }` | Rejects the tip: the fee to `R1` is not paid |

**Which index.** `challengeAnswers` is a record keyed by the position of a challenge in `community.challenges`, as a decimal string (pkc-js 0.0.152 and later; earlier versions used a positional array and cannot carry this). Find the entry whose `publicOptions` carry `tipping/v1/tokens` and use its position. The claim is never sent under any other key: the challenge reads only its own index.

**What the challenge reads.** pkc-js hands the challenge the answer at its own index as `challengeAnswer`. No answer means no claim, and the reply passes untouched. The claim is not part of the signed comment, so it is not stored with the reply and not visible to other peers. Only the community node that receives the request sees it.

The claim carries only those three keys. Any other key is rejected, so a claim cannot carry fields that look like the verified result. An answer that is not JSON, or not an object, is rejected.

### A comment cannot carry `tip`

The verified result is written to the comment update under `tip`. pkc-js keeps unknown fields of a signed comment and shows them on the `Comment` instance under the same name, so an author could sign a comment that carries its own `tip` field and send no claim.

So the challenge rejects any comment, post or reply, whose signed publication has a top-level `tip` field. This is checked first, with or without a claim, and before the settings or the chain are read. A claim sent along with it is not verified and its transaction is not marked as used.

This does not replace the client rule in [Read a tip record](#5-read-a-tip-record): the challenge never saw comments published before it was configured.

### What a valid tip is

For a reply that carries a claim, all of these must hold. Each is a separate rejection with its own message.

1. The publication is a reply, not a post. The recipient is the author of the parent comment.
2. The community accepts at least one token on `chainId`.
3. The parent comment exists in this community.
4. The tipper is not the recipient: the two signing keys differ.
5. The tipper has at least one valid entry in `author.wallets`. See [Which wallets count](#which-wallets-count).
6. The parent comment's author has at least one valid entry in `author.wallets` that the tipper has not also proven as their own.
7. The RPC the community uses for `chainId` reports that chain ID. See [The chain](#the-chain).
8. The transaction is mined and succeeded.
9. The transaction was sent by one of the tipper's wallets. See [Who sends the transaction](#who-sends-the-transaction).
10. The transaction ends with the [parent binding](#the-parent-binding) for this reply's `parentCid`.
11. The transaction has the [confirmations](#confirmations) the community requires on `chainId`.
12. The transaction moves an accepted token from one of the tipper's wallets to one of the recipient's wallets. See [Finding the tip](#finding-the-tip).
13. The amount is at least the token's `minAmount`, if set.
14. The address the tip is paid to is not the recipient of a fee of the token's entry. See [Fees](#fees).
15. Every fee of the entry comes to more than 0 and was paid. See [Fees](#fees).
16. Neither the tip transaction nor a transaction that carries one of the tip's fees has backed another tip on that chain ID in this community.

### Which wallets count

`author.wallets` is keyed by a ticker the author chose, and this contract does not use tickers. So the key is ignored:

- **Every validly proven entry counts**, whatever key it sits under. A [wallet proof](#wallet-proofs) shows control of an address, and an address is the same on every EVM chain.
- **An entry that fails verification is ignored.** It does not cause a rejection, so one stale entry does not stop an author who also has a good one.
- **The transfer's sender** must equal the address of some valid entry of the tipper. **The transfer's receiver** must equal the address of some valid entry of the author being tipped.
- **A wallet the tipper has proven as their own is never a receiver**, even if the tipped author lists it too.
- The tip is rejected only when no valid entry matches.

### The chain

The same token address, and even the same transaction hash, can exist on two chains and mean different things. So the community node never verifies a transfer on an RPC it has not checked:

- Before reading anything, it asks the RPC configured for the claim's `chainId` for its chain ID (`eth_chainId`).
- If the answer differs, or the RPC cannot be asked, the tip is rejected with a message saying so. No transaction is read.
- A confirmation is remembered for the life of the process. A failure is not, so it is checked again on the next tip.

### Confirmations

A block that was just mined can still be replaced by another one (a reorg), and a transaction in it can disappear with it. A tip verified from that block would stay in the comment update with no payment behind it. So a community can ask for more than one confirmation, per chain ID, in `tipping/v1/minConfirmations`:

```json
{ "1": 2, "137": 64 }
```

- The keys are chain IDs, written as strings because JSON keys are strings. Each must be a chain ID that some token in the list uses.
- Each value is a JSON number, a positive integer.
- **A transaction has 1 confirmation while its block is the latest one, and one more for each block after it**: `latest block number - the transaction's block number + 1`.
- A chain ID the option does not name needs 1, which every mined transaction has. Without the option every chain ID needs 1.
- The number applies to every transaction a claim names: the tip transaction and each fee transaction need it.
- The count is of the block the transaction is in now. The community node reads the latest block number, then reads the transaction again: one that a reorg has dropped, or moved to another block, since it was first read is rejected.

A transaction with too few is rejected with a message that says how many it has and how many are needed. Nothing is marked as used, so the client waits and publishes the same signed publication again.

**The default of 1 is the recommended setting.** A tip then shows as soon as its transaction is mined, which is what makes tipping feel instant. A reorg that removes a mined transaction is rare, and what it costs is a tip shown for a payment that did not happen, not lost money. Most communities leave the option out.

A community that wants more certainty raises the number and accepts that the tipper waits. A tip already verified is not checked again later, so the number set today is what protects a tip for good. These values keep the wait to a few seconds on the rollups:

| Chain | Chain ID | Block time | Default | Safer | Wait at the safer value |
|---|---|---|---|---|---|
| Ethereum | `1` | 12 s | `1` | `3` | about 36 s |
| OP Mainnet | `10` | 2 s | `1` | `3` | about 6 s |
| Base | `8453` | 200 ms | `1` | `25` | about 5 s |
| Arbitrum One | `42161` | 250 ms | `1` | `20` | about 5 s |

- **Ethereum.** A reorg normally replaces only the newest block or two, so 3 covers the usual case. Finality, after which a block cannot be replaced, normally comes within about 13 minutes, so 64 confirmations or more usually means the block is final.
- **The rollups.** One sequencer orders the transactions, so a block is not normally replaced, and a count of blocks there buys time, not security. A few seconds covers a node that is briefly ahead of the others and a change of sequencer. The stronger guarantee is the batch reaching a finalized Ethereum block, normally 15 to 30 minutes later.
- **A count of blocks is not a check of finality.** The node counts blocks and does not ask the chain for its `finalized` block. If finality stalls while blocks keep coming, a transaction reaches any count without being final. No number of confirmations is a guarantee.
- **A count is a duration only at one block time.** Base went from 2-second to 200-millisecond blocks in November 2026, which made every count there ten times shorter. Check the chain's current block time when setting a number, and again after the chain upgrades.

### The parent binding

A claim names a transaction, and a plain transfer names no comment. So every transaction a claim names, the tip transaction and each fee transaction, must **end with a fixed 65-byte suffix** that names the parent comment of the reply. The binding is part of the contract, not an option: a community cannot turn it off, and a client must build its own transaction to produce it.

What it closes:

- A payment cannot back a tip on another comment, in the same community or in another one. A transaction ends with one suffix only, and a comment CID is derived from content that includes the community address.
- An unrelated payment cannot be claimed as a tip. Only the payer writes the suffix, so a payment that carries a comment's CID was made for that comment. The suffix says nothing about when the comment was published, and no rule compares the block time with the comment's `timestamp`.
- A community cannot attach a real payment to a parent it was not made for.

**The suffix.** It is an [ERC-8021](https://eip.tools/eip/8021) schema-2 suffix whose CBOR map holds one metadata entry, `m["bso-tip"]`, with the 32 raw bytes of the hash:

```
hash   = keccak256(UTF-8 bytes of parentCid)
suffix = a1 61 6d                  CBOR map with 1 entry, the key "m"
         a1 67 62736f2d746970      CBOR map with 1 entry, the key "bso-tip" (7 bytes of text)
         58 20 <hash>              CBOR byte string of 32 bytes
         00 2e                     length of the CBOR data: 46, two bytes
         02                        ERC-8021 schema ID
         8021 8021 8021 8021 8021 8021 8021 8021      ERC-8021 marker, 16 bytes
```

`parentCid` is the string exactly as it appears in the signed reply's `parentCid`. It is hashed as written, never parsed or re-encoded, so a CIDv0 and a CIDv1 of the same content bind differently.

Test vector. The string is only an example input, and need not be a CID that exists:

```
parentCid = QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG
hash      = 0x9e70d347eb27e5edfa2b03409b020ecdaba0997a7a4806a5c441694ea6bf9b5d
suffix    = 0xa1616da16762736f2d74697058209e70d347eb27e5edfa2b03409b020ecdaba0997a7a4806a5c441694ea6bf9b5d002e0280218021802180218021802180218021
```

**The check.** The community node reads the transaction's `input` and requires its last 65 bytes to equal the suffix built from this reply's `parentCid`. It does not decode CBOR. Nothing may follow the suffix, so a transaction that carries an ERC-8021 builder code after it does not verify, and a builder code cannot be added to the same map. The suffix is valid ERC-8021 schema 2, so ERC-8021 indexers read it.

**Where it goes.**

- **Native coin:** the transaction's `data` is the suffix. A receiver that has code runs that code on a send that carries data, and may revert. A wallet that has delegated to a smart account through EIP-7702 has code too. See [Fees](#fees) for what that means for a fee's recipient.
- **ERC-20 and ERC-721:** the normal `transfer` or `transferFrom` calldata, followed by the suffix. Solidity's ABI decoder ignores extra trailing calldata, so the call executes as usual. A token contract that rejects trailing calldata cannot be tipped.
- **Batched transactions:** the rule is the same: the outer transaction's `input` must end with the suffix, and the tipper must send it. See [Who sends the transaction](#who-sends-the-transaction).

It adds 65 bytes. One is always zero. The other 64 are non-zero, except for any zero byte in the hash (about one hash in eight has one). A zero byte costs less, so the figures below are upper bounds.

- On a token transfer that is at most 1,028 gas. A batch with a lot of calldata can reach the EIP-7623 calldata floor, and the suffix then costs the same as on a native coin send.
- On a native coin send it is at most 2,570 gas. A plain send has no execution gas, so the EIP-7623 calldata floor applies: 10 gas for each zero byte and 40 for each non-zero byte, on top of the 21,000-gas base cost. This holds on chains that have adopted EIP-7623.

### Who sends the transaction

Every transaction a claim names, tip or fee, must be **sent by one of the tipper's proven wallets**: the transaction's own `from`, not only the `from` of a `Transfer` event inside it.

The reason is the suffix. It sits in the outer transaction's `input`, and only the account that sends a transaction signs its `input`. If anyone could send it, a relayer could append a suffix the tipper never chose. With this rule the tipper's own key has signed the binding.

What this excludes:

- **Sponsored and relayed transactions**, where another account pays the gas and submits the transaction.
- **ERC-4337 user operations.** The outer transaction is the bundler's `handleOps` call. The bundler sends it, and it does not end with the suffix.
- **EIP-5792 `wallet_sendCalls`**, when the wallet behind it submits through a bundler or a relayer, or does not append the suffix.

What still works: a transaction the tipper's wallet sends itself, including an EIP-7702 batch the tipper sends to their own account, as long as the outer `input` ends with the suffix.

This rule is strict on purpose. Accepting any sender later would not invalidate a tip that passes today, so it can be relaxed without breaking anything. The reverse is not true.

### Finding the tip

The claim does not name a token, so the rule for which transfer is the tip is part of the contract:

1. If the native coin is accepted on that chain ID, and the transaction itself was sent by one of the tipper's wallets to one of the recipient's wallets with a value above 0, the tip is that value.
2. Otherwise the tip is the first `Transfer` event in the transaction, in log order, that is emitted by a token contract accepted on that chain ID, goes from one of the tipper's wallets to one of the recipient's wallets, and has the shape of that entry's `type`.

`from` in rule 2 is the sender in the event. It need not be the wallet that sent the transaction, but both must be wallets of the tipper: [the tipper sends every claimed transaction](#who-sends-the-transaction). So a tipper with two proven wallets can move a token out of one with a `transferFrom` sent by the other. A tip submitted by a relayer, a bundler or any other account does not verify.

**In a transaction that carries both the tip and one or more of its fees, the client MUST put the tip's transfer first.** The fees can follow in any order. A fee's recipient can be another proven wallet of the author being tipped, for example when a community's owner, who receives a fee at one wallet, is tipped at another. A batch then holds two transfers of one token to proven wallets of that author, and rule 2 takes the first one as the tip. The community node does not check the order and cannot: nothing in the transaction says which of the two the tipper meant. A batch that puts the fee first is read as a tip to the fee's recipient, and [such a tip is rejected](#fees).

An ERC-20 `Transfer` has two indexed arguments and the amount in the data. An ERC-721 `Transfer` has three indexed arguments, the last being the token ID. An event of one shape on an entry of the other type is ignored.

Native coin is recognised only as a **direct send**. Coin moved by an inner call of a batched transaction emits no event and is invisible to a standard RPC, so it cannot be verified. Supporting it is future work.

### Fees

A token entry can require up to two fees. Each has its own recipient, the key it sits under in the entry's `fees`, and is paid on top of the tip: the tip is whatever reached the recipient of the tip, and the tipper pays the tip and every fee. **A tip owes every fee of its token entry.** No rule lets a tip be accepted without one of them.

**The amount owed.** Each fee is computed from the tip alone. No fee is a share of another.

- A flat fee owes its `amount`.
- A percentage fee owes `floor(tip × percent / 100)`, computed with integers. Paying more than a fee owes is allowed.

**A fee that comes to 0.** A tip for which a fee of the entry comes to 0 is rejected. This happens only with a percentage fee on a very small tip: with a fee of 2.5%, on a tip below 40 of the token's smallest unit. This package refuses to save an entry whose `minAmount` lets such a tip in, so on settings saved through it the case does not arise.

**A tip to a fee's recipient.** A tip is rejected when the address it is paid to is the recipient of a fee of the token entry. The tip is found first, by the rules of [Finding the tip](#finding-the-tip), and its address is then checked. An author whose wallet receives a fee, such as the community's owner, is tipped at another proven wallet, which the client [picks](#2-pick-the-recipients-wallet-and-verify-it-before-sending-money). Without this rule a tip and a fee to one address could be told apart only by trusting the community, most of all for the native coin, where they are two plain sends.

**What a fee is paid in.**

| Entry `type` | Fee value | Paid in |
|---|---|---|
| `native` | either | The native coin |
| `erc20` | either | The tipped ERC-20 |
| `erc721` | `amount` without `token` | The native coin |
| `erc721` | `amount` with `token` | That ERC-20 |

**Where the challenge looks.** Every fee is a transfer of its own, on the claim's chain ID, from any of the tipper's valid wallets to the fee's recipient, of at least the amount owed. It need not come from the wallet that sent the tip. The transaction that carries a fee is the one [`feeTxHashes`](#the-tip-claim) gives for its recipient, which is `txHash` itself when the fee is in the tip's transaction.

| Fee is paid in | The fee is |
|---|---|
| An ERC-20 | The first `Transfer` event of that token, in log order, in the fee's transaction, from one of the tipper's wallets to the fee's recipient, of at least the amount owed, that is not the tip's own event |
| The native coin | A transaction other than `txHash`, sent by one of the tipper's wallets to the fee's recipient, with a value of at least the amount owed. The value `feeTxHashes` gives for its recipient is therefore never `txHash` |

- A transaction that carries a fee must pass the same checks as the tip transaction: mined, succeeded, [sent by one of the tipper's wallets](#who-sends-the-transaction), ending with the [parent binding](#the-parent-binding), and with the [confirmations](#confirmations) the community requires.
- Two ERC-20 fees may share a transaction, with each other or with the tip. That needs a batch the client builds itself and the tipper's wallet sends. A native fee is always a transaction of its own, so a native tip with two fees is three transactions.
- The amount written to the verified result is the amount of the event found, or the value of the native transaction, which can be more than what was owed.
- Every transaction that carried a fee is marked as used together with the tip's, so it cannot back another tip, as a tip or as a fee.

**A fee to the zero address.** An ERC-20 fee whose recipient is `0x0000000000000000000000000000000000000000` is a burned fee. The tipper pays it by calling `burn(uint256)` on the token contract, with the suffix after its calldata. It is found like any other ERC-20 fee, by the `Transfer` event from one of the tipper's wallets to the zero address. Nothing checks which function was called. Use the zero address only for a token whose `burn(uint256)` emits that event and accepts trailing calldata. Many such tokens revert on an ordinary `transfer` to the zero address, so `burn` is the only way to pay the fee. For any other token, use `0x000000000000000000000000000000000000dEaD`, which any token can be transferred to. The node does not check a token's behaviour when settings are saved.

**A native fee's recipient must accept a send that carries data.** The fee transaction's `data` is the suffix. An address with no code accepts it. An address with code runs that code and may revert, and then nobody can pay that fee. That covers a contract, such as a multisig treasury, and also an ordinary wallet that has delegated to a smart account through EIP-7702. Many contract wallets accept a plain send and reject one that carries data: a Safe does. Such a recipient is paid through a contract that accepts any send and lets anyone forward the balance to it, and the address of that contract is then the fee's recipient. The node does not check this when settings are saved, and a delegation added later can break native fees that worked before. An ERC-20 fee is not affected: that call goes to the token contract.

Without a contract a fee is enforced by display only. The recipient keeps the tip either way; the community just does not show a tip that skipped a fee.

### The verified result

On success the challenge writes this into the reply's comment update:

```js
commentUpdate.tip = {
  contract: "tipping/v1", // the contract, with its version, that the tip was verified under
  chainId: 1,
  txHash: "0x…",
  type: "erc20",          // "native" | "erc20" | "erc721"
  token: "0x…",           // the token contract; absent for native
  from: "0x…",            // the tipper's wallet the transfer came from
  to: "0x…",              // the recipient's wallet it went to
  amount: "5000000",      // native and erc20: smallest unit, as a string
  tokenId: "4242",        // erc721 only, in place of amount
  fees: {                 // only when the token's entry has fees: one member for each of them
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001": {   // the fee's recipient, in lowercase
      token: "0x…",       // the ERC-20 the fee was paid in; absent for a native fee
      amount: "125000",   // what was actually paid
      txHash: "0x…"       // the transaction that carries it; can equal the tip's txHash
    },
    "0x0000000000000000000000000000000000000000": { token: "0x…", amount: "125000", txHash: "0x…" }
  }
}
```

Address values are written with their EIP-55 checksum, and the keys of `fees` in lowercase. Hashes are lowercase. A key of `fees` is never the same address as `to`: [such a tip is not accepted](#fees).

`contract` names the rules, not the software: any implementation of this contract writes `"tipping/v1"`. A community can move to a later version while its older comment updates still hold tips verified under this one, so a client that checks a tip itself reads `contract` to know which rules to apply, and treats a value it does not know as a tip it cannot check.

It lives in the comment update, not in the comment, so a community that later stops showing tips can drop it. The reply itself, with its claim, is permanent.

### Wallet proofs

A tip is only meaningful if both wallets really belong to the two authors. pkc-js checks only the shape of `author.wallets`, so this challenge verifies each proof itself.

The rules are those of [BSIP-22, Author Wallet Proofs](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-22.md). An entry is `{ address, timestamp, signature: { signature, type } }`. Verifying it has one of three outcomes: valid, invalid or unknown.

First, whatever its type, the entry must have the right shape: `address` is a string, `timestamp` is an integer, and `signature` is an object whose `signature` and `type` are strings. An entry without this shape is **invalid**. Other members are ignored.

Then, when `signature.type` is any string other than `eip191`, the entry is **unknown**: no further rule applies to it, and it is neither valid nor invalid.

An `eip191` entry is **valid** when all of these hold, and **invalid** otherwise:

- `address` is a literal `0x` address (40 hex digits, any letter case), not a name.
- `timestamp` is not negative and is not more than 300 seconds later than the verifier's clock. The allowance is fixed.
- `signature.signature` is 65 bytes, `r || s || v`, written as `0x` followed by 130 hex digits, where:
  - `v`, the last byte, is `0x1b` or `0x1c` (27 or 28). The `0`/`1` form is rejected. A client whose signer returns `0` or `1` adds 27 before storing the signature.
  - `s` is in the lower half of the curve order: `s <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0`. The high-`s` form of the same signature recovers the same address and is rejected anyway, so every proof has one accepted encoding.
- the address recovered from that signature, as an EIP-191 personal message over exactly this string, equals `address`:

```
{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"<key address>","walletAddress":"<wallet address>","timestamp":<timestamp>}
```

`authorPublicKey` is the **key address** of the author's signing key: the `12D3KooW…` form derived from `signature.publicKey`. It is never `author.address`, which is `author.name || keyAddress` and follows a name when the name is repointed.

`walletAddress` is the entry's `address` with its hex digits in **lowercase**, whatever case the entry uses. The wallet signs its own address, so nobody can make up 65 bytes first and list whatever address they recover to.

The field order is fixed and there is no whitespace.

Only a valid entry is a proven wallet. An invalid or unknown entry is skipped: it can neither pay a tip nor receive one, and it does not stop the author's other entries from counting. BSIP-22 also asks community nodes to reject any publication that carries an invalid entry. That is the node's rule, not this challenge's; once pkc-js applies it, the check here becomes a second line of defence.

Verification is stateless. There is no "newest timestamp wins" rule, and no RPC is needed. Signatures from contract accounts (ERC-1271) are not `eip191` proofs and do not verify.

The `v` and `s` rules are checked before recovery, because recovery libraries (viem included) accept the other forms. BSIP-22's test vectors are part of this package's tests.

Proofs signed with the earlier draft string that does not name `walletAddress`, with the older `pkc-author-wallet` or `plebbit-author-wallet` strings, or over `author.address`, do not verify. Authors re-sign.

## Future work

- **Let a verified tip skip the community's other challenges.** A community could treat a tip that passes this challenge as proof of effort and excuse that author from its other challenges (a captcha, a question) for that reply. pkc-js has no way for one challenge to excuse the others today, so this needs support there first. It must stay opt-in per community, since a tip proves a payment and not good behaviour.
- **Tipping through a separate connected wallet.** v1 assumes a wallet inside the client. A later version could support a client that builds the transaction, with the parent binding in its data, and hands it to a connected wallet such as MetaMask to sign and send. That needs checking which wallets pass the data through unchanged, and how they treat a send that carries data.

## Known gaps

- **The tipper does not sign which reply a payment is for.** The [parent binding](#the-parent-binding) names the parent comment, not the reply. The claim travels in the publish request, not in the signed comment, so a community could attach a real payment to a different reply by the same tipper to the same parent. One transaction still backs one reply, and the community cannot invent a payment: the verified result names the transaction, and the transfer must run between the two authors' proven wallets.
- **Collusion between a community owner and an author is not prevented.** Both can embed the parent CID. A colluding owner can tip itself in a loop: when the owner receives the fee, it pays the fee to itself. A second key and wallet pass every check, and the owner can accept a worthless token it minted. The cost is gas only. This is a non-goal of the challenge. Defences belong in clients: weight a tip by value, count recognised tokens only, and discount A→B→A loops.
- **Tipping is designed for a wallet inside the client.** The parent binding needs a suffix that a wallet's own send screen will not add, so a plain wallet app, an exchange withdrawal or a contract wallet cannot produce a verifiable tip. `tipping/v1` assumes the client holds the tipping wallet's key itself: the user funds that wallet from another one, and the client builds and sends every tip. Sending through a separate connected wallet, such as MetaMask, is out of scope for v1. No rule rejects such a transaction when the wallet sends the data unchanged, but that path is not designed for or tested. See [Future work](#future-work).
- **No sponsored gas.** [The tipper sends every claimed transaction](#who-sends-the-transaction), so the tipper's wallet needs the chain's native coin for gas, even for an ERC-20 or ERC-721 tip. Relayers, paymasters and ERC-4337 bundlers cannot submit a tip.
- **A tip payment is recognisable on chain.** The suffix marks the transaction as a tip, whether or not the community shows it. Anyone who holds a comment's CID can hash it and match the payment to that comment, even when the reply was rejected or the tip is hidden.
- **Communities that hide authors.** Tipping does not work in a community that replaces author identities (`features.pseudonymityMode`), and the community node refuses to combine the two: an edit that leaves a community with both the tipping challenge and `pseudonymityMode` is rejected, whichever of the two it changes. Such a community stores and serves each comment under an alias key and without `author.wallets`, so a comment there has no proven wallet, and a tip it accepted could not be displayed by any client.

  The refusal is wider than the problem. Such a community keeps the identity of its owner, admins and moderators, so a tip from one of them to another would verify and display. It is refused with the rest, because a tip from a regular author to one of them would pass every check and then be served under an alias key, where the check in [Read a tip record](#5-read-a-tip-record) fails in every client. Another implementation of this contract may not refuse it, so what a client does in a community that sets `features.pseudonymityMode` is in [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip).

  Three things stand in the way of supporting it in v1:
  - **An aliased recipient has no wallet.** The node keeps the real public key and name of an aliased author, but not their `author.wallets`, so rule 6 of [What a valid tip is](#what-a-valid-tip-is) always rejects. The tipper's side is not the problem: the challenge runs on the original request, before the alias is applied, so it sees the tipper's own `author.wallets`.
  - **The self-tip check would compare the wrong key.** The parent comment is signed by the alias key, so rule 4 would not catch an author tipping themselves.
  - **A fix would cost what the contract promises.** The community could publish a receiving address for each aliased comment, but a [wallet proof](#wallet-proofs) is signed against the author's real key, which readers never see. No client could check that the address came from the author, so the community could intercept a tip. The verified result also names the transaction, and the transaction shows both wallets, so one wallet used under several aliases ties those aliases together.

## For UI client developers

**The rules a client follows are in [BSIP-24, "Clients"](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#clients).** They are not repeated here, so that there is one copy of them. This section has what BSIP-24 does not: code that implements those rules with viem and pkc-js, and what this package and pkc-js add.

| Step | The rules, in BSIP-24 |
|---|---|
| Whether to offer a tip, and which wallet of the author to pay | [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip) |
| Sending the tip and its fees | [Paying](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#paying) |
| Waiting, publishing the claim, and retrying | [Publishing the claim](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#publishing-the-claim) |
| Which tip records to show | [Displaying a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#displaying-a-tip) |
| Checking a tip record against the chain | [Verifying a tip against the chain](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#verifying-a-tip-against-the-chain) |
| Totals, counts and ordering | [Totals and counts](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#totals-and-counts) |

The end-to-end tests in `test/e2e/` hold copies of `getTippingConfig`, `parseMinConfirmations`, `pickRecipientAddress`, `getOwedFees` and `buildTipClaim`, and publish with them through a real pkc-js community.

### 1. Find out whether the community accepts tips

Rules: [Identifying the contract](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#identifying-the-contract) and [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip).

```js
// The tipping challenge is the first challenge that has the key, whatever its value.
const hasTokenList = (challenge) => challenge.publicOptions != null && "tipping/v1/tokens" in challenge.publicOptions;

// Returns undefined when the community accepts no tips.
function getTippingConfig(community) {
  const challengeIndex = (community.challenges ?? []).findIndex(hasTokenList);
  if (challengeIndex === -1) return undefined;
  const { publicOptions } = community.challenges[challengeIndex];
  try {
    const tokens = JSON.parse(publicOptions["tipping/v1/tokens"]);
    // A list you cannot read costs the tip button, never the community. A later challenge is never read.
    if (!Array.isArray(tokens)) return undefined;
    const minConfirmations = parseMinConfirmations(publicOptions["tipping/v1/minConfirmations"], tokens);
    if (minConfirmations === undefined) return undefined;
    return { challengeIndex, tokens, minConfirmations };
  } catch {
    return undefined;
  }
}

// Chain ID to the confirmations a claimed transaction needs there. A chain ID that is missing needs 1.
// Returns undefined when the option is present and not valid: the community accepts no tips then.
function parseMinConfirmations(raw, tokens) {
  if (raw === undefined) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  for (const [key, value] of Object.entries(parsed)) {
    const isChainIdOfTheList = /^[1-9][0-9]*$/.test(key) && tokens.some((token) => String(token.chainId) === key);
    if (!isChainIdOfTheList || !Number.isInteger(value) || value < 1) return undefined;
  }
  return parsed;
}
```

Never look at which package produced the options. The record does not say, and you do not need it. This package refuses to save a list that breaks the [token list](#the-token-list) rules, but another implementation may not. What a client checks in the list it reads is in [The token list](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#the-token-list), and the rules `parseMinConfirmations` applies are in [Confirmations](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#confirmations).

### 2. Pick the recipient's wallet, and verify it before sending money

Rules: [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip), "Choosing the recipient's wallet", and [BSIP-22](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-22.md#verification) for the wallet proof.

The community verifies the recipient's wallet proof, but only after the money has moved. Verify it yourself first, with the [wallet proof](#wallet-proofs) rules. For example with viem:

```js
import { verifyMessage } from "viem";

// Half the secp256k1 curve order: s must not be above it.
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

// The exact string the wallet signs. The wallet address goes in lowercase.
const getWalletMessageToSign = (authorKeyAddress, walletAddress, timestamp) =>
  `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${authorKeyAddress}","walletAddress":"${walletAddress.toLowerCase()}","timestamp":${timestamp}}`;

// Returns "valid", "invalid" or "unknown". Only "valid" is a wallet you may send to.
// authorKeyAddress is the key address of the signature.publicKey that signed the comment.
async function verifyWalletEntry(entry, authorKeyAddress, nowSeconds = Math.floor(Date.now() / 1000)) {
  const proof = entry?.signature;
  if (typeof entry?.address !== "string" || !Number.isInteger(entry.timestamp)) return "invalid";
  if (typeof proof?.signature !== "string" || typeof proof.type !== "string") return "invalid";
  if (proof.type !== "eip191") return "unknown";

  if (!/^0x[0-9a-fA-F]{40}$/.test(entry.address)) return "invalid";
  if (entry.timestamp < 0 || entry.timestamp > nowSeconds + 300) return "invalid";

  // viem accepts a v of 0 or 1 and a high s. The rules do not, so check both before recovering.
  if (!/^0x[0-9a-fA-F]{130}$/.test(proof.signature)) return "invalid";
  const v = parseInt(proof.signature.slice(130, 132), 16);
  const s = BigInt(`0x${proof.signature.slice(66, 130)}`);
  if ((v !== 27 && v !== 28) || s === 0n || s > HALF_ORDER) return "invalid";

  try {
    const signedByWallet = await verifyMessage({
      address: entry.address,
      message: getWalletMessageToSign(authorKeyAddress, entry.address, entry.timestamp),
      signature: proof.signature
    });
    return signedByWallet ? "valid" : "invalid";
  } catch {
    return "invalid";
  }
}
```

`authorKeyAddress` is the `12D3KooW…` key address of the comment's `signature.publicKey`, as [BSIP-10](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-10.md#key-addresses) derives it. Do not pass `author.address` or `author.name`. Verify the comment's own signature first: a wallet entry says nothing in a comment whose signature is not valid.

The user's own entry is made the same way. The wallet signs that string as a personal message, and the client stores the result:

```js
const timestamp = Math.floor(Date.now() / 1000);
const signature = await walletClient.signMessage({
  message: getWalletMessageToSign(userKeyAddress, walletClient.account.address, timestamp)
});
const entry = { address: walletClient.account.address, timestamp, signature: { signature, type: "eip191" } };
```

viem signs with a `v` of 27 or 28 and a low `s`. A signer that returns a `v` of 0 or 1 needs 27 added before the signature is stored.

Which of the author's valid entries to pay:

```js
// validEntries: the tipped author's author.wallets entries that verifyWalletEntry found "valid", as { key: entry }.
// userAddresses: the addresses of the user's own valid entries. token: the token entry being tipped in.
// Returns the address to tip, or undefined when no tip can be offered in this token.
function pickRecipientAddress(validEntries, userAddresses, token) {
  const leftOut = new Set([...userAddresses, ...Object.keys(token.fees ?? {})].map((address) => address.toLowerCase()));
  const keys = Object.keys(validEntries)
    .filter((key) => !leftOut.has(validEntries[key].address.toLowerCase()))
    .sort();
  const key = keys.includes("eth") ? "eth" : keys[0];
  return key === undefined ? undefined : validEntries[key].address;
}
```

When it returns `undefined`, no wallet of the recipient qualifies for that token. What a client does then is in [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip).

### 3. Send the payment

Rules: [Paying](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#paying).

The fees a tip owes, with integers only. A float can round to one unit less than the community requires, and then the tip is not shown:

```js
// The fees a tip of `amount` (a bigint, in the token's smallest unit) owes under one token entry, one
// per recipient. Each is computed from the tip alone. `feeToken` is the ERC-20 the fee is paid in, and
// undefined means the chain's native coin.
function getOwedFees(token, amount) {
  return Object.entries(token.fees ?? {}).map(([recipient, fee]) => {
    if (fee.amount !== undefined) {
      // A flat fee on an erc721 entry is paid in fee.token, or in the native coin when it names none.
      return { recipient, amount: BigInt(fee.amount), feeToken: token.type === "erc721" ? fee.token : token.address };
    }
    const [whole, fraction = ""] = fee.percent.split(".");
    const scaled = BigInt(whole + fraction.padEnd(4, "0")); // "2.5" becomes 25000
    // Rounds down, as the community does. Paid in the tipped token: token.address is undefined for native.
    return { recipient, amount: (amount * scaled) / 1_000_000n, feeToken: token.address };
  });
}
```

Each amount is the least the community accepts. `feeToken` says how a fee is paid: an ERC-20 when it is set, the native coin when it is `undefined`. What a client does with an amount of `0n`, and with a tip below the entry's `minAmount`, is in [Paying](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#paying).

Every transaction ends with the [parent binding](#the-parent-binding), built from the `cid` of the comment being tipped. A wallet's own send screen will not add it, so the client builds and sends the transaction itself, from the wallet it holds for the user:

```js
import { concatHex, encodeFunctionData, erc20Abi, keccak256, stringToHex } from "viem";

// parentCid is the string exactly as it will appear in the reply's parentCid
const suffix = concatHex([
  "0xa1616da167", stringToHex("bso-tip"), "0x5820", keccak256(stringToHex(parentCid)),
  "0x002e02", `0x${"8021".repeat(8)}`
]);

// native coin: the suffix is the data
await walletClient.sendTransaction({ to: recipient, value: amount, data: suffix });

// ERC-20: the transfer calldata, then the suffix
await walletClient.sendTransaction({
  to: tokenAddress,
  data: concatHex([encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [recipient, amount] }), suffix])
});
```

The [parent binding](#the-parent-binding) section has a test vector for these 65 bytes. An ERC-20 fee to the zero address is sent the same way as the ERC-20 transfer above, with the calldata of `burn(uint256)` in place of `transfer`. A fee in the native coin to the zero address is the native send above.

The claim lists every fee the tip owes:

```js
// fees: what getOwedFees returned. feeTxHashOf: from a fee's recipient to the hash of the transaction
// the client sent that fee in. A tip that owes no fee carries no feeTxHashes.
function buildTipClaim(chainId, txHash, fees, feeTxHashOf) {
  if (fees.length === 0) return { chainId, txHash };
  return { chainId, txHash, feeTxHashes: Object.fromEntries(fees.map((fee) => [fee.recipient, feeTxHashOf[fee.recipient]])) };
}
```

### 4. Wait, then publish

Rules: [Publishing the claim](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#publishing-the-claim).

```js
// config is what getTippingConfig returned, and claim what buildTipClaim returned. Every transaction needs
// the same number.
const confirmations = config.minConfirmations[String(chainId)] ?? 1;
// timeout: 0 waits without a limit. viem gives up after 3 minutes by default, which a community that asks
// for many confirmations outlasts, and the payment has already been sent by then.
for (const hash of new Set([claim.txHash, ...Object.values(claim.feeTxHashes ?? {})])) {
  await publicClient.waitForTransactionReceipt({ hash, confirmations, timeout: 0 });
}
```

`timeout: 0` matters: viem gives up after 3 minutes by default, and the payment has already been sent by then. A client that would sooner set a limit keeps the hashes when the wait times out and lets the user resume it.

Then publish the reply with the claim as a pre-answer, keyed by the tipping challenge's index:

```js
const { challengeIndex } = config;

const reply = await pkc.createComment({
  communityAddress,
  parentCid: tippedComment.cid,
  postCid: tippedComment.postCid,
  content: "great post",
  challengeRequest: {
    challengeAnswers: { [String(challengeIndex)]: JSON.stringify(claim) }
  }
});
```

**What this package answers, and what to do about it.** The rejection reaches the client in the `challengeErrors` of the challenge verification, under the tipping challenge's index. The texts are this package's and are not part of the contract.

| The message says | What to do |
|---|---|
| A transaction "is not mined yet", or "has N of the M confirmations" | Wait, then publish the same signed publication again, with the same pre-answer. The community counts with its own RPC, which can be a block behind yours. This package also answers "is not mined yet" for a transaction that was dropped, or replaced at the same nonce to speed it up. Waiting does not help then: the replacement has another hash, so publish again with a claim that names the hash that was mined |
| A transaction "is held for another publication" | The first publication that claimed it can still land. Publish again later. The message gives a time when this node knows one |
| A transaction "has already been used for a tip" | Final. The first publication landed |
| "feeTxHashes has no key for that recipient" | Add the recipient named in the message to `feeTxHashes`, and publish again |
| The tip "owes a fee of …" | The fee is missing or too small in the transaction the claim gives for it. Only that transaction is read. If the fee was already paid in another transaction, name that one in `feeTxHashes` and publish again, and do not pay twice. Otherwise send it, in a new transaction that ends with the same suffix, and name that one |
| "A tip cannot be paid to a fee's recipient", or the tip is "too small" or "below this community's minimum" | Final for that payment. A client that follows [Offering a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#offering-a-tip) and [Paying](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#paying) sends none of the three. `pickRecipientAddress` covers the first. The other two are comparisons the client makes before it pays, with `getOwedFees` and the entry's `minAmount` |

A community rejects a publication whose `timestamp` is more than five minutes from its clock, so the same signed publication can be sent again for five minutes at most, and for less when the community's clock is ahead of the client's. When the community rejects the timestamp, the client signs a new reply, just before publishing it, and sends the same claim.

**How long this package holds a transaction.** A transaction is held for the publication that first claimed it, and that publication can always claim it again.

- The hold lasts while the community has that publication's challenge exchange open. A reply that failed another challenge has no open exchange, and its transaction is free at once.
- A reply that was asked a challenge and never answered keeps its exchange open until pkc-js gives up on it, 10 minutes today.
- A node whose pkc-js does not report its open exchanges holds the transaction for 15 minutes from the claim instead.
- A transaction whose first publication did land is never released.

### 5. Read a tip record

Rules: [Displaying a tip](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#displaying-a-tip), [Verifying a tip against the chain](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#verifying-a-tip-against-the-chain) and [Totals and counts](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#totals-and-counts). What a client may show, and what it may call verified, is decided there.

Where pkc-js puts the record:

- **Read it from the comment update:** `comment.raw.commentUpdate?.tip`. `raw.commentUpdate` is missing until the first update arrives, and a missing update means no tip. A comment loaded from a page carries `raw` too.
- **Do not read `comment.tip`.** pkc-js copies unknown fields of the signed comment onto the `Comment` instance as well, so when the comment update has no `tip`, `comment.tip` is whatever the author signed. The challenge [rejects a comment that carries `tip`](#a-comment-cannot-carry-tip), but it never saw comments published before it was configured. Only the comment update is written by the community.
- The claim is not stored with the reply, so there is nothing else to read a tip from.

The wallet check of BSIP-24 needs no network: it uses `verifyWalletEntry` from step 2 on the `author.wallets` of the reply and of the parent comment.

## Installation

The challenge runs on the community node. The node needs pkc-js 0.0.171 or later, which shows the challenge the community when its settings are checked, and Node.js 22.19 or later, which is what pkc-js requires. The package is ESM-only. Install it in one of the ways below. Each one sets the challenge up with the [default setup](#the-default-setup), and [Configuration](#configuration) describes every option.

### The default setup

The contract names no token and no fee recipient. This package suggests a default, on Ethereum mainnet only:

| Token | `minAmount` | Default fee | Fee's recipient |
|---|---|---|---|
| Native ETH | 0.0001 ETH (`"100000000000000"`) | 2.5% | `0x44b3E486B9C9BeeA3898F11a67928BaD07E56ebc`, the [fee forwarder](https://github.com/bitsocialnet/fee-forwarder) in front of the Bitsocial fee Safe |
| `$BSO` (`0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A`) | 1 BSO (`"1000000000000000000"`) | 2.5% | `0x0000000000000000000000000000000000000000`: the fee is burned with `burn(uint256)`, which lowers the supply |

- **It has to be written into the settings.** pkc-js publishes only the options an owner set, so a challenge added with no options publishes no token list and accepts no tips. The package cannot fill the default in when the challenge runs.
- **The package exports it** as `defaultOptions` (the token list, as the JSON text the option takes) and `defaultPublicOptions` (the options to publish).
- **Your own fee is not in it**, because the package cannot know your address. The commands below add it as the second fee of each entry, at 2.5%. Replace `0xYOUR_ADDRESS` with your address, or remove that member to take no fee. An entry has at most two fees.
- **Do not use the wallet you want to be tipped at as `0xYOUR_ADDRESS`.** [A tip paid to a fee's recipient is rejected](#fees), so the wallet that receives your fee cannot be tipped in that token. Use a second wallet for one of the two.
- **The minimums are low on purpose.** They keep out zero-amount and dust tips. Raise them to set a real floor.
- **Set your own `rpcUrls`** for chain ID 1. The built-in endpoint is shared and rate-limited.

None of these numbers is part of `tipping/v1`. An owner can change any of them.

### With bitsocial-cli

```bash
bitsocial challenge install @bitsocial/tipping-challenge
```

If the daemon was started with a custom `--pkcOptions.dataPath`, pass the same `--pkcOptions.dataPath` to `bitsocial challenge install`. Otherwise the package lands in the default data path, where the daemon does not look.

The token list is a JSON string, which is awkward to pass as a command line flag, so put the edit in a file:

```json
{
  "settings": {
    "challenges": [
      {
        "name": "@bitsocial/tipping-challenge",
        "options": {
          "tipping/v1/tokens": "[{\"chainId\":1,\"type\":\"native\",\"minAmount\":\"100000000000000\",\"fees\":{\"0x44b3E486B9C9BeeA3898F11a67928BaD07E56ebc\":{\"percent\":\"2.5\"},\"0xYOUR_ADDRESS\":{\"percent\":\"2.5\"}}},{\"chainId\":1,\"type\":\"erc20\",\"address\":\"0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A\",\"minAmount\":\"1000000000000000000\",\"fees\":{\"0x0000000000000000000000000000000000000000\":{\"percent\":\"2.5\"},\"0xYOUR_ADDRESS\":{\"percent\":\"2.5\"}}}]",
          "rpcUrls": "{\"1\":\"https://your-eth-node.example\"}"
        },
        "publicOptions": ["tipping/v1/tokens", "tipping/v1/minConfirmations"]
      }
    ]
  }
}
```

This is the [default setup](#the-default-setup) with your own fee added. Replace `0xYOUR_ADDRESS`, in both places, and the RPC URL before running:

```bash
bitsocial community edit your-community.bso --jsonFile tipping.json
```

The edit is refused while `0xYOUR_ADDRESS` is still in the file, since it is not an address. The RPC URL is not checked when the settings are saved: while `https://your-eth-node.example` is still in the file the edit is accepted and every tip is then rejected, because the node cannot reach that endpoint. Replace it with your endpoint, or delete the `rpcUrls` line, and the comma that ends the line before it, to use the [built-in public RPC](#configuration).

The CLI merges the file into the community's current settings, so other settings are kept. Arrays are the exception: `--jsonFile` replaces the whole `settings.challenges` array, so list the community's other challenges in the file too.

### With pkc-js over RPC

Install the challenge on the machine that runs the RPC server, with the daemon's `--pkcOptions.dataPath` if it has one:

```bash
bitsocial challenge install @bitsocial/tipping-challenge
```

The RPC client then sets the challenge by name. It does not install or register the package itself:

```ts
import PKC from "@pkcprotocol/pkc-js";

const pkc = await PKC({ pkcRpcClientsOptions: ["ws://localhost:9138"] });
// pkc-js has no default error listener. Without one, an emitted error crashes the process.
pkc.on("error", (error) => console.error(error));
const community = await pkc.createCommunity({ address: "your-community.bso" });

// The default setup: native ETH with its fee to the fee forwarder, and $BSO with its fee burned.
const OWNER = "0xYOUR_ADDRESS"; // receives your own fee. Not the wallet you want to be tipped at.
const ownerFee = { [OWNER]: { percent: "2.5" } };

const tipping = {
  name: "@bitsocial/tipping-challenge",
  options: {
    "tipping/v1/tokens": JSON.stringify([
      {
        chainId: 1,
        type: "native",
        minAmount: "100000000000000",
        fees: { "0x44b3E486B9C9BeeA3898F11a67928BaD07E56ebc": { percent: "2.5" }, ...ownerFee }
      },
      {
        chainId: 1,
        type: "erc20",
        address: "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A",
        minAmount: "1000000000000000000",
        fees: { "0x0000000000000000000000000000000000000000": { percent: "2.5" }, ...ownerFee }
      }
    ]),
    rpcUrls: JSON.stringify({ "1": "https://your-eth-node.example" })
  },
  publicOptions: ["tipping/v1/tokens", "tipping/v1/minConfirmations"]
};

// Keep the other challenges. Drop an earlier tipping entry so that running this twice does not add it twice.
const others = (community.settings?.challenges ?? []).filter((challenge) => challenge.name !== tipping.name);

await community.edit({
  settings: {
    ...community.settings,
    challenges: [...others, tipping]
  }
});
```

`community.edit` replaces the whole `settings` object, not only `settings.challenges`. An edit that passes `settings: { challenges: [tipping] }` removes the community's other challenges and its other settings, such as `settings.pages`. That is why the example spreads the current settings and adds to the current challenges.

### With pkc-js, without RPC

A node that runs pkc-js in its own process installs the package from npm and registers it before it starts the community:

```bash
npm install @bitsocial/tipping-challenge
```

```ts
import PKC from "@pkcprotocol/pkc-js";
import tippingChallenge from "@bitsocial/tipping-challenge";

PKC.challenges["@bitsocial/tipping-challenge"] = tippingChallenge;
```

Then call `community.edit` as in the RPC example above, keeping the current settings and challenges the same way. Here the package is installed where the code runs, so the default setup can be taken from its exports and not typed out:

```ts
import { defaultOptions, defaultPublicOptions } from "@bitsocial/tipping-challenge";

const OWNER = "0xYOUR_ADDRESS"; // receives your own fee. Not the wallet you want to be tipped at.

// Your own fee, as the second fee of each default entry.
const defaultTokens = JSON.parse(defaultOptions["tipping/v1/tokens"]) as { fees?: Record<string, unknown> }[];
const tokens = defaultTokens.map((token) => ({
  ...token,
  fees: { ...token.fees, [OWNER]: { percent: "2.5" } }
}));

const tipping = {
  name: "@bitsocial/tipping-challenge",
  options: {
    ...defaultOptions,
    "tipping/v1/tokens": JSON.stringify(tokens),
    rpcUrls: JSON.stringify({ "1": "https://your-eth-node.example" })
  },
  publicOptions: defaultPublicOptions
};
```

To take no fee of your own, pass `defaultOptions` as they are.

### From a clone

Run `npm install` and `npm run build`, then follow [With pkc-js, without RPC](#with-pkc-js-without-rpc), importing from `dist/index.js` in place of `@bitsocial/tipping-challenge`. Do both parts: registering the default export does not set the challenge on a community, the `community.edit` call does.

## Configuration

Add the challenge to the community's `settings.challenges`. Option values are strings, so the token list is passed as a JSON string:

```js
{
  name: "@bitsocial/tipping-challenge",
  options: {
    "tipping/v1/tokens": JSON.stringify([
      { chainId: 1, type: "native", minAmount: "1000000000000000" },
      {
        chainId: 1,
        type: "erc20",
        address: "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A",
        minAmount: "1000000000000000000",
        // 2.5% to the address that receives the community's fee, and 2.5% burned
        fees: { "0x…": { percent: "2.5" }, "0x0000000000000000000000000000000000000000": { percent: "2.5" } }
      }
    ]),
    "tipping/v1/minConfirmations": JSON.stringify({ "1": 2 }),
    rpcUrls: JSON.stringify({ "1": "https://your-eth-node.example" })
  },
  publicOptions: ["tipping/v1/tokens", "tipping/v1/minConfirmations"]
}
```

| Option | Required | Public | Meaning |
|---|---|---|---|
| `tipping/v1/tokens` | yes | must be | The token list, with each token's fees and their recipients |
| `tipping/v1/minConfirmations` | no | must be, when set | The [confirmations](#confirmations) a transaction needs, per chain ID |
| `rpcUrls` | for chain IDs with no built-in RPC | must not be | JSON-RPC endpoints the node reads transactions from |

List `tipping/v1/minConfirmations` in `publicOptions` from the start, also while it is not set, as the default setup does. pkc-js publishes only the options that have a value, so nothing is published for it until you set one, and the edit that sets one is then not refused for leaving it private.

`rpcUrls` is a JSON object keyed by chain ID. JSON keys are strings, so the chain ID is written as a string key. Each value is a comma-separated list of URLs, tried in the order listed: the next one is used only when a request to the one before it fails. A URL is `http:`, `https:`, `ws:` or `wss:`, and the schemes can be mixed in one list:

```json
{ "1": "https://a.example,wss://b.example", "8453": "https://c.example" }
```

A WebSocket connection that drops is reopened every 10 seconds until the endpoint answers again, so an outage does not need a node restart.

A plain comma-separated list of URLs is also accepted, but only when every token entry uses the same single chain ID.

Every endpoint must report the chain ID it is listed under. The node checks this before it verifies a tip and rejects the tip if the RPC is on another chain. With several URLs for one chain ID the node cannot tell which one answered, so list only endpoints for that chain.

Chain IDs with a built-in public RPC: 1 (Ethereum), 10 (OP Mainnet), 56 (BNB Smart Chain), 100 (Gnosis), 137 (Polygon), 250 (Fantom), 324 (ZKsync Era), 8453 (Base), 42161 (Arbitrum One), 42220 (Celo), 43114 (Avalanche), 59144 (Linea), 81457 (Blast), 534352 (Scroll). Those endpoints are shared and rate-limited, so setting your own is recommended.

**Do not set `exclude` on this challenge.** pkc-js does not run a challenge for an author that one of its `exclude` items matches. Here that would accept the author's reply with no verification and no `tip` in its comment update, after the payment was made. The challenge never prompts anyone, so there is nothing to excuse an author from.

**`pendingApproval` on this challenge holds every comment, not only tip replies.** pkc-js sends a publication to pending approval when a challenge that has `pendingApproval` set succeeds, and the tipping challenge succeeds for every post and reply that carries no tip claim, except one that [carries its own `tip` field](#a-comment-cannot-carry-tip), which it rejects. So the flag holds every comment the community accepts until a moderator approves it. "Hold tip replies only" cannot be configured today. With the flag set:

- a reply with a valid tip is held, and its tip shows once a moderator approves it;
- a reply with a bad claim is rejected, not held;
- a held reply uses its transaction: a second reply that claims it is rejected. It stays used after a disapproval for as long as the community stores the reply, and is free again once pkc-js deletes it. pkc-js deletes a reply at once when the moderation says only `approved: false`, and after `settings.purgeDisapprovedCommentsOlderThan` when it says more, such as a reason.

**Do not name this challenge in the `exclude` of another challenge.** An `exclude` item with `challenges: [<index>]` excuses an author from a challenge when the challenges it names have succeeded. The tipping challenge succeeds for every publication that carries no tip claim, except a comment that [carries its own `tip` field](#a-comment-cannot-carry-tip), so `exclude: [{ challenges: [<tipping index>] }]` on a captcha, meant as "tippers skip the captcha", excuses everyone who does not tip, and the captcha stops running. The index is the challenge's place in `settings.challenges`, so the check runs again when an edit reorders the list.

**Set the challenge once.** A client sends its tip claim to one challenge only: which one is in [Identifying the contract](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-24.md#identifying-the-contract). A second tipping challenge never receives a claim, so its tokens, fees and minimums would be published and never applied. Everything an owner may want to vary is per token or per chain ID inside one challenge. BSIP-24 only says a community should not configure more than one. This package refuses it, and recognises the other entry by its `tipping/v1/tokens` option, whatever package it names.

Settings are checked when they are saved. The edit is rejected when:

- `exclude` is set on the challenge;
- another challenge has an `exclude` item whose `challenges` lists this challenge's index;
- another entry of `settings.challenges` also sets `tipping/v1/tokens`;
- the community has `features.pseudonymityMode` set, or the edit sets it: see [Communities that hide authors](#known-gaps);
- `tipping/v1/tokens` is not in `publicOptions`, or the list is malformed;
- a token entry has a percentage fee and no `minAmount`, or a `minAmount` on which one of its percentage fees comes to 0;
- `tipping/v1/minConfirmations` is an empty string, is set and is not in `publicOptions`, is not a JSON object, names a chain ID no token uses, or has a value that is not a positive integer;
- `rpcUrls` is in `publicOptions` (RPC URLs often embed an API key), is malformed, has an entry that is not an `http:`, `https:`, `ws:` or `wss:` URL, has a key that is not a chain ID or that no token uses, is a plain list while the tokens span several chain IDs, or is missing for a chain ID with no built-in RPC.

### Moderation

A tip reply is an ordinary comment. Pending approval, removal and the mod log apply to it like any other. The `pendingApproval` flag on this challenge holds every comment the challenge applied to, not only tip replies.

### State

The challenge remembers which transactions have backed a tip, per community and chain ID, in the node's pkc-js storage (`tipping_challenge_v1_used_tx`). Deleting that storage lets old transactions be claimed again.

### Logs

The challenge logs through the logger pkc-js passes into each call, which pkc-js tags with the community's `publicKey`, the publication's `signature` and the challenge's `challengeIndex`. The lines land in the node's log buffer, so an owner can call `getLogs` (or `pkc.getLogs`) with a publication's signature to see why that one was rejected.

- A rejected tip logs its reason. When the reason the author receives quotes something the challenge did not write or check (a key of the claim, an `author.wallets` entry, a settings value), the log gets a fixed line instead, such as `Invalid tip claim.`. Failures on the node's side (unreadable settings, an RPC that fails or reports the wrong chain ID) are logged at `error` level, an author's mistakes at the default level.
- A verified tip logs its chain ID, transaction hash and amount (or token ID) at `trace` level.
- A publication that carries no claim logs nothing, unless it is a comment that [carries its own `tip` field](#a-comment-cannot-carry-tip), which is rejected and logged.

Every client of the node's RPC server can read that buffer, so no line carries publication content, the claim as sent, or the challenge's options. RPC errors keep only their first line, since a full error can embed the RPC URL.

## Development

For development with pkc-js 0.0.194, use Node 22.23.5+ on 22.x, 24.22.3+ on 24.x, or 26.15.1+ on 26.x.

```bash
npm install
npm run typecheck
npm test
npm run test:e2e
npm run build
```

`npm test` runs the unit tests against a fake chain served through a real viem client.

`npm run test:e2e` runs the challenge end to end: a real pkc-js community on a local [kubo](https://github.com/ipfs/kubo) node verifies tips paid on a local [anvil](https://getfoundry.sh/anvil/overview) chain, and the test plays the client with the snippets from this README. Both programs are installed by `npm install` and started and stopped by the test run. Neither suite uses the network or real funds.

## License

GPL-3.0-or-later
