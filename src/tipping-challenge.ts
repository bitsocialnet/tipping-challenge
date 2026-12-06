import { getAddress, type Address, type PublicClient } from "viem";
import type {
  ChallengeFileInput,
  ChallengeInput,
  ChallengeLog,
  ChallengeResultInput,
  CommunityChallengeSetting,
  GetChallengeArgsInput,
  LocalCommunity,
  ValidateChallengeSettingsArgsInput
} from "./types.js";
import {
  DEFAULT_MIN_CONFIRMATIONS,
  getKeyAddressFromPublicKey,
  getRequiredFees,
  hasParentBinding,
  parseMinConfirmations,
  parseTipClaimAnswer,
  parseTipTokens,
  TIPPING_V1_CONTRACT,
  TIPPING_V1_MIN_CONFIRMATIONS_OPTION,
  TIPPING_V1_TOKENS_OPTION,
  type TipClaim,
  type TipToken,
  type VerifiedTip,
  type VerifiedTipFee
} from "./contract.js";
import {
  ChainIdMismatchError,
  countConfirmations,
  getChainFromId,
  getConfirmedChainClient,
  getRpcUrlsForChain,
  parseRpcUrls,
  RPC_URL_PROTOCOLS,
  readTransaction,
  rpcUrlsRequiredMessage,
  type MinedTransaction,
  type TokenTransfer
} from "./chain.js";
import { verifyWalletProof, type AuthorWallet } from "./wallet-proof.js";

const description =
  "Verifies tips attached to replies. A reply that claims a tip must point at a real transfer from the author's wallet to the wallet of the author being replied to. Replies without a tip are not affected.";

const type: ChallengeInput["type"] = "text/plain";

const optionInputs: NonNullable<ChallengeFileInput["optionInputs"]> = [
  {
    option: TIPPING_V1_TOKENS_OPTION,
    label: "Tokens",
    default: "",
    description:
      "JSON array of the tokens accepted as tips. Each entry has chainId (the numeric chain ID, e.g. 1 for Ethereum mainnet), type (native, erc20 or erc721), address (not for native), and optionally minAmount and fees. fees is an object from the address of a fee's recipient to its fee, a percent or a flat amount, with at most two recipients. An entry with a percentage fee needs a minAmount. Amounts are strings in the token's smallest unit. Must be listed in publicOptions so clients can offer the right tokens. The key names the tipping/v1 contract rather than this package.",
    placeholder:
      '[{"chainId":1,"type":"native"},{"chainId":1,"type":"erc20","address":"0x...","minAmount":"1000000","fees":{"0x...":{"percent":"2.5"}}}]',
    required: true
  },
  {
    option: TIPPING_V1_MIN_CONFIRMATIONS_OPTION,
    label: "Minimum confirmations",
    default: "",
    description:
      'JSON object mapping a chain ID to the number of confirmations a tip transaction and each fee transaction need on that chain, e.g. {"1":2,"137":64}. A transaction has 1 confirmation once it is in a block. A chain ID left out needs 1. Must be listed in publicOptions when set, so clients know how long to wait before publishing.',
    placeholder: '{"1":2}'
  },
  {
    // Not namespaced: the tipping/v1 namespace covers what a publishing client has to read, and no client
    // reads this. Only the community node talks to these endpoints.
    option: "rpcUrls",
    label: "RPC URLs",
    default: "",
    description:
      'JSON object mapping a chain ID to comma-separated JSON-RPC URLs (http, https, ws or wss), e.g. {"1":"https://a,https://b","8453":"https://c"}. A plain comma-separated list is also accepted when every token is on the same chain ID. Optional for a chain ID with a built-in RPC, required otherwise. Recommended even when optional: the built-in RPC is shared and rate-limited. Each endpoint must report the chain ID it is listed under.',
    placeholder: '{"1":"https://eth.llamarpc.com,https://rpc.ankr.com/eth"}'
  }
];

interface ParsedSettings {
  tokens: TipToken[];
  // only the chain IDs the option names
  minConfirmations: Map<number, number>;
  rpcUrls: string | undefined;
}

// The parse shared by validateChallengeSettings and getChallenge, so settings accepted at edit time
// cannot be read differently at challenge time.
const parseSettings = (challengeSettings: CommunityChallengeSetting | undefined): ParsedSettings => {
  const options = challengeSettings?.options ?? {};
  const tokens = parseTipTokens(options[TIPPING_V1_TOKENS_OPTION]);
  const minConfirmations = parseMinConfirmations(options[TIPPING_V1_MIN_CONFIRMATIONS_OPTION], tokens);
  const rpcUrls = options["rpcUrls"];
  parseRpcUrls(rpcUrls);
  return { tokens, minConfirmations, rpcUrls };
};

