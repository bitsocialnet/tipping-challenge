// The default tipping/v1 settings this package suggests: which tokens a community accepts and what fee
// each tip owes. None of it is part of the tipping/v1 contract, which names no token and no recipient.
// pkc-js publishes only the options an owner actually set, so a challenge added with no options publishes
// no token list, and the default cannot be filled in when the challenge runs. It has to be written into
// the community's settings when the challenge is set up, which is what these exports are for.
//
// Ethereum mainnet only. Both addresses were checked against the chain: the forwarder has code and its
// RECIPIENT is the fee Safe, and the token reports the symbol BSO with 18 decimals.

import { TIPPING_V1_MIN_CONFIRMATIONS_OPTION, TIPPING_V1_TOKENS_OPTION, type TipToken } from "./contract.js";

// The contract that accepts the default fees in front of the fee Safe (bitsocialnet/fee-forwarder). A
// native fee carries the parent binding as data, and a Safe rejects a send that carries data, so the fee
// is paid here and anyone can forward the balance to the Safe.
const FEE_FORWARDER = "0x44b3E486B9C9BeeA3898F11a67928BaD07E56ebc";

// Bitsocial's $BSO on Ethereum mainnet. Its burn(uint256) emits a Transfer to the zero address and lowers
// the total supply.
const BSO = "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// One rate for every token. The minimums are low on purpose: they keep out zero-amount and dust tips
// and leave the real floor to the owner. A fee of 2.5% on either minimum is a whole number of units.
const defaultTokens: TipToken[] = [
  // 0.0001 ETH. The fee goes to the forwarder.
  { chainId: 1, type: "native", minAmount: "100000000000000", fees: { [FEE_FORWARDER]: { percent: "2.5" } } },
  // 1 BSO. The fee is burned.
  { chainId: 1, type: "erc20", address: BSO, minAmount: "1000000000000000000", fees: { [ZERO_ADDRESS]: { percent: "2.5" } } }
];

// The options of the default setup, as pkc-js takes them: option values are strings, so the token list
// is JSON text. An owner adds their own fee to each entry, and their RPC URLs, before saving.
// Not annotated as a Record: the type keeps the key, so defaultOptions["tipping/v1/tokens"] is a string
// and not `string | undefined` for a caller that compiles with noUncheckedIndexedAccess.
export const defaultOptions = {
  [TIPPING_V1_TOKENS_OPTION]: JSON.stringify(defaultTokens)
} satisfies Record<string, string>;

// The options a client has to be able to read. The default setup sets no tipping/v1/minConfirmations, and
// pkc-js publishes only the options that are set, so listing it publishes nothing until an owner sets it.
// It is listed so that the edit that sets it is not refused for leaving it private.
export const defaultPublicOptions: string[] = [TIPPING_V1_TOKENS_OPTION, TIPPING_V1_MIN_CONFIRMATIONS_OPTION];