// Sync and no network, per pkc-js docs/protocol/challenge-authoring.md: it runs on every community start.
// Takes the log pkc-js passes but writes nothing to it: a throw already reaches the owner as the edit's error.
// pkc-js runs it on every create and edit, with the community as that edit leaves it, so the checks on
// the community hold whichever of the two settings an edit changes.
const validateChallengeSettings = ({
  challengeSettings,
  challengeIndex,
  community
}: Pick<ValidateChallengeSettingsArgsInput, "community" | "log" | "challengeIndex"> & {
  challengeSettings: CommunityChallengeSetting;
}): void => {
  const publicOptions = challengeSettings.publicOptions ?? [];

  // The checks on the community's other challenges. `challengeIndex` is this challenge's place in
  // settings.challenges, which is also the number another challenge's exclude names it by.
  (community.settings?.challenges ?? []).forEach((other, otherIndex) => {
    if (otherIndex === challengeIndex) return;

    // A client sends its claim under the index of the first challenge that publishes the token list, so
    // a second tipping challenge never receives one: its tokens, fees and minimums would be published
    // and never applied. Recognised by the option that identifies the contract, not by this package's
    // name, so another implementation of tipping/v1 on the same community is caught too. Both entries
    // are validated, so the message names both and reads the same from either.
    if (other.options?.[TIPPING_V1_TOKENS_OPTION] !== undefined) {
      const [first, second] = [challengeIndex, otherIndex].sort((a, b) => a - b);
      throw new Error(
        `settings.challenges[${first}] and settings.challenges[${second}] are both tipping challenges: each sets ${TIPPING_V1_TOKENS_OPTION}. A community can have one only, since a client sends its tip claim to the first and the second would never receive one. Remove one of them, and list every token in the other`
      );
    }

    // An exclude item with `challenges` excuses an author from that challenge when the challenges it
    // names have succeeded. This one succeeds for every publication that carries no claim, so such an
    // item would excuse everyone who does not tip, and the other challenge would stop running.
    const naming = (other.exclude ?? []).some((item) => item.challenges?.includes(challengeIndex));
    if (naming) {
      throw new Error(
        `settings.challenges[${otherIndex}] has an exclude item whose challenges lists ${challengeIndex}, the tipping challenge. The tipping challenge succeeds for every publication that carries no tip, so that item would excuse every author who does not tip from challenge ${otherIndex}, and it would stop running. Remove ${challengeIndex} from that exclude item`
      );
    }
  });

  // A community that replaces author identities serves each comment under an alias key, without
  // author.wallets. A tip record names wallets the served comments do not prove, so no client can display
  // it, and the tipper has paid for nothing.
  if (community.features?.pseudonymityMode !== undefined) {
    throw new Error(
      `the tipping challenge cannot be used while features.pseudonymityMode is set ("${community.features.pseudonymityMode}"): the community serves comments without author.wallets, so a tip it accepted could never be displayed. Remove the tipping challenge or unset features.pseudonymityMode`
    );
  }

  // pkc-js does not run a challenge for an author matched by one of its exclude items. Here that means a
  // reply whose tip was already paid is accepted with no verification and no tip in its comment update,
  // and no retry can change it. This challenge never prompts anyone, so there is nothing to be excused from.
  if (challengeSettings.exclude !== undefined) {
    throw new Error(
      "exclude cannot be set on the tipping challenge: an excluded author skips verification, so a tip they paid is never recorded. Remove exclude from this challenge"
    );
  }

  // A client that cannot read the token list cannot offer a tip the community will accept, so
  // publication is required rather than the owner's call.
  if (!publicOptions.includes(TIPPING_V1_TOKENS_OPTION)) {
    throw new Error(
      `${TIPPING_V1_TOKENS_OPTION} must be listed in publicOptions: clients read it to know the community accepts tips and in which tokens`
    );
  }

  // RPC URLs routinely carry a provider API key in the path, the record is public and permanent, and no
  // client needs them.
  if (publicOptions.includes("rpcUrls")) {
    throw new Error(
      "rpcUrls cannot be listed in publicOptions: RPC URLs commonly embed a provider API key, and only the community node uses them"
    );
  }

  // pkc-js publishes a public option whose value is an empty string, and tipping/v1 has a client offer no
  // tip when the option is present and not valid. So an empty value could tell clients the community
  // accepts no tips while this challenge accepts them with the default. Refused when settings are saved
  // only: parseMinConfirmations still reads an empty value saved before this check as the default.
  if (challengeSettings.options?.[TIPPING_V1_MIN_CONFIRMATIONS_OPTION] === "") {
    throw new Error(
      `${TIPPING_V1_MIN_CONFIRMATIONS_OPTION} is empty. Leave the option out to require ${DEFAULT_MIN_CONFIRMATIONS} confirmation, or set it to a JSON object such as {"1":2}`
    );
  }

  const { tokens, minConfirmations, rpcUrls } = parseSettings(challengeSettings);

  // A client that cannot read the number publishes as soon as the transaction is mined and is rejected.
  if (minConfirmations.size > 0 && !publicOptions.includes(TIPPING_V1_MIN_CONFIRMATIONS_OPTION)) {
    throw new Error(
      `${TIPPING_V1_MIN_CONFIRMATIONS_OPTION} must be listed in publicOptions: clients read it to know how long to wait before publishing a tip`
    );
  }

  // A tip for which a fee comes to 0 is rejected, and a percentage of a very small tip rounds down to 0.
  // So an entry whose smallest accepted tip owes a fee of 0 would take payments it can never show.
  // tipping/v1 only recommends a minAmount here. This check requires it, when settings are saved only: a
  // list that predates it is still read, and getChallenge rejects the tips that are too small.
  tokens.forEach((token, index) => {
    const percentFee = Object.values(token.fees ?? {}).find((fee) => "percent" in fee);
    if (!percentFee) return;
    const where = `${TIPPING_V1_TOKENS_OPTION}[${index}]`;
    if (token.minAmount === undefined) {
      throw new Error(
        `${where}.minAmount is required because the entry has a percentage fee: without it a tip can be so small that the fee comes to 0, and such a tip is rejected`
      );
    }
    const zeroFee = getRequiredFees(token, BigInt(token.minAmount)).find((fee) => fee.amount === 0n);
    if (zeroFee) {
      throw new Error(
        `${where}.minAmount is ${token.minAmount}, and the percentage fee to ${zeroFee.recipient} on a tip of that amount comes to 0. Raise minAmount until every percentage fee on it is at least 1`
      );
    }
  });

  const { all, byChainId } = parseRpcUrls(rpcUrls);
  for (const url of [...all, ...[...byChainId.values()].flat()]) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`option rpcUrls contains an entry that is not a valid URL: "${url}"`);
    }
    if (!RPC_URL_PROTOCOLS.includes(parsedUrl.protocol)) {
      throw new Error(`option rpcUrls entry "${url}" must use http:, https:, ws: or wss:, got "${parsedUrl.protocol}"`);
    }
  }

  const chainIds = [...new Set(tokens.map((token) => token.chainId))];
  if (all.length > 0 && chainIds.length > 1) {
    throw new Error(
      `option rpcUrls is a plain list of URLs but the tokens span ${chainIds.length} chain IDs (${chainIds.join(", ")}). ` +
        `Use a JSON object mapping each chain ID to its URLs`
    );
  }
  for (const chainId of byChainId.keys()) {
    if (!chainIds.includes(chainId)) {
      throw new Error(`option rpcUrls names chain ID ${chainId}, which no token uses`);
    }
  }
  for (const chainId of chainIds) {
    if (getRpcUrlsForChain(rpcUrls, chainId).length === 0 && !getChainFromId(chainId)) {
      throw new Error(rpcUrlsRequiredMessage(chainId));
    }
  }
};

const fail = (error: string): ChallengeResultInput => ({ success: false, error });

const sameAddress = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

// --- single use of a transaction, per community -----------------------------------------------------

const USED_TX_CACHE_NAME = "tipping_challenge_v1_used_tx";

// A claim that passed this challenge but whose publication never landed (another challenge rejected it,
// the author gave up) must not burn the transaction forever, and must not make the author wait either:
// they have paid, and they can only publish again as a newly signed publication.
//
// So a transaction is held for the publication that claimed it only while that publication can still
// land, which is while pkc-js has its challenge exchange open. pkc-js keeps the open exchanges in
// community._inFlightPublicationExchanges, keyed by the publication's signature, from the request's
// arrival until the publication is stored or the exchange has failed. The entry outlives this challenge's
// own call, so a claim is never free while its publication is still on its way to the database.
//
// Used when pkc-js does not expose that map: a flat hold counted from the claim, long enough to outlast
// any exchange.
const HOLD_FALLBACK_SECONDS = 15 * 60;

const getInFlightExchanges = (community: LocalCommunity): { has(signature: string): boolean } | undefined => {
  const exchanges = (community as { _inFlightPublicationExchanges?: unknown })._inFlightPublicationExchanges;
  return exchanges instanceof Map ? exchanges : undefined;
};

interface UsedTxRecord {
  // signature.signature of the publication that claimed the transaction
  signature: string;
  claimedAt: number;
}

interface UsedTxStorage {
  getItem(key: string): Promise<unknown>;
  setItem(key: string, value: unknown): Promise<unknown>;
}

// Serializes the check-then-set below. Two replies claiming the same transaction at the same moment
// would otherwise both read "unused" before either wrote.
let claimQueue: Promise<unknown> = Promise.resolve();
const withClaimLock = <T>(run: () => Promise<T>): Promise<T> => {
  const result = claimQueue.then(run, run);
  claimQueue = result.catch(() => undefined);
  return result;
};

const isUsedTxRecord = (value: unknown): value is UsedTxRecord =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as UsedTxRecord).signature === "string" &&
  typeof (value as UsedTxRecord).claimedAt === "number";

// Binds every hash to the publication claiming it, or names the hash that another publication holds:
// "landed" when that publication is in the community, "held" when it can still land. `heldUntil`, in
// seconds, is known only for the fallback hold.
type ClaimConflict = { conflict: string; state: "landed" } | { conflict: string; state: "held"; heldUntil?: number };

const claimTransactions = ({
  community,
  chainId,
  hashes,
  publicationSignature,
  nowSeconds
}: {
  community: LocalCommunity;
  chainId: number;
  hashes: string[];
  publicationSignature: string;
  nowSeconds: number;
}): Promise<ClaimConflict | undefined> =>
  withClaimLock(async () => {
    const storage = (await community._pkc._createStorageLRU({
      cacheName: USED_TX_CACHE_NAME,
      maxItems: Number.MAX_SAFE_INTEGER
    })) as UsedTxStorage;

    // The storage is shared by every community on the node, so the key carries the community. publicKey
    // rather than address: the address can be a name, and a name can change.
    // The chain ID is part of the key: a hash on one chain says nothing about the same hash on another.
    const communityId = community.publicKey ?? community.address;
    const keyOf = (hash: string): string => `${communityId}\n${chainId}\n${hash}`;
    const inFlightExchanges = getInFlightExchanges(community);

    for (const hash of hashes) {
      const record = await storage.getItem(keyOf(hash));
      if (!isUsedTxRecord(record) || record.signature === publicationSignature) continue;

      // Both reads are synchronous, so the claiming publication cannot land between them.
      if (community._dbHandler.queryCommentBySignatureEncoded(record.signature) !== undefined) {
        return { conflict: hash, state: "landed" };
      }
      if (inFlightExchanges) {
        if (inFlightExchanges.has(record.signature)) return { conflict: hash, state: "held" };
        continue;
      }
      const heldUntil = record.claimedAt + HOLD_FALLBACK_SECONDS;
      if (nowSeconds < heldUntil) return { conflict: hash, state: "held", heldUntil };
    }

    const record: UsedTxRecord = { signature: publicationSignature, claimedAt: nowSeconds };
    for (const hash of hashes) {
      await storage.setItem(keyOf(hash), record);
    }
    return undefined;
  });

// --- finding the tip and the fee in a transaction ----------------------------------------------------

interface FoundTip {
  token: TipToken;
  // undefined for the native coin, which is not a log
  transfer: TokenTransfer | undefined;
  // amount for native and erc20, token ID for erc721
  value: bigint;
}

const includesAddress = (addresses: readonly string[], address: string | null | undefined): boolean =>
  addresses.some((candidate) => sameAddress(candidate, address));

// The tip is the first thing in the transaction that moves a whitelisted token from one of the tipper's
// proven wallets to one of the recipient's proven wallets: the native coin sent by the transaction itself
// if that is whitelisted, else the first matching Transfer event in log order. The claim does not name a
// token, so this order is the rule, and it is part of the tipping/v1 contract.
const findTip = ({
  tx,
  tokens,
  senders,
  receivers
}: {
  tx: MinedTransaction;
  tokens: readonly TipToken[];
  senders: readonly Address[];
  receivers: readonly Address[];
}): (FoundTip & { from: Address; to: Address }) | undefined => {
  const native = tokens.find((token) => token.type === "native");
  if (
    native &&
    tx.value > 0n &&
    tx.to !== null &&
    includesAddress(senders, tx.from) &&
    includesAddress(receivers, tx.to)
  ) {
    return { token: native, transfer: undefined, value: tx.value, from: tx.from, to: tx.to };
  }

  for (const transfer of tx.transfers) {
    if (!includesAddress(senders, transfer.from) || !includesAddress(receivers, transfer.to)) continue;
    const token = tokens.find((candidate) => candidate.type === transfer.kind && sameAddress(candidate.address, transfer.token));
    if (token) return { token, transfer, value: transfer.value, from: transfer.from, to: transfer.to };
  }

  return undefined;
};

interface ProvenWallets {
  addresses: Address[];
  // one line per entry that did not verify, for the error shown when nothing verified
  failures: string[];
}

// Every validly proven entry of author.wallets counts, whatever key it sits under. The key is a label
// the author chose (a ticker), and tipping/v1 does not use tickers: a proof shows control of an address,
// and that address is the same on every EVM chain. An entry that fails verification is ignored, since one
// stale entry must not stop an author with a good one.
const collectProvenWallets = async ({
  author,
  authorKeyAddress,
  nowSeconds
}: {
  author: unknown;
  authorKeyAddress: string;
  nowSeconds: number;
}): Promise<ProvenWallets> => {
  const wallets = (author as { wallets?: unknown } | undefined)?.wallets;
  const proven: ProvenWallets = { addresses: [], failures: [] };
  if (typeof wallets !== "object" || wallets === null || Array.isArray(wallets)) return proven;

  for (const [key, wallet] of Object.entries(wallets as Record<string, AuthorWallet>)) {
    const result = await verifyWalletProof({ wallet, authorKeyAddress, nowSeconds });
    if ("error" in result) {
      proven.failures.push(`"${key}": ${result.error}`);
    } else if (!includesAddress(proven.addresses, result.address)) {
      proven.addresses.push(result.address);
    }
  }
  return proven;
};

const describeNoWallets = (proven: ProvenWallets): string =>
  proven.failures.length > 0 ? `No entry verified (${proven.failures.join("; ")}).` : "There are no entries.";

const describeRpcError = (e: unknown): string => (e instanceof Error ? e.message.split("\n")[0] : String(e)) ?? "";

const getChallenge = async ({
  challengeSettings,
  challengeRequestMessage,
  challengeAnswer,
  community,
  log
}: GetChallengeArgsInput & { challengeSettings: CommunityChallengeSetting }): Promise<ChallengeResultInput> => {
  // Every rejection is logged, so an owner can ask the node's getLogs why one publication was rejected.
  // pkc-js tags `log` with the community's publicKey, the publication's signature and the challengeIndex.
  // The buffer is readable by every client of the node's RPC server, so a line never carries publication
  // content, the claim as sent, or options. The author gets the full reason. The log gets the same text
  // when the reason holds only fixed text and values this challenge has checked (chain IDs, hashes,
  // amounts, public settings), and a fixed `logAs` line when the reason quotes anything else: a claim key,
  // a wallet entry, a settings value. A failure on the node's side (its settings, its RPC) goes to
  // log.error; an author's mistake goes to log.
  const reject = (reason: string, logAs: string = reason): ChallengeResultInput => {
    log("rejected tip:", logAs);
    return fail(reason);
  };
  const rejectAsError = (reason: string, logAs: string = reason): ChallengeResultInput => {
    log.error("rejected tip:", logAs);
    return fail(reason);
  };

  // Only comments can carry a tip. Votes, edits and moderations pass untouched.
  const comment = challengeRequestMessage.comment;
  if (!comment) return { success: true };

  // The verified result is written to the comment update as `tip`. pkc-js keeps unknown fields of the
  // signed comment and shows them on the Comment instance under the same name, so an author could sign a
  // reply that carries its own `tip` and send no claim. Checked before anything else, claim or no claim.
  if ((comment as { tip?: unknown }).tip !== undefined) {
    return reject("A comment cannot carry its own tip field. A tip is claimed with a challenge answer and written by the community.");
  }

  // The claim is this challenge's pre-answer: a JSON string the client put in the request's
  // challengeAnswers under this challenge's index. pkc-js hands it over as `challengeAnswer`. No answer
  // means no tip, and the reply passes untouched.
  if (challengeAnswer === undefined) return { success: true };

  // validateChallengeSettings rejects a bad config at edit time, so reaching this catch means a config
  // that predates the hook. Fail the tip loudly rather than accept it unverified.
  let settings: ParsedSettings;
  try {
    settings = parseSettings(challengeSettings);
  } catch (e) {
    return rejectAsError(
      `Invalid tipping challenge settings: ${(e as Error).message}`,
      "Invalid tipping challenge settings. validateChallengeSettings reports the details."
    );
  }

  let claim: TipClaim;
  try {
    claim = parseTipClaimAnswer(challengeAnswer);
  } catch (e) {
    return reject(`Invalid tip: ${(e as Error).message}`, "Invalid tip claim.");
  }

  if (!comment.parentCid) {
    return reject("A tip must be a reply to the comment being tipped. A post cannot carry a tip.");
  }

  const tokens = settings.tokens.filter((token) => token.chainId === claim.chainId);
  if (tokens.length === 0) {
    return reject(`This community does not accept tips on chain ID ${claim.chainId}.`);
  }

  const parent = community._dbHandler.queryComment(comment.parentCid);
  if (!parent) {
    return reject("The comment being tipped was not found in this community.");
  }

  let tipperKeyAddress: string;
  let recipientKeyAddress: string;
  try {
    tipperKeyAddress = getKeyAddressFromPublicKey(comment.signature.publicKey);
    recipientKeyAddress = getKeyAddressFromPublicKey(parent.signature.publicKey);
  } catch (e) {
    return reject(`Could not derive an author's key address: ${(e as Error).message}`, "Could not derive an author's key address.");
  }

  if (tipperKeyAddress === recipientKeyAddress) {
    return reject("You cannot tip your own comment.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);

  const tipperWallets = await collectProvenWallets({ author: comment.author, authorKeyAddress: tipperKeyAddress, nowSeconds });
  if (tipperWallets.addresses.length === 0) {
    return reject(
      `You have no valid author.wallets entry to tip from. ${describeNoWallets(tipperWallets)}`,
      "The tipper has no valid author.wallets entry."
    );
  }

  const recipientWallets = await collectProvenWallets({
    author: parent.author,
    authorKeyAddress: recipientKeyAddress,
    nowSeconds
  });
  if (recipientWallets.addresses.length === 0) {
    return reject(
      `The author being tipped has no valid author.wallets entry on that comment. ${describeNoWallets(recipientWallets)}`,
      "The author being tipped has no valid author.wallets entry."
    );
  }

  // A wallet the tipper has proven as their own is not somebody else's wallet, whoever else lists it.
  const receivers = recipientWallets.addresses.filter((address) => !includesAddress(tipperWallets.addresses, address));
  if (receivers.length === 0) {
    return reject("You cannot tip your own wallet.");
  }
  const senders = tipperWallets.addresses;

  // Nothing is read from an RPC until it has reported the chain ID the claim names.
  let client: PublicClient;
  try {
    client = await getConfirmedChainClient(settings.rpcUrls, claim.chainId);
  } catch (e) {
    if (e instanceof ChainIdMismatchError) return rejectAsError(e.message);
    return rejectAsError(`Could not confirm the RPC for chain ID ${claim.chainId}: ${describeRpcError(e)}`);
  }

  const parentCid = comment.parentCid;
  const minConfirmations = settings.minConfirmations.get(claim.chainId) ?? DEFAULT_MIN_CONFIRMATIONS;

  // Reads a transaction and applies the checks every claimed transaction must pass, tip or fee.
  const readClaimedTransaction = async (
    hash: string,
    label: string
  ): Promise<{ tx: MinedTransaction } | { error: string; rpcFailure?: true }> => {
    let tx: MinedTransaction | undefined;
    try {
      tx = await readTransaction({ client, hash });
    } catch (e) {
      return { error: `Could not read the ${label} transaction from the chain: ${describeRpcError(e)}`, rpcFailure: true };
    }
    if (!tx) {
      return { error: `The ${label} transaction is not mined yet. Wait for it to confirm, then publish again.` };
    }
    if (!tx.succeeded) {
      return { error: `The ${label} transaction failed on chain.` };
    }
    // The sender signs the transaction's input, so only a transaction the tipper sent carries a parent
    // binding the tipper chose. A relayer or a bundler could append any suffix.
    if (!includesAddress(senders, tx.from)) {
      return {
        error: `The ${label} transaction was not sent by one of your proven wallets. A transaction submitted by a relayer, a paymaster or a bundler cannot back a tip.`
      };
    }
    if (!hasParentBinding(tx.input, parentCid)) {
      return {
        error: `The ${label} transaction does not end with the parent binding for the comment being tipped. It was made for another comment, or was not made as a tip.`
      };
    }
    // A mined transaction has one confirmation already, so the latest block is read only when more are asked for.
    if (minConfirmations > 1) {
      let confirmations: bigint | undefined;
      try {
        confirmations = await countConfirmations({ client, hash, blockHash: tx.blockHash });
      } catch (e) {
        return { error: `Could not count the ${label} transaction's confirmations on the chain: ${describeRpcError(e)}`, rpcFailure: true };
      }
      if (confirmations === undefined) {
        return {
          error: `The ${label} transaction is no longer in the block it was mined in: the chain reorganised. Wait for it to be mined again, then publish again.`
        };
      }
      if (confirmations < BigInt(minConfirmations)) {
        return {
          error: `The ${label} transaction has ${confirmations > 0n ? confirmations : 0n} of the ${minConfirmations} confirmations this community requires on chain ID ${claim.chainId}. Wait, then publish again.`
        };
      }
    }
    return { tx };
  };

  const rejectTxResult = (result: { error: string; rpcFailure?: true }): ChallengeResultInput =>
    result.rpcFailure ? rejectAsError(result.error) : reject(result.error);

  const tipTxResult = await readClaimedTransaction(claim.txHash, "tip");
  if ("error" in tipTxResult) return rejectTxResult(tipTxResult);
  const tipTx = tipTxResult.tx;

  const tip = findTip({ tx: tipTx, tokens, senders, receivers });
  if (!tip) {
    return reject(
      "The tip transaction does not transfer an accepted token from one of your proven wallets to a proven wallet of the author being tipped."
    );
  }

  if (tip.token.minAmount !== undefined && tip.value < BigInt(tip.token.minAmount)) {
    return reject(`The tip is below this community's minimum of ${tip.token.minAmount} for that token.`);
  }

  const verified: VerifiedTip = {
    contract: TIPPING_V1_CONTRACT,
    chainId: claim.chainId,
    txHash: claim.txHash,
    type: tip.token.type,
    from: tip.from,
    to: tip.to
  };
  if (tip.transfer) verified.token = tip.transfer.token;
  if (tip.token.type === "erc721") verified.tokenId = tip.value.toString();
  else verified.amount = tip.value.toString();

  // Every transaction the claim is verified with, each once: the tip's, then each one that carries a fee.
  const usedHashes = [claim.txHash];

  // For erc721, tip.value is a token ID, not an amount. Its fees are always flat, so the value is unused.
  const requiredFees = getRequiredFees(tip.token, tip.token.type === "erc721" ? 0n : tip.value);

  // A tip and a fee to one address could be told apart only by trusting the community, most of all for
  // the native coin, where they are two plain sends. So such a tip is never accepted, and the author is
  // tipped at another wallet.
  if (requiredFees.some((fee) => sameAddress(fee.recipient, tip.to))) {
    return reject(
      `The tip was paid to ${tip.to}, which receives a fee for that token in this community. A tip cannot be paid to a fee's recipient. Tip another proven wallet of the author.`
    );
  }

  // A tip owes every fee of its entry. A percentage of a very small tip rounds down to 0, and nothing
  // could be paid for it, so the tip is rejected rather than accepted without that fee.
  const zeroFee = requiredFees.find((fee) => fee.amount === 0n);
  if (zeroFee) {
    return reject(
      `The tip is too small: the fee it owes to ${zeroFee.recipient} comes to 0, and every fee of the token must be paid. Send a larger tip.`
    );
  }

  const transactions = new Map<string, MinedTransaction>([[claim.txHash, tipTx]]);

  for (const requiredFee of requiredFees) {
    const recipient = requiredFee.recipient;
    const feeTokenText = requiredFee.feeToken === undefined ? "the native coin" : `token ${requiredFee.feeToken}`;
    const owedText = `a fee of ${requiredFee.amount} in ${feeTokenText} to ${recipient}`;

    // A fee is looked for in the transaction the claim gives for its recipient, and nowhere else. There
    // is no fallback to the tip's transaction.
    const feeTxHash = claim.feeTxHashes?.[recipient];
    if (feeTxHash === undefined) {
      return reject(
        `This tip owes ${owedText}, and feeTxHashes has no key for that recipient. Add it, with the hash of the transaction that carries the fee. That is txHash itself when the fee is in the tip's transaction.`
      );
    }
    const sameTx = feeTxHash === claim.txHash;

    let feeTx = transactions.get(feeTxHash);
    if (!feeTx) {
      const feeTxResult = await readClaimedTransaction(feeTxHash, "fee");
      if ("error" in feeTxResult) return rejectTxResult(feeTxResult);
      feeTx = feeTxResult.tx;
      transactions.set(feeTxHash, feeTx);
    }

    let paid: bigint | undefined;
    if (requiredFee.feeToken === undefined) {
      // A native fee is the value of a transaction sent straight to the fee's recipient. Inside a batched
      // transaction the coin moves as an inner call that a standard RPC cannot show, and a native tip's
      // own transaction already spent its value on the recipient, so the fee needs its own transaction.
      if (sameTx) {
        return reject(
          `This tip owes ${owedText}. A fee in the native coin must be a transaction of its own, sent to the fee's recipient, and feeTxHashes must give its hash, not txHash.`
        );
      }
      // readClaimedTransaction has checked that a proven wallet of the tipper sent it.
      if (sameAddress(feeTx.to, recipient)) paid = feeTx.value;
    } else {
      const feeToken = requiredFee.feeToken;
      // The first matching event in log order. Not the tip's own event: a fee's recipient can be another
      // proven wallet of the author being tipped, and one transfer must not count twice.
      const transfer = feeTx.transfers.find(
        (candidate) =>
          candidate.kind === "erc20" &&
          sameAddress(candidate.token, feeToken) &&
          includesAddress(senders, candidate.from) &&
          sameAddress(candidate.to, recipient) &&
          candidate.value >= requiredFee.amount &&
          !(sameTx && tip.transfer && candidate.logIndex === tip.transfer.logIndex)
      );
      paid = transfer?.value;
    }

    if (paid === undefined || paid < requiredFee.amount) {
      return reject(
        `This tip owes ${owedText}, sent from one of your proven wallets. ` +
          (sameTx
            ? "No such transfer is in the tip transaction. Send it, and give its transaction's hash for that recipient in feeTxHashes."
            : `Transaction ${feeTxHash}, which feeTxHashes gives for that recipient, does not contain it.`)
      );
    }

    // What was paid, which can be more than what was owed: a client that checks the record against the
    // chain finds this amount there.
    const verifiedFee: VerifiedTipFee = { amount: paid.toString(), txHash: feeTxHash };
    verified.fees ??= {};
    verified.fees[recipient] =
      requiredFee.feeToken === undefined ? verifiedFee : { token: getAddress(requiredFee.feeToken), ...verifiedFee };
    if (!usedHashes.includes(feeTxHash)) usedHashes.push(feeTxHash);
  }

  const claimResult = await claimTransactions({
    community,
    chainId: claim.chainId,
    hashes: usedHashes,
    publicationSignature: comment.signature.signature,
    nowSeconds
  });
  if (claimResult?.state === "held") {
    // Not a final answer, so it must not read like one: the author has paid, and the transaction is free
    // again once the hold is over.
    return reject(
      `Transaction ${claimResult.conflict} is held for another publication that claimed it and has not landed yet. ` +
        (claimResult.heldUntil !== undefined
          ? `Unless that one lands, the transaction is free again at ${new Date(claimResult.heldUntil * 1000).toISOString()}. Publish again after that.`
          : "Its challenge exchange is still open. Unless it lands, the transaction is free again as soon as that exchange ends. Publish again then.")
    );
  }
  if (claimResult) {
    return reject(
      `Transaction ${claimResult.conflict} has already been used for a tip in this community. A transaction can back one tip only.`
    );
  }

  // Chain ID, hash and amount are public on chain anyway. Trace, so it stays out of default output.
  log.trace("verified tip:", { chainId: verified.chainId, txHash: verified.txHash, amount: verified.amount ?? verified.tokenId });
  return { success: true, commentUpdate: { tip: verified } };
};

function ChallengeFileFactory({ challengeSettings }: { challengeSettings: CommunityChallengeSetting; log: ChallengeLog }): ChallengeFileInput {
  // Deliberately cheap and non-throwing: the factory runs on load as well as on edit, so throwing here
  // would fail community startup rather than the offending edit. Its log is unused: getChallenge and
  // validateChallengeSettings log through the one pkc-js passes into each call, which carries that call's
  // tags. Nothing here keeps a logger.
  return {
    getChallenge: (args) => getChallenge({ ...args, challengeSettings }),
    optionInputs,
    type,
    description,
    validateChallengeSettings: (args) => validateChallengeSettings({ ...args, challengeSettings })
  };
}

export { description, optionInputs, getChallenge, validateChallengeSettings, HOLD_FALLBACK_SECONDS };
export default ChallengeFileFactory;
