import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { concat, encodeFunctionData, erc20Abi, getAddress, type Address, type Hex } from "viem";
import { getChallenge, HOLD_FALLBACK_SECONDS } from "../src/tipping-challenge.js";
import type { TipToken } from "../src/contract.js";
import type { ChallengeResultInput, GetChallengeArgsInput } from "../src/types.js";
import {
  addParentComment,
  buildSettings,
  erc20Transfer,
  erc721Transfer,
  FakeChain,
  makeAuthor,
  makeCommunity,
  loggedLines,
  makeLog,
  makeRequest,
  newTxHash,
  PARENT_CID,
  withBinding,
  signWallet,
  uninstallFakeChain,
  type FakeCommunity,
  type FakeTx,
  type TestLog
} from "./helpers.js";

// Placeholder contracts, not real tokens.
const USDC: Address = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001");
const DAI: Address = getAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002");
const NFT: Address = "0x2222222222222222222222222222222222222222";
const UNLISTED: Address = "0x4444444444444444444444444444444444444444";
// Written with its checksum, so it differs from the lowercase form the challenge keys a record by.
const FEE_RECIPIENT: Address = getAddress("0xcccccccccccccccccccccccccccccccccccc0001");
const FEE_KEY = FEE_RECIPIENT.toLowerCase();
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
// Example strings, not comments that exist.
const OTHER_PARENT_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";

const tipper = makeAuthor(1);
const recipient = makeAuthor(2);
const stranger = makeAuthor(3);

const from = tipper.wallet.address;
const to = recipient.wallet.address;

const native: TipToken = { chainId: 1, type: "native" };
const usdc: TipToken = { chainId: 1, type: "erc20", address: USDC };
const nft: TipToken = { chainId: 1, type: "erc721", address: NFT };
const allTokens = [native, usdc, nft];

let chain: FakeChain;
let community: FakeCommunity;
let log: TestLog;

beforeEach(async () => {
  chain = new FakeChain();
  log = makeLog();
  chain.install();
  community = makeCommunity();
  await addParentComment(community, recipient);
});

afterAll(() => uninstallFakeChain());

const run = async (
  request: GetChallengeArgsInput["challengeRequestMessage"],
  settings = buildSettings({ tokens: allTokens }),
  target: FakeCommunity = community
): Promise<ChallengeResultInput> =>
  getChallenge({
    challengeSettings: settings,
    challengeRequestMessage: request,
    challengeIndex: 0,
    // What pkc-js passes: this challenge's own pre-answer.
    challengeAnswer: request.challengeAnswers?.["0"],
    community: target.asCommunity(),
    log
  });

const expectFailure = (result: ChallengeResultInput, message: RegExp): void => {
  expect(result).toEqual({ success: false, error: expect.stringMatching(message) });
};

const usdcTip = (amount = 5_000_000n): string =>
  chain.add(newTxHash(), { from, to: USDC, logs: [erc20Transfer(USDC, from, to, amount)] });

describe("publications without a tip", () => {
  it("passes a vote without touching the chain or the database", async () => {
    const result = await run({ vote: { vote: 1 } } as unknown as GetChallengeArgsInput["challengeRequestMessage"]);
    expect(result).toEqual({ success: true });
    expect(chain.requests).toEqual([]);
  });

  it("passes a comment with no tip claim untouched", async () => {
    expect(await run(await makeRequest(tipper))).toEqual({ success: true });
    expect(await run(await makeRequest(tipper, { parentCid: null, wallets: null }))).toEqual({ success: true });
    expect(chain.requests).toEqual([]);
  });

  it("passes a comment with no tip even when the settings are broken", async () => {
    expect(await run(await makeRequest(tipper), buildSettings({ tokens: "[" }))).toEqual({ success: true });
  });
});

// A stand-in for the verified result, as an author would forge it into the signed comment.
const forgedTip = { contract: "tipping/v1", chainId: 1, txHash: newTxHash(), type: "native", from, to, amount: "1000000000000000000000" };

const withOwnTipField = async (
  options: Parameters<typeof makeRequest>[1] = {}
): Promise<GetChallengeArgsInput["challengeRequestMessage"]> => {
  const request = await makeRequest(tipper, options);
  (request.comment as unknown as Record<string, unknown>)["tip"] = forgedTip;
  return request;
};

describe("a comment that carries its own tip field", () => {
  it("rejects a reply that carries a tip field and no claim, without touching the chain", async () => {
    expectFailure(await run(await withOwnTipField()), /cannot carry its own tip field/);
    expect(chain.requests).toEqual([]);
  });

  it("rejects a post that carries a tip field", async () => {
    expectFailure(await run(await withOwnTipField({ parentCid: null, wallets: null })), /cannot carry its own tip field/);
  });

  it("rejects it even with a claim that would verify, and leaves the transaction unclaimed", async () => {
    const txHash = usdcTip();
    expectFailure(await run(await withOwnTipField({ tip: { chainId: 1, txHash } })), /cannot carry its own tip field/);
    expect(chain.requests).toEqual([]);
    // The same payment still backs a reply without the field.
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash } }));
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { txHash, amount: "5000000" } } });
  });

  it("rejects it even when the settings are broken", async () => {
    expectFailure(await run(await withOwnTipField(), buildSettings({ tokens: "[" })), /cannot carry its own tip field/);
  });
});

describe("the claim", () => {
  it("rejects a tip when the settings are broken", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request, buildSettings({ tokens: "[" })), /Invalid tipping challenge settings/);
  });

  // validateChallengeSettings refuses such an option, so this is one saved before that check. BSIP-24: when
  // the option is present and breaks its rules, the community accepts no tips.
  it("accepts no tip while tipping/v1/minConfirmations is invalid, on any chain ID", async () => {
    for (const minConfirmations of ['{"1":0}', '{"1":"2"}', '{"01":2}', '{"137":2}', "[2]", "not json"]) {
      const settings = buildSettings({ tokens: [native, usdc, { chainId: 8453, type: "native" }], minConfirmations });
      for (const chainId of [1, 8453]) {
        const hash = chain.add(newTxHash(), { from, to, value: 10n });
        const result = await run(await makeRequest(tipper, { tip: { chainId, txHash: hash } }), settings);
        expectFailure(result, /Invalid tipping challenge settings: tipping\/v1\/minConfirmations/);
      }
    }
    expect(chain.requests).toEqual([]);
    expect(community.storage.size).toBe(0);
  });

  it("rejects a malformed claim", async () => {
    expectFailure(await run(await makeRequest(tipper, { tip: "0xabc" })), /Invalid tip: tip must be an object/);
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: "0x12" } })), /tip.txHash/);
  });

  it("rejects a claim carrying fields that imitate the verified result", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(), amount: "999", from, to } });
    expectFailure(await run(request), /unknown key/);
  });

  it("reads the claim only from its own index", async () => {
    const hash = usdcTip(3n);
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    // Another challenge's pre-answer is at index 1. This challenge sits at index 0 and sees none.
    request.challengeAnswers = { "1": request.challengeAnswers?.["0"] ?? "" };
    expect(await run(request)).toEqual({ success: true });
  });

  it("rejects an answer that is not JSON", async () => {
    expectFailure(await run(await makeRequest(tipper, { rawAnswer: "0xabc" })), /must be JSON text/);
  });

  it("rejects a tip on a post", async () => {
    const request = await makeRequest(tipper, { parentCid: null, tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /must be a reply/);
  });

  it("rejects a chain ID the community does not accept", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 8453, txHash: usdcTip() } });
    expectFailure(await run(request), /does not accept tips on chain ID 8453/);
    expect(chain.requests).toEqual([]);
  });

  it("rejects a claim that names its chain by ticker", async () => {
    const request = await makeRequest(tipper, { tip: { chainTicker: "eth", txHash: usdcTip() } });
    expectFailure(await run(request), /Invalid tip: tip uses chainTicker/);
  });

  it("rejects a tip on a comment the community does not have", async () => {
    const request = await makeRequest(tipper, { parentCid: "QmUnknown", tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /was not found in this community/);
  });
});

describe("who is tipping whom", () => {
  it("rejects a tip on your own comment", async () => {
    const request = await makeRequest(recipient, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /cannot tip your own comment/);
  });

  it("rejects a tip to a wallet the tipper has proven as their own", async () => {
    // The tipper proves the same wallet the recipient uses: a different key, the same money.
    const sharedWallet = await recipient.wallet.signMessage({
      message: `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${tipper.keyAddress}","walletAddress":"${to.toLowerCase()}","timestamp":1700000000}`
    });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: usdcTip() },
      wallets: {
        eth: await signWallet(tipper),
        other: { address: to, timestamp: 1_700_000_000, signature: { signature: sharedWallet, type: "eip191" } }
      }
    });
    expectFailure(await run(request), /cannot tip your own wallet/);
  });

  it("rejects a tipper with no wallets", async () => {
    const request = await makeRequest(tipper, { wallets: null, tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /You have no valid author.wallets entry to tip from. There are no entries/);
    expect(chain.requests).toEqual([]);
  });

  it("rejects a tipper whose only entry was copied from someone else, and says which entry failed", async () => {
    const request = await makeRequest(tipper, {
      wallets: { eth: await signWallet(stranger) },
      tip: { chainId: 1, txHash: usdcTip() }
    });
    expectFailure(await run(request), /You have no valid author.wallets entry.*No entry verified \("eth": wallet signature does not prove/);
  });

  it("rejects a tipper whose wallet was signed with the old separator", async () => {
    const message = `{"domainSeparator":"pkc-author-wallet","authorAddress":"${tipper.keyAddress}","timestamp":1700000000}`;
    const request = await makeRequest(tipper, {
      wallets: { eth: await signWallet(tipper, { message }) },
      tip: { chainId: 1, txHash: usdcTip() }
    });
    expectFailure(await run(request), /does not prove/);
  });

  it("rejects a recipient with no wallets", async () => {
    await addParentComment(community, recipient, { wallets: null });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /author being tipped has no valid author.wallets entry on that comment. There are no entries/);
  });

  it("rejects a recipient whose only entry is not theirs", async () => {
    await addParentComment(community, recipient, { wallets: { eth: await signWallet(stranger) } });
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, from, stranger.wallet.address, 5n)]
    });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request), /author being tipped has no valid.*"eth": wallet signature does not prove/);
  });
});

describe("which wallet entries count", () => {
  it("accepts wallets under any key, since the contract does not use tickers", async () => {
    await addParentComment(community, recipient, { walletKey: "base" });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(9n) }, walletKey: "anything at all" });
    expect(await run(request)).toMatchObject({ success: true, commentUpdate: { tip: { chainId: 1, from, to, amount: "9" } } });
  });

  it("ignores entries that fail verification when another entry is valid and matches", async () => {
    await addParentComment(community, recipient, {
      wallets: {
        aaa: await signWallet(stranger),
        eth: { address: "recipient.eth", timestamp: 1, signature: { signature: "0x00", type: "eip191" } },
        zzz: await signWallet(recipient)
      }
    });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: usdcTip(9n) },
      wallets: { broken: await signWallet(tipper, { type: "eip712" }), sol: await signWallet(tipper) }
    });
    expect(await run(request)).toMatchObject({ success: true, commentUpdate: { tip: { from, to, amount: "9" } } });
  });

  it("matches the sender and the receiver against any valid entry, not the first", async () => {
    const second = makeAuthor(40).wallet;
    const proveSecond = async (author: typeof tipper) => ({
      address: second.address,
      timestamp: 1_700_000_000,
      signature: {
        signature: await second.signMessage({
          message: `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${author.keyAddress}","walletAddress":"${second.address.toLowerCase()}","timestamp":1700000000}`
        }),
        type: "eip191"
      }
    });

    // The tipper pays from their second wallet.
    const fromSecond = chain.add(newTxHash(), {
      from: second.address,
      to: USDC,
      logs: [erc20Transfer(USDC, second.address, to, 4n)]
    });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: fromSecond },
      wallets: { eth: await signWallet(tipper), matic: await proveSecond(tipper) }
    });
    expect(await run(request)).toMatchObject({ success: true, commentUpdate: { tip: { from: second.address, to } } });

    // The recipient is paid on their second wallet.
    await addParentComment(community, recipient, { wallets: { eth: await signWallet(recipient), matic: await proveSecond(recipient) } });
    const toSecond = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, from, second.address, 4n)]
    });
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: toSecond } }))).toMatchObject({
      success: true,
      commentUpdate: { tip: { from, to: second.address } }
    });
  });

  it("does not count a transfer from, or to, an address listed only in an entry that failed verification", async () => {
    const unproven = stranger.wallet.address;
    const fromUnproven = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, unproven, to, 4n)]
    });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: fromUnproven },
      wallets: { eth: await signWallet(tipper), claimed: await signWallet(stranger) }
    });
    expectFailure(await run(request), /does not transfer an accepted token from one of your proven wallets/);

    await addParentComment(community, recipient, { wallets: { eth: await signWallet(recipient), claimed: await signWallet(stranger) } });
    const toUnproven = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, from, unproven, 4n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: toUnproven } })),
      /does not transfer an accepted token/
    );
  });

  it("accepts a fee paid from another of the tipper's valid entries, and not from an unproven address", async () => {
    const settings = buildSettings({ tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "10" } } }] });
    const second = makeAuthor(41).wallet;
    const secondEntry = {
      address: second.address,
      timestamp: 1_700_000_000,
      signature: {
        signature: await second.signMessage({
          message: `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${tipper.keyAddress}","walletAddress":"${second.address.toLowerCase()}","timestamp":1700000000}`
        }),
        type: "eip191"
      }
    };
    const feeFrom = (payer: Address): string =>
      chain.add(newTxHash(), { from: payer, to: USDC, logs: [erc20Transfer(USDC, payer, FEE_RECIPIENT, 100n)] });

    const paid = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: usdcTip(1000n), feeTxHashes: { [FEE_RECIPIENT]: feeFrom(second.address) } },
      wallets: { eth: await signWallet(tipper), second: secondEntry }
    });
    expect(await run(paid, settings)).toMatchObject({ success: true, commentUpdate: { tip: { fees: { [FEE_KEY]: { amount: "100" } } } } });

    const unpaid = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: usdcTip(1000n), feeTxHashes: { [FEE_RECIPIENT]: feeFrom(second.address) } }
    });
    expectFailure(await run(unpaid, settings), /fee transaction was not sent by one of your proven wallets/);
  });
});

describe("the RPC's chain ID", () => {
  it("fails the tip when the RPC reports another chain ID, and reads no transaction from it", async () => {
    chain.reportChainId = 11155111;
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /RPC configured for chain ID 1 reports chain ID 11155111/);
    expect(chain.requests).toEqual(["eth_chainId"]);
  });

  it("fails the tip when the chain ID cannot be read, and reads no transaction", async () => {
    chain.failChainId = new Error("connection refused");
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /Could not confirm the RPC for chain ID 1/);
    expect(chain.requests).toEqual(["eth_chainId"]);
  });

  it("checks again after a failure, and stops asking once the chain ID is confirmed", async () => {
    chain.reportChainId = 5;
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } })), /reports chain ID 5/);

    chain.reportChainId = undefined;
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } }))).toMatchObject({ success: true });
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } }))).toMatchObject({ success: true });
    expect(chain.requests.filter((method) => method === "eth_chainId")).toHaveLength(2);
  });

  it("confirms the chain ID before the first transaction request", async () => {
    await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } }));
    expect(chain.requests[0]).toBe("eth_chainId");
    expect(chain.requests).toContain("eth_getTransactionReceipt");
  });

  it("uses the RPC listed under the claim's chain ID", async () => {
    const tokens: TipToken[] = [usdc, { chainId: 8453, type: "erc20", address: USDC }];
    const settings = buildSettings({
      tokens,
      rpcUrls: JSON.stringify({ "1": "https://one.example", "8453": "https://base.example" })
    });
    const result = await run(await makeRequest(tipper, { tip: { chainId: 8453, txHash: usdcTip(2n) } }), settings);
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { chainId: 8453, amount: "2" } } });
  });
});

describe("the transaction", () => {
  it("rejects a transaction that is not mined", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: newTxHash() } });
    expectFailure(await run(request), /tip transaction is not mined yet/);
  });

  it("rejects a transaction that failed on chain", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      status: "reverted",
      logs: [erc20Transfer(USDC, from, to, 5n)]
    });
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })), /failed on chain/);
  });

  it("reports an RPC failure as a rejection, not a crash", async () => {
    chain.failWith = new Error("rate limited");
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /Could not read the tip transaction from the chain/);
  });

  it("rejects a chain ID with no RPC configured", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 999_999, txHash: usdcTip() } });
    const settings = buildSettings({ tokens: [{ chainId: 999_999, type: "native" }] });
    expectFailure(await run(request, settings), /rpcUrls is required for chain ID 999999/);
    expect(chain.requests).toEqual([]);
  });

  it("rejects a transfer of a token that is not whitelisted", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: UNLISTED,
      logs: [erc20Transfer(UNLISTED, from, to, 5n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /does not transfer an accepted token/
    );
  });

  it("rejects somebody else's transfer to the recipient", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, stranger.wallet.address, to, 5n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /does not transfer an accepted token/
    );
  });

  it("rejects the tipper's transfer to somebody other than the recipient", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc20Transfer(USDC, from, stranger.wallet.address, 5n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /does not transfer an accepted token/
    );
  });

  it("does not read an ERC-721 event on an ERC-20 entry, or the reverse", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      logs: [erc721Transfer(USDC, from, to, 5n), erc20Transfer(NFT, from, to, 5n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /does not transfer an accepted token/
    );
  });
});

describe("minimum confirmations", () => {
  const settingsWith = (minConfirmations: Record<string, number>, tokens: TipToken[] = allTokens) =>
    buildSettings({ tokens, minConfirmations });

  it("needs only a mined transaction, and does not read the latest block, when the option is absent", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expect(await run(request)).toMatchObject({ success: true });
    expect(chain.requests).not.toContain("eth_blockNumber");
  });

  it("does not read the latest block when the chain ID asks for 1", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expect(await run(request, settingsWith({ "1": 1 }))).toMatchObject({ success: true });
    expect(chain.requests).not.toContain("eth_blockNumber");
  });

  it("rejects a transaction with too few confirmations, and says how many it has", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request, settingsWith({ "1": 3 })), /tip transaction has 1 of the 3 confirmations .* chain ID 1\. Wait, then publish again/);
    chain.mine(1);
    expectFailure(await run(request, settingsWith({ "1": 3 })), /tip transaction has 2 of the 3 confirmations/);
  });

  it("accepts the same publication once the transaction has exactly the number asked for", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    const settings = settingsWith({ "1": 3 });
    expectFailure(await run(request, settings), /1 of the 3 confirmations/);
    chain.mine(2);
    expect(await run(request, settings)).toMatchObject({ success: true });
  });

  it("does not use up a transaction that has too few confirmations", async () => {
    const hash = usdcTip();
    const settings = settingsWith({ "1": 2 });
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }), settings), /1 of the 2 confirmations/);
    chain.mine(1);
    // Another publication, not held off by the first one's rejected claim.
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }), settings)).toMatchObject({ success: true });
  });

  it("asks the fee transaction for the same number", async () => {
    const tokens: TipToken[] = [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "2.5" } } }];
    const settings = settingsWith({ "1": 2 }, tokens);
    const tipHash = usdcTip(1_000_000n);
    // Mined one block after the tip: the tip has 2 confirmations, the fee 1.
    const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [erc20Transfer(USDC, from, FEE_RECIPIENT, 25_000n)] });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: tipHash, feeTxHashes: { [FEE_RECIPIENT]: feeHash } } });

    expectFailure(await run(request, settings), /fee transaction has 1 of the 2 confirmations/);
    chain.mine(1);
    expect(await run(request, settings)).toMatchObject({ success: true });
  });

  it("applies each chain ID's own number", async () => {
    const tokens: TipToken[] = [native, { chainId: 8453, type: "native" }];
    const settings = settingsWith({ "8453": 5 }, tokens);
    const onMainnet = chain.add(newTxHash(), { from, to, value: 10n });
    const onBase = chain.add(newTxHash(), { from, to, value: 10n });

    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: onMainnet } }), settings)).toMatchObject({ success: true });
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 8453, txHash: onBase } }), settings), /1 of the 5 confirmations .* chain ID 8453/);
  });

  it("reports the other problems of a transaction before its confirmations", async () => {
    const hash = chain.add(newTxHash(), { from, to: USDC, input: withBinding(OTHER_PARENT_CID), logs: [erc20Transfer(USDC, from, to, 1n)] });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request, settingsWith({ "1": 9 })), /parent binding/);
    expect(chain.requests).not.toContain("eth_blockNumber");
  });

  it("rejects a transaction that a reorg moved to another block while it was being checked", async () => {
    const hash = usdcTip();
    chain.mine(5);
    chain.onBlockNumber = () => chain.moveToAnotherBlock(hash);
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request, settingsWith({ "1": 2 })), /tip transaction is no longer in the block it was mined in/);

    // Read afresh, it is in its new block, with the confirmations of that block.
    chain.onBlockNumber = undefined;
    expect(await run(request, settingsWith({ "1": 2 }))).toMatchObject({ success: true });
  });

  it("rejects a transaction that a reorg dropped while it was being checked, and does not use it up", async () => {
    const hash = usdcTip();
    chain.mine(5);
    chain.onBlockNumber = () => chain.drop(hash);
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request, settingsWith({ "1": 2 })), /tip transaction is no longer in the block it was mined in/);
    expect(community.storage.size).toBe(0);
  });

  it("counts 0 confirmations when the RPC's latest block is behind the transaction's", async () => {
    const hash = usdcTip();
    chain.mine(-5);
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request, settingsWith({ "1": 2 })), /has 0 of the 2 confirmations/);
  });
});

describe("the parent binding", () => {
  // transfer(address,uint256) to the recipient: what an ERC-20 tip's calldata looks like before the suffix.
  const transferCall = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, 5n] });
  const logs = [erc20Transfer(USDC, from, to, 5n)];
  const claimWith = async (input: Hex, tx: Partial<FakeTx> = {}): Promise<ChallengeResultInput> => {
    const hash = chain.add(newTxHash(), { from, to: USDC, logs, ...tx, input });
    return run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
  };
  const noBinding = /tip transaction does not end with the parent binding/;

  it("accepts a token transfer whose calldata is followed by the suffix", async () => {
    expect(await claimWith(withBinding(PARENT_CID, transferCall))).toMatchObject({
      success: true,
      commentUpdate: { tip: { type: "erc20", amount: "5" } }
    });
  });

  it("rejects each kind of tip when the suffix is missing", async () => {
    expectFailure(await claimWith(transferCall), noBinding);
    expectFailure(await claimWith("0x", { to: NFT, logs: [erc721Transfer(NFT, from, to, 7n)] }), noBinding);
    expectFailure(await claimWith("0x", { to, value: 10n, logs: [] }), noBinding);
  });

  it("rejects a suffix made for another comment", async () => {
    expectFailure(await claimWith(withBinding(OTHER_PARENT_CID, transferCall)), noBinding);
  });

  it("rejects bytes after the suffix", async () => {
    expectFailure(await claimWith(concat([withBinding(PARENT_CID, transferCall), "0x00"])), noBinding);
    // an ERC-8021 builder code appended by a wallet is one more suffix after ours
    expectFailure(
      await claimWith(concat([withBinding(PARENT_CID, transferCall), withBinding(OTHER_PARENT_CID)])),
      noBinding
    );
  });

  it("rejects a suffix that differs in one byte or is cut short", async () => {
    const suffix = withBinding();
    expectFailure(await claimWith(`0x${suffix.slice(4)}`), noBinding);
    expectFailure(await claimWith(suffix.replace("5820", "5821") as Hex), noBinding);
    expectFailure(await claimWith(suffix.replace("002e02", "002e00") as Hex), noBinding);
  });

  it("binds to the parentCid string as written, without regard to the case of the transaction's hex", async () => {
    expect(await claimWith(withBinding().toUpperCase().replace("0X", "0x") as Hex)).toMatchObject({ success: true });
  });
});

describe("who sends the transaction", () => {
  it("rejects a tip submitted by another account, even when the Transfer is from the tipper", async () => {
    const hash = chain.add(newTxHash(), {
      from: stranger.wallet.address,
      to: USDC,
      logs: [erc20Transfer(USDC, from, to, 5n)]
    });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /tip transaction was not sent by one of your proven wallets/
    );
  });

  it("accepts a transfer out of one proven wallet sent by another", async () => {
    const second = makeAuthor(51).wallet;
    const secondEntry = {
      address: second.address,
      timestamp: 1_700_000_000,
      signature: {
        signature: await second.signMessage({
          message: `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${tipper.keyAddress}","walletAddress":"${second.address.toLowerCase()}","timestamp":1700000000}`
        }),
        type: "eip191"
      }
    };
    const hash = chain.add(newTxHash(), { from: second.address, to: USDC, logs: [erc20Transfer(USDC, from, to, 5n)] });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: hash },
      wallets: { eth: await signWallet(tipper), second: secondEntry }
    });
    expect(await run(request)).toMatchObject({ success: true, commentUpdate: { tip: { from, to } } });
  });

  it("checks the sender before the binding", async () => {
    const hash = chain.add(newTxHash(), { from: stranger.wallet.address, to, value: 5n, input: "0x" });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /was not sent by one of your proven wallets/
    );
  });
});

describe("accepted tips", () => {
  it("accepts an ERC-20 tip and writes the verified result", async () => {
    const hash = usdcTip(5_000_000n);
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
    expect(result).toEqual({
      success: true,
      commentUpdate: {
        tip: { contract: "tipping/v1", chainId: 1, txHash: hash, type: "erc20", token: USDC, from, to, amount: "5000000" }
      }
    });
  });

  it("accepts an ERC-20 tip sent through a batching account, where the transaction goes to the wallet itself", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: from,
      logs: [erc20Transfer(USDC, from, to, 7n)]
    });
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { type: "erc20", amount: "7" } } });
  });

  it("accepts an ERC-721 tip and writes the token ID", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: NFT,
      logs: [erc721Transfer(NFT, from, to, 4242n)]
    });
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
    expect(result).toEqual({
      success: true,
      commentUpdate: { tip: { contract: "tipping/v1", chainId: 1, txHash: hash, type: "erc721", token: NFT, from, to, tokenId: "4242" } }
    });
  });

  it("accepts a direct native send and writes no token", async () => {
    const hash = chain.add(newTxHash(), { from, to, value: 10n ** 16n });
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
    expect(result).toEqual({
      success: true,
      commentUpdate: { tip: { contract: "tipping/v1", chainId: 1, txHash: hash, type: "native", from, to, amount: "10000000000000000" } }
    });
  });

  it("rejects a native send from another wallet", async () => {
    const hash = chain.add(newTxHash(), { from: stranger.wallet.address, to, value: 5n });
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
      /tip transaction was not sent by one of your proven wallets/
    );
  });

  it("rejects a native send to another wallet, or of zero value", async () => {
    const toStranger = chain.add(newTxHash(), { from, to: stranger.wallet.address, value: 5n });
    const zero = chain.add(newTxHash(), { from, to, value: 0n });
    for (const hash of [toStranger, zero]) {
      expectFailure(
        await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } })),
        /does not transfer an accepted token/
      );
    }
  });

  it("does not accept a native send when the native coin is not whitelisted", async () => {
    const hash = chain.add(newTxHash(), { from, to, value: 5n });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } });
    expectFailure(await run(request, buildSettings({ tokens: [usdc] })), /does not transfer an accepted token/);
  });

  it("takes the first matching transfer when a transaction holds several", async () => {
    const hash = chain.add(newTxHash(), {
      from,
      to: from,
      logs: [erc20Transfer(UNLISTED, from, to, 1n), erc20Transfer(USDC, from, to, 3n), erc721Transfer(NFT, from, to, 9n)]
    });
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }));
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { type: "erc20", token: USDC, amount: "3" } } });
  });

  it("matches the whitelist address without regard to case", async () => {
    const settings = buildSettings({ tokens: [{ ...usdc, address: USDC.toLowerCase() }] });
    expect(USDC).not.toBe(USDC.toLowerCase());
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } }), settings);
    expect(result).toMatchObject({ success: true });
  });
});

describe("addresses in the tip record", () => {
  // BSIP-24: a community writes address values with their EIP-55 checksum and the keys of fees in lowercase,
  // whatever form the wallets, the token list and the claim wrote them in.
  it("writes every address value with its checksum and every fees key in lowercase", async () => {
    const lower = (address: string): string => address.toLowerCase();
    await addParentComment(community, recipient, { wallets: { eth: await signWallet(recipient, { address: lower(to) }) } });
    const settings = buildSettings({
      tokens: [{ chainId: 1, type: "erc20", address: lower(USDC), fees: { [FEE_RECIPIENT]: { amount: "5" } } }]
    });
    const hash = chain.add(newTxHash(), {
      from,
      to: USDC,
      // A real RPC gives a log's address in lowercase.
      logs: [erc20Transfer(lower(USDC) as Address, from, to, 1000n), erc20Transfer(lower(USDC) as Address, from, FEE_RECIPIENT, 5n)]
    });
    const request = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: `0x${hash.slice(2).toUpperCase()}`, feeTxHashes: { [FEE_RECIPIENT]: `0x${hash.slice(2).toUpperCase()}` } },
      wallets: { eth: await signWallet(tipper, { address: lower(from) }) }
    });

    const result = await run(request, settings);
    expect(result).toEqual({
      success: true,
      commentUpdate: {
        tip: {
          contract: "tipping/v1",
          chainId: 1,
          txHash: hash,
          type: "erc20",
          token: USDC,
          from,
          to,
          amount: "1000",
          fees: { [FEE_KEY]: { token: USDC, amount: "5", txHash: hash } }
        }
      }
    });
    // The fixtures are mixed case, so the assertions above tell checksum form from lowercase.
    for (const address of [USDC, from, to]) expect(address).not.toBe(lower(address));
    expect(hash).toBe(hash.toLowerCase());
  });
});

describe("minimum amount", () => {
  const settings = buildSettings({ tokens: [{ ...usdc, minAmount: "1000000" }, { ...native, minAmount: "100" }] });

  it("rejects a tip below the minimum", async () => {
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(999_999n) } }), settings);
    expectFailure(result, /below this community's minimum of 1000000/);

    const dust = chain.add(newTxHash(), { from, to, value: 99n });
    expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: dust } }), settings), /minimum of 100/);
  });

  it("accepts a tip exactly at the minimum", async () => {
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(1_000_000n) } }), settings);
    expect(result).toMatchObject({ success: true });
  });
});

describe("fees", () => {
  const percentSettings = buildSettings({ tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "2.5" } } }] });
  // A claim that gives one transaction for the fee to FEE_RECIPIENT.
  const claimWithFee = (txHash: string, feeTxHash: string, recipient: string = FEE_RECIPIENT) =>
    makeRequest(tipper, { tip: { chainId: 1, txHash, feeTxHashes: { [recipient]: feeTxHash } } });
  const batchedTip = (tipAmount: bigint, feeAmount: bigint): string =>
    chain.add(newTxHash(), {
      from,
      to: from,
      logs: [erc20Transfer(USDC, from, to, tipAmount), erc20Transfer(USDC, from, FEE_RECIPIENT, feeAmount)]
    });
  const feesOf = (result: ChallengeResultInput): unknown =>
    (result as unknown as { commentUpdate: { tip: { fees?: unknown } } }).commentUpdate.tip.fees;

  it("accepts a percentage fee batched into the tip's transaction, listed with txHash as its value", async () => {
    const hash = batchedTip(1_000_000n, 25_000n);
    const result = await run(await claimWithFee(hash, hash), percentSettings);
    expect(result).toEqual({
      success: true,
      commentUpdate: {
        tip: {
          contract: "tipping/v1",
          chainId: 1,
          txHash: hash,
          type: "erc20",
          token: USDC,
          from,
          to,
          amount: "1000000",
          fees: { [FEE_KEY]: { token: USDC, amount: "25000", txHash: hash } }
        }
      }
    });
    // The record's key is the recipient in lowercase, whatever form the settings wrote it in.
    expect(FEE_KEY).not.toBe(FEE_RECIPIENT);
  });

  it("rejects a fee in the tip's transaction whose recipient is left out of feeTxHashes: there is no fallback to txHash", async () => {
    const hash = batchedTip(1_000_000n, 25_000n);
    const result = await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }), percentSettings);
    expectFailure(result, /feeTxHashes has no key for that recipient/);
    expect((result as { error: string }).error).toContain(FEE_KEY);
    expectFailure(
      await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash, feeTxHashes: {} } }), percentSettings),
      /feeTxHashes has no key for that recipient/
    );
    // The same payment passes once the key is there.
    expect(await run(await claimWithFee(hash, hash), percentSettings)).toMatchObject({ success: true });
  });

  it("accepts a fee in a separate transaction, and records what was paid, not what was owed", async () => {
    const tipHash = usdcTip(1_000_000n);
    const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [erc20Transfer(USDC, from, FEE_RECIPIENT, 30_000n)] });
    const result = await run(await claimWithFee(tipHash, feeHash), percentSettings);
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { amount: "1000000" } } });
    expect(feesOf(result)).toEqual({ [FEE_KEY]: { token: USDC, amount: "30000", txHash: feeHash } });
  });

  it("matches a recipient written in one letter case in the settings and another in the claim", async () => {
    const lowerSettings = buildSettings({ tokens: [{ ...usdc, fees: { [FEE_KEY]: { percent: "2.5" } } }] });
    const first = batchedTip(1_000_000n, 25_000n);
    expect(await run(await claimWithFee(first, first, FEE_KEY), percentSettings)).toMatchObject({ success: true });
    const second = batchedTip(1_000_000n, 25_000n);
    expect(await run(await claimWithFee(second, second, FEE_RECIPIENT), lowerSettings)).toMatchObject({ success: true });
  });

  it("rejects a claim that names one recipient twice, in two letter cases", async () => {
    const hash = batchedTip(1_000_000n, 25_000n);
    const request = await makeRequest(tipper, {
      rawAnswer: `{"chainId":1,"txHash":"${hash}","feeTxHashes":{"${FEE_RECIPIENT}":"${hash}","${FEE_KEY}":"${hash}"}}`
    });
    expectFailure(await run(request, percentSettings), /names the recipient .* twice/);
  });

  it("ignores a feeTxHashes key that is not a fee's recipient: it is not read and not marked as used", async () => {
    // Not on the fake chain at all, so reading it would reject the claim as not mined.
    const unrelated = newTxHash();
    const withNoFee = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: usdcTip(), feeTxHashes: { [stranger.wallet.address]: unrelated } }
    });
    const result = await run(withNoFee);
    expect(result).toMatchObject({ success: true });
    expect(feesOf(result)).toBeUndefined();

    const hash = batchedTip(1_000_000n, 25_000n);
    const withFee = await makeRequest(tipper, {
      tip: { chainId: 1, txHash: hash, feeTxHashes: { [FEE_RECIPIENT]: hash, [stranger.wallet.address]: unrelated } }
    });
    expect(await run(withFee, percentSettings)).toMatchObject({ success: true });
    expect([...community.storage.keys()].some((key) => key.includes(unrelated))).toBe(false);
  });

  it("rejects a tip that paid no fee", async () => {
    const hash = usdcTip(1_000_000n);
    expectFailure(await run(await claimWithFee(hash, hash), percentSettings), /owes a fee of 25000.*No such transfer is in the tip transaction/);
  });

  it("rejects a fee that is one unit short", async () => {
    const hash = batchedTip(1_000_000n, 24_999n);
    expectFailure(await run(await claimWithFee(hash, hash), percentSettings), /owes a fee of 25000/);
  });

  it("rejects a fee paid by another wallet, to another address, or in another token", async () => {
    const tipHash = usdcTip(1_000_000n);
    const cases = [
      erc20Transfer(USDC, stranger.wallet.address, FEE_RECIPIENT, 25_000n),
      erc20Transfer(USDC, from, stranger.wallet.address, 25_000n),
      erc20Transfer(DAI, from, FEE_RECIPIENT, 25_000n)
    ];
    for (const log of cases) {
      const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [log] });
      expectFailure(await run(await claimWithFee(tipHash, feeHash), percentSettings), /does not contain it/);
    }
  });

  it("takes the first fee event that is large enough, in log order", async () => {
    const tipHash = usdcTip(1_000_000n);
    const feeHash = chain.add(newTxHash(), {
      from,
      to: from,
      logs: [
        erc20Transfer(USDC, from, FEE_RECIPIENT, 10n),
        erc20Transfer(USDC, from, FEE_RECIPIENT, 26_000n),
        erc20Transfer(USDC, from, FEE_RECIPIENT, 90_000n)
      ]
    });
    expect(feesOf(await run(await claimWithFee(tipHash, feeHash), percentSettings))).toEqual({
      [FEE_KEY]: { token: USDC, amount: "26000", txHash: feeHash }
    });
  });

  it("applies the transaction checks to a fee transaction too", async () => {
    const tipHash = usdcTip(1_000_000n);
    const log = erc20Transfer(USDC, from, FEE_RECIPIENT, 25_000n);
    const relayed = chain.add(newTxHash(), { from: stranger.wallet.address, to: USDC, logs: [log] });
    const unbound = chain.add(newTxHash(), { from, to: USDC, input: "0x", logs: [log] });
    const otherParent = chain.add(newTxHash(), { from, to: USDC, input: withBinding(OTHER_PARENT_CID), logs: [log] });
    const reverted = chain.add(newTxHash(), { from, to: USDC, status: "reverted", logs: [log] });

    const claim = (feeTxHash: string) => claimWithFee(tipHash, feeTxHash);
    expectFailure(await run(await claim(relayed), percentSettings), /fee transaction was not sent by one of your proven wallets/);
    expectFailure(await run(await claim(unbound), percentSettings), /fee transaction does not end with the parent binding/);
    expectFailure(await run(await claim(otherParent), percentSettings), /fee transaction does not end with the parent binding/);
    expectFailure(await run(await claim(reverted), percentSettings), /fee transaction failed on chain/);
    expectFailure(await run(await claim(newTxHash()), percentSettings), /fee transaction is not mined yet/);
  });

  describe("a declared fee is always owed", () => {
    it("rejects a tip for which a percentage fee comes to 0, whether or not a fee transaction is named", async () => {
      // 2.5% of 39 is 0.975, which rounds down to 0. validateChallengeSettings refuses a list that lets
      // such a tip in, so this is a list saved before that check.
      const hash = usdcTip(39n);
      expectFailure(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }), percentSettings), /too small: the fee it owes to .* comes to 0/);
      expectFailure(await run(await claimWithFee(hash, hash), percentSettings), /too small/);
      // One unit more owes a fee of 1.
      const enough = batchedTip(40n, 1n);
      expect(await run(await claimWithFee(enough, enough), percentSettings)).toMatchObject({ success: true });
    });

    it("rejects a tip paid to a fee's recipient, in either letter case of the settings", async () => {
      for (const key of [to, to.toLowerCase()]) {
        const settings = buildSettings({ tokens: [{ ...usdc, fees: { [key]: { percent: "2.5" } } }] });
        // Tip and fee as two transfers to the same address, tip first: the shape that was accepted before.
        const hash = chain.add(newTxHash(), {
          from,
          to: from,
          logs: [erc20Transfer(USDC, from, to, 1_000_000n), erc20Transfer(USDC, from, to, 25_000n)]
        });
        const result = await run(await claimWithFee(hash, hash, to), settings);
        expectFailure(result, /cannot be paid to a fee's recipient/);
        expect(community.storage.size).toBe(0);
      }
    });

    it("rejects a native tip paid to a fee's recipient", async () => {
      const settings = buildSettings({ tokens: [{ ...native, fees: { [to]: { amount: "100" } } }] });
      const tipHash = chain.add(newTxHash(), { from, to, value: 1n });
      const feeHash = chain.add(newTxHash(), { from, to, value: 100n });
      expectFailure(await run(await claimWithFee(tipHash, feeHash, to), settings), /cannot be paid to a fee's recipient/);
    });

    describe("when a fee's recipient is another proven wallet of the author being tipped", () => {
      // The community's owner receives the fee at one wallet and is tipped at another.
      const feeWallet = makeAuthor(42).wallet;
      const ownerSettings = buildSettings({ tokens: [{ ...usdc, fees: { [feeWallet.address]: { percent: "2.5" } } }] });
      const batch = (transfers: [Address, bigint][]): string =>
        chain.add(newTxHash(), { from, to: from, logs: transfers.map(([receiver, amount]) => erc20Transfer(USDC, from, receiver, amount)) });

      beforeEach(async () => {
        const feeEntry = {
          address: feeWallet.address,
          timestamp: 1_700_000_000,
          signature: {
            signature: await feeWallet.signMessage({
              message: `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${recipient.keyAddress}","walletAddress":"${feeWallet.address.toLowerCase()}","timestamp":1700000000}`
            }),
            type: "eip191"
          }
        };
        await addParentComment(community, recipient, { wallets: { eth: await signWallet(recipient), fees: feeEntry } });
      });

      it("accepts a tip to the other wallet, with the fee paid", async () => {
        const hash = batch([
          [to, 1_000_000n],
          [feeWallet.address, 25_000n]
        ]);
        const result = await run(await claimWithFee(hash, hash, feeWallet.address), ownerSettings);
        expect(result).toMatchObject({ success: true, commentUpdate: { tip: { to, amount: "1000000" } } });
        expect(feesOf(result)).toEqual({ [feeWallet.address.toLowerCase()]: { token: USDC, amount: "25000", txHash: hash } });
      });

      // The order is the rule: the first transfer to a proven wallet of the author is the tip. A batch
      // built the other way round is read as a tip to the fee's recipient.
      it("rejects a batch that puts the fee first", async () => {
        const hash = batch([
          [feeWallet.address, 25_000n],
          [to, 1_000_000n]
        ]);
        expectFailure(await run(await claimWithFee(hash, hash, feeWallet.address), ownerSettings), /cannot be paid to a fee's recipient/);
      });

      it("rejects a tip sent straight to the wallet that receives the fee", async () => {
        const hash = batch([
          [feeWallet.address, 1_000_000n],
          [feeWallet.address, 25_000n]
        ]);
        expectFailure(await run(await claimWithFee(hash, hash, feeWallet.address), ownerSettings), /cannot be paid to a fee's recipient/);
      });
    });
  });

  it("charges a flat ERC-20 fee in the tipped token", async () => {
    const settings = buildSettings({ tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { amount: "500" } } }] });
    const paid = batchedTip(10n, 500n);
    const result = await run(await claimWithFee(paid, paid), settings);
    expect(result).toMatchObject({ success: true, commentUpdate: { tip: { amount: "10" } } });
    expect(feesOf(result)).toEqual({ [FEE_KEY]: { token: USDC, amount: "500", txHash: paid } });

    const unpaid = usdcTip(10n);
    expectFailure(await run(await claimWithFee(unpaid, unpaid), settings), /owes a fee of 500/);
  });

  describe("two fees", () => {
    const twoFees = buildSettings({
      tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "1" } } }]
    });
    const claimTwo = (txHash: string, feeTxHash: string, burnTxHash: string) =>
      makeRequest(tipper, { tip: { chainId: 1, txHash, feeTxHashes: { [FEE_RECIPIENT]: feeTxHash, [ZERO_ADDRESS]: burnTxHash } } });
    const feeLog = erc20Transfer(USDC, from, FEE_RECIPIENT, 25_000n);
    // What a call to the token's burn(uint256) emits: a Transfer from the holder to the zero address.
    const burnLog = erc20Transfer(USDC, from, ZERO_ADDRESS, 10_000n);
    const tipLog = erc20Transfer(USDC, from, to, 1_000_000n);
    const bothFees = (feeTxHash: string, burnTxHash: string) => ({
      [FEE_KEY]: { token: USDC, amount: "25000", txHash: feeTxHash },
      [ZERO_ADDRESS]: { token: USDC, amount: "10000", txHash: burnTxHash }
    });

    it("accepts both in the tip's transaction, each computed from the tip alone", async () => {
      const hash = chain.add(newTxHash(), { from, to: from, logs: [tipLog, burnLog, feeLog] });
      const result = await run(await claimTwo(hash, hash, hash), twoFees);
      expect(result).toMatchObject({ success: true });
      expect(feesOf(result)).toEqual(bothFees(hash, hash));
      // One transaction, held once.
      expect(community.storage.size).toBe(1);
    });

    it("accepts both in one separate transaction", async () => {
      const tipHash = usdcTip(1_000_000n);
      const feesHash = chain.add(newTxHash(), { from, to: from, logs: [feeLog, burnLog] });
      const result = await run(await claimTwo(tipHash, feesHash, feesHash), twoFees);
      expect(result).toMatchObject({ success: true });
      expect(feesOf(result)).toEqual(bothFees(feesHash, feesHash));
      expect(community.storage.size).toBe(2);
    });

    it("accepts them in two separate transactions, and one in the tip's with the other apart", async () => {
      const tipHash = usdcTip(1_000_000n);
      const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [feeLog] });
      const burnHash = chain.add(newTxHash(), { from, to: USDC, logs: [burnLog] });
      const result = await run(await claimTwo(tipHash, feeHash, burnHash), twoFees);
      expect(feesOf(result)).toEqual(bothFees(feeHash, burnHash));
      expect(community.storage.size).toBe(3);

      const tipWithFee = chain.add(newTxHash(), { from, to: from, logs: [tipLog, feeLog] });
      const otherBurn = chain.add(newTxHash(), { from, to: USDC, logs: [burnLog] });
      expect(feesOf(await run(await claimTwo(tipWithFee, tipWithFee, otherBurn), twoFees))).toEqual(bothFees(tipWithFee, otherBurn));
    });

    it("rejects a tip that paid one of the two, or listed one of the two", async () => {
      const onlyFee = chain.add(newTxHash(), { from, to: from, logs: [tipLog, feeLog] });
      expectFailure(await run(await claimTwo(onlyFee, onlyFee, onlyFee), twoFees), /owes a fee of 10000 .* to 0x0000000000000000000000000000000000000000/);

      const both = chain.add(newTxHash(), { from, to: from, logs: [tipLog, feeLog, burnLog] });
      expectFailure(await run(await claimWithFee(both, both), twoFees), /feeTxHashes has no key for that recipient/);
      expect(community.storage.size).toBe(0);
    });
  });

  describe("an ERC-721 tip", () => {
    it("is charged a flat fee in the named ERC-20", async () => {
      const settings = buildSettings({ tokens: [{ ...nft, fees: { [FEE_RECIPIENT]: { amount: "1000000", token: USDC } } }] });
      const paid = chain.add(newTxHash(), {
        from,
        to: from,
        logs: [erc721Transfer(NFT, from, to, 7n), erc20Transfer(USDC, from, FEE_RECIPIENT, 1_000_000n)]
      });
      const result = await run(await claimWithFee(paid, paid), settings);
      expect(result).toMatchObject({ success: true, commentUpdate: { tip: { type: "erc721", tokenId: "7" } } });
      expect(feesOf(result)).toEqual({ [FEE_KEY]: { token: USDC, amount: "1000000", txHash: paid } });

      const unpaid = chain.add(newTxHash(), { from, to: NFT, logs: [erc721Transfer(NFT, from, to, 8n)] });
      expectFailure(await run(await claimWithFee(unpaid, unpaid), settings), /owes a fee of 1000000/);
    });

    it("is charged a flat fee in the native coin when the fee names no token", async () => {
      const settings = buildSettings({ tokens: [{ ...nft, fees: { [FEE_RECIPIENT]: { amount: "500" } } }] });
      const tipHash = chain.add(newTxHash(), { from, to: NFT, logs: [erc721Transfer(NFT, from, to, 7n)] });
      const feeHash = chain.add(newTxHash(), { from, to: FEE_RECIPIENT, value: 500n });
      const result = await run(await claimWithFee(tipHash, feeHash), settings);
      expect(result).toMatchObject({ success: true, commentUpdate: { tip: { type: "erc721", tokenId: "7" } } });
      // No token member: the fee was paid in the native coin.
      expect(feesOf(result)).toEqual({ [FEE_KEY]: { amount: "500", txHash: feeHash } });

      expectFailure(await run(await claimWithFee(tipHash, tipHash), settings), /must be a transaction of its own/);
    });

    it("can owe one fee in the native coin and one in an ERC-20", async () => {
      const settings = buildSettings({
        tokens: [{ ...nft, fees: { [FEE_RECIPIENT]: { amount: "500" }, [ZERO_ADDRESS]: { amount: "1000", token: USDC } } }]
      });
      const tipHash = chain.add(newTxHash(), {
        from,
        to: from,
        logs: [erc721Transfer(NFT, from, to, 7n), erc20Transfer(USDC, from, ZERO_ADDRESS, 1000n)]
      });
      const feeHash = chain.add(newTxHash(), { from, to: FEE_RECIPIENT, value: 500n });
      const request = await makeRequest(tipper, {
        tip: { chainId: 1, txHash: tipHash, feeTxHashes: { [FEE_RECIPIENT]: feeHash, [ZERO_ADDRESS]: tipHash } }
      });
      expect(feesOf(await run(request, settings))).toEqual({
        [FEE_KEY]: { amount: "500", txHash: feeHash },
        [ZERO_ADDRESS]: { token: USDC, amount: "1000", txHash: tipHash }
      });
    });
  });

  describe("native coin", () => {
    const settings = buildSettings({ tokens: [{ ...native, fees: { [FEE_RECIPIENT]: { percent: "2" } } }] });
    const nativeTip = (): string => chain.add(newTxHash(), { from, to, value: 1000n });

    it("accepts a native fee as a separate direct transaction", async () => {
      const tipHash = nativeTip();
      const feeHash = chain.add(newTxHash(), { from, to: FEE_RECIPIENT, value: 20n });
      expect(await run(await claimWithFee(tipHash, feeHash), settings)).toEqual({
        success: true,
        commentUpdate: {
          tip: {
            contract: "tipping/v1",
            chainId: 1,
            txHash: tipHash,
            type: "native",
            from,
            to,
            amount: "1000",
            fees: { [FEE_KEY]: { amount: "20", txHash: feeHash } }
          }
        }
      });
    });

    it("rejects a native tip with no fee transaction, or with the tip's own hash as the fee's", async () => {
      const tipHash = nativeTip();
      expectFailure(
        await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: tipHash } }), settings),
        /feeTxHashes has no key for that recipient/
      );
      expectFailure(await run(await claimWithFee(tipHash, tipHash), settings), /must be a transaction of its own/);
    });

    it("rejects a native fee that is short, to another address, or from another wallet", async () => {
      const tipHash = nativeTip();
      const short = chain.add(newTxHash(), { from, to: FEE_RECIPIENT, value: 19n });
      const fromStranger = chain.add(newTxHash(), { from: stranger.wallet.address, to: FEE_RECIPIENT, value: 20n });
      const elsewhere = chain.add(newTxHash(), { from, to: stranger.wallet.address, value: 20n });
      for (const feeTxHash of [short, elsewhere]) {
        expectFailure(await run(await claimWithFee(tipHash, feeTxHash), settings), /owes a fee of 20 in the native coin/);
      }
      expectFailure(await run(await claimWithFee(tipHash, fromStranger), settings), /fee transaction was not sent by one of your proven wallets/);
    });

    it("takes a native tip with two native fees as three transactions", async () => {
      const twoFees = buildSettings({
        tokens: [{ ...native, fees: { [FEE_RECIPIENT]: { percent: "2" }, [ZERO_ADDRESS]: { amount: "5" } } }]
      });
      const tipHash = nativeTip();
      const feeHash = chain.add(newTxHash(), { from, to: FEE_RECIPIENT, value: 20n });
      const burnHash = chain.add(newTxHash(), { from, to: ZERO_ADDRESS, value: 5n });
      const claim = (first: string, second: string) =>
        makeRequest(tipper, { tip: { chainId: 1, txHash: tipHash, feeTxHashes: { [FEE_RECIPIENT]: first, [ZERO_ADDRESS]: second } } });

      // One native transaction goes to one address, so it cannot carry both fees.
      expectFailure(await run(await claim(feeHash, feeHash), twoFees), /owes a fee of 5 in the native coin/);

      const result = await run(await claim(feeHash, burnHash), twoFees);
      expect(feesOf(result)).toEqual({
        [FEE_KEY]: { amount: "20", txHash: feeHash },
        [ZERO_ADDRESS]: { amount: "5", txHash: burnHash }
      });
      expect(community.storage.size).toBe(3);
    });
  });
});

describe("a transaction backs one tip only", () => {
  const now = Date.UTC(2026, 0, 1) / 1000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
    return () => vi.useRealTimers();
  });

  it("rejects a second publication claiming a transaction whose first claim landed", async () => {
    const hash = usdcTip();
    const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "first" });
    expect(await run(first)).toMatchObject({ success: true });
    community.landedSignatures.add("first");

    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS * 10) * 1000);
    const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "second" });
    expectFailure(await run(second), /has already been used for a tip in this community/);
  });

  it("lets the same publication be verified again", async () => {
    const hash = usdcTip();
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "same" });
    expect(await run(request)).toMatchObject({ success: true });
    expect(await run(request)).toMatchObject({ success: true });
  });

  it("holds a transaction for a claim that has not landed yet, then releases it", async () => {
    const hash = usdcTip();
    const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "abandoned" });
    expect(await run(first)).toMatchObject({ success: true });

    const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "retry" });
    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS - 1) * 1000);
    expectFailure(await run(second), /is held for another publication/);

    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS) * 1000);
    expect(await run(second)).toMatchObject({ success: true });

    // and the transaction now belongs to the second publication
    community.landedSignatures.add("retry");
    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS * 5) * 1000);
    expectFailure(await run(first), /has already been used/);
  });

  // What the fallback does today, pinned. On a node whose pkc-js does not report its open exchanges, the
  // hold is a length of time from the claim. Nothing ties it to how long pkc-js keeps an exchange open
  // (10 minutes today), and the challenge is not asked again when pkc-js stores a publication. So if an
  // exchange outlived the hold, a second publication would pass with the same transaction and the first
  // could still be stored after it: one payment, two publications that passed.
  it("on a node that does not report its open exchanges, passes a second publication once the hold is over, whether or not the first can still land", async () => {
    const hash = usdcTip();
    const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "slow to answer" });
    const firstResult = await run(first);
    expect(firstResult).toMatchObject({ success: true, commentUpdate: { tip: { txHash: hash } } });

    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS) * 1000);
    const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "second" });
    const secondResult = await run(second);
    expect(secondResult).toMatchObject({ success: true, commentUpdate: { tip: { txHash: hash } } });

    // Both passed, with the same tip record. The transaction is now recorded for the second only.
    expect([...community.storage.values()]).toEqual([{ signature: "second", claimedAt: now + HOLD_FALLBACK_SECONDS }]);
    // If pkc-js then stored the first, the challenge would not hear of it. A third claim is refused only
    // because of the second.
    community.landedSignatures.add("slow to answer");
    const third = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "third" });
    expectFailure(await run(third), /is held for another publication/);
  });

  // A reply that passed this challenge but did not land (it failed a captcha, the exchange was cut off) is
  // too old to send again five minutes after it was signed, so the author signs a new one. The transaction
  // is still held for the first.
  it("tells the author of a re-signed reply that the transaction is held, and until when", async () => {
    const hash = usdcTip();
    const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "signed first" });
    expect(await run(first)).toMatchObject({ success: true });

    vi.setSystemTime((now + 6 * 60) * 1000);
    const resigned = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "signed again" });
    const result = await run(resigned);
    expectFailure(result, /is held for another publication/);
    expect((result as { error: string }).error).toContain(new Date((now + HOLD_FALLBACK_SECONDS) * 1000).toISOString());
    expect((result as { error: string }).error).not.toContain("already been used");
  });

  describe("when pkc-js reports its open challenge exchanges", () => {
    it("holds a transaction while the claiming publication's exchange is open, however long that is", async () => {
      community.inFlightSignatures = new Set(["exchange open"]);
      const hash = usdcTip();
      const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "exchange open" });
      expect(await run(first)).toMatchObject({ success: true });

      const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "exchange retry" });
      const held = await run(second);
      expectFailure(held, /is held for another publication/);
      expect((held as { error: string }).error).toContain("free again as soon as that exchange ends");
      expect((held as { error: string }).error).not.toContain("already been used");

      // No timer releases it: the first publication can land for as long as its exchange is open.
      vi.setSystemTime((now + HOLD_FALLBACK_SECONDS * 10) * 1000);
      expectFailure(await run(second), /is held for another publication/);
    });

    it("frees the transaction as soon as that exchange has ended without the publication landing", async () => {
      community.inFlightSignatures = new Set(["failed a captcha"]);
      const hash = usdcTip();
      const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "failed a captcha" });
      expect(await run(first)).toMatchObject({ success: true });

      community.inFlightSignatures.delete("failed a captcha");
      vi.setSystemTime((now + 1) * 1000);
      const resigned = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "signed again" });
      expect(await run(resigned)).toMatchObject({ success: true });

      // and the transaction now belongs to the second publication
      community.landedSignatures.add("signed again");
      expectFailure(await run(first), /has already been used/);
    });

    it("still refuses a transaction whose claiming publication landed and whose exchange has ended", async () => {
      community.inFlightSignatures = new Set(["landed"]);
      const hash = usdcTip();
      const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "landed" });
      expect(await run(first)).toMatchObject({ success: true });
      community.landedSignatures.add("landed");
      community.inFlightSignatures.delete("landed");

      const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "second" });
      expectFailure(await run(second), /has already been used for a tip in this community/);
    });

    it("does not hold a transaction because another publication's exchange is open", async () => {
      community.inFlightSignatures = new Set();
      const hash = usdcTip();
      const first = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "gone" });
      expect(await run(first)).toMatchObject({ success: true });
      // One publication's exchange being open does not hold a transaction claimed by another.
      community.inFlightSignatures.add("someone else");
      const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "next" });
      expect(await run(second)).toMatchObject({ success: true });
    });
  });

  it("lets only one of two simultaneous claims through", async () => {
    const hash = usdcTip();
    const a = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "a" });
    const b = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "b" });
    const results = await Promise.all([run(a), run(b)]);
    expect(results.filter((result) => "success" in result && result.success === true)).toHaveLength(1);
  });

  describe("a transaction that carried a fee", () => {
    const settings = buildSettings({ tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "2.5" } } }] });
    const tipLog = erc20Transfer(USDC, from, to, 1_000_000n);
    const feeLog = erc20Transfer(USDC, from, FEE_RECIPIENT, 25_000n);
    const claim = (txHash: string, feeTxHash: string, signature: string) =>
      makeRequest(tipper, { tip: { chainId: 1, txHash, feeTxHashes: { [FEE_RECIPIENT]: feeTxHash } }, signature });
    // The first reply lands, so its transactions are used for good.
    const land = async (txHash: string, feeTxHash: string): Promise<void> => {
      expect(await run(await claim(txHash, feeTxHash, `landed ${txHash}`), settings)).toMatchObject({ success: true });
      community.landedSignatures.add(`landed ${txHash}`);
      vi.setSystemTime((now + HOLD_FALLBACK_SECONDS * 10) * 1000);
    };
    const expectUsed = async (txHash: string, feeTxHash: string, used: string): Promise<void> => {
      const result = await run(await claim(txHash, feeTxHash, `second ${txHash} ${feeTxHash}`), settings);
      expectFailure(result, /has already been used/);
      expect((result as { error: string }).error).toContain(used);
    };

    it("cannot carry the fee of a second tip", async () => {
      const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [feeLog] });
      await land(usdcTip(1_000_000n), feeHash);
      await expectUsed(usdcTip(1_000_000n), feeHash, feeHash);
    });

    it("cannot be the tip transaction of a second tip", async () => {
      // A fee transaction that also moves the token to the author, so it could pass as a tip with its fee.
      const feeHash = chain.add(newTxHash(), { from, to: from, logs: [feeLog, tipLog] });
      await land(usdcTip(1_000_000n), feeHash);
      await expectUsed(feeHash, feeHash, feeHash);
    });

    it("cannot be claimed again in another letter case", async () => {
      const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [feeLog] });
      await land(usdcTip(1_000_000n), feeHash);
      const upperCase = `0x${feeHash.slice(2).toUpperCase()}`;
      expect(upperCase).not.toBe(feeHash);
      await expectUsed(usdcTip(1_000_000n), upperCase, feeHash);
    });

    it("is used once when the tip and its fee share it, and no second tip can take its fee from it", async () => {
      const shared = chain.add(newTxHash(), { from, to: from, logs: [tipLog, feeLog] });
      await land(shared, shared);
      expect(community.storage.size).toBe(1);
      // A used tip transaction, named as the fee transaction of another tip.
      await expectUsed(usdcTip(1_000_000n), shared, shared);
    });

    it("is used for both recipients when one transaction carries both fees", async () => {
      const twoFees = buildSettings({
        tokens: [{ ...usdc, fees: { [FEE_RECIPIENT]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "1" } } }]
      });
      const burnLog = erc20Transfer(USDC, from, ZERO_ADDRESS, 10_000n);
      const feesHash = chain.add(newTxHash(), { from, to: from, logs: [feeLog, burnLog] });
      const first = await makeRequest(tipper, {
        tip: { chainId: 1, txHash: usdcTip(1_000_000n), feeTxHashes: { [FEE_RECIPIENT]: feesHash, [ZERO_ADDRESS]: feesHash } },
        signature: "both"
      });
      expect(await run(first, twoFees)).toMatchObject({ success: true });
      community.landedSignatures.add("both");
      expect(community.storage.size).toBe(2);

      // Named under either recipient by a second tip, with the other fee paid afresh.
      const freshFee = chain.add(newTxHash(), { from, to: USDC, logs: [feeLog] });
      const freshBurn = chain.add(newTxHash(), { from, to: USDC, logs: [burnLog] });
      for (const feeTxHashes of [
        { [FEE_RECIPIENT]: feesHash, [ZERO_ADDRESS]: freshBurn },
        { [FEE_RECIPIENT]: freshFee, [ZERO_ADDRESS]: feesHash }
      ]) {
        const second = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(1_000_000n), feeTxHashes } });
        const result = await run(second, twoFees);
        expectFailure(result, /has already been used/);
        expect((result as { error: string }).error).toContain(feesHash);
      }
    });

    it("is not used up by a claim that is rejected", async () => {
      const tipHash = usdcTip(1_000_000n);
      const tooLittle = chain.add(newTxHash(), { from, to: USDC, logs: [erc20Transfer(USDC, from, FEE_RECIPIENT, 1n)] });
      expectFailure(await run(await claim(tipHash, tooLittle, "unpaid"), settings), /owes a fee/);
      expect(community.storage.size).toBe(0);

      const feeHash = chain.add(newTxHash(), { from, to: USDC, logs: [feeLog] });
      expect(await run(await claim(tipHash, feeHash, "paid"), settings)).toMatchObject({ success: true });
    });
  });

  it("does not confuse the same hash on two chain IDs", async () => {
    const tokens: TipToken[] = [usdc, { chainId: 8453, type: "erc20", address: USDC }];
    const settings = buildSettings({ tokens });
    const hash = usdcTip();

    const onMainnet = await makeRequest(tipper, { tip: { chainId: 1, txHash: hash }, signature: "mainnet" });
    expect(await run(onMainnet, settings)).toMatchObject({ success: true, commentUpdate: { tip: { chainId: 1 } } });
    community.landedSignatures.add("mainnet");

    const onBase = await makeRequest(tipper, { tip: { chainId: 8453, txHash: hash }, signature: "base" });
    expect(await run(onBase, settings)).toMatchObject({ success: true, commentUpdate: { tip: { chainId: 8453 } } });
    community.landedSignatures.add("base");

    vi.setSystemTime((now + HOLD_FALLBACK_SECONDS * 10) * 1000);
    const again = await makeRequest(tipper, { tip: { chainId: 8453, txHash: hash }, signature: "base-again" });
    expectFailure(await run(again, settings), /has already been used/);
  });

  it("does not let a transaction back a tip on another comment, in this community or in another one", async () => {
    const hash = usdcTip();
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash: hash } }))).toMatchObject({ success: true });

    // A comment CID covers the community address, so a parent in another community has another CID.
    await addParentComment(community, recipient, { cid: OTHER_PARENT_CID });
    const other = makeCommunity("12D3KooWCommunityTwo", community.storage);
    await addParentComment(other, recipient, { cid: OTHER_PARENT_CID });

    for (const target of [community, other]) {
      const request = await makeRequest(tipper, { parentCid: OTHER_PARENT_CID, tip: { chainId: 1, txHash: hash } });
      expectFailure(
        await run(request, buildSettings({ tokens: allTokens }), target),
        /tip transaction does not end with the parent binding/
      );
    }
  });
});

describe("logging", () => {
  it("logs nothing for a publication that passes without a claim", async () => {
    expect(await run(await makeRequest(tipper, {}))).toEqual({ success: true });
    expect(loggedLines(log)).toEqual([]);
  });

  it("logs the reason of a rejection, and nothing at error level", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 999_999, txHash: usdcTip() } });
    const result = await run(request);
    expectFailure(result, /does not accept tips on chain ID 999999/);
    expect(log).toHaveBeenCalledWith("rejected tip:", (result as { error: string }).error);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs an RPC failure at error level without the RPC URL", async () => {
    chain.failWith = new Error("rate limited");
    const settings = buildSettings({ tokens: allTokens, rpcUrls: "https://rpc.example/v2/SECRETKEY" });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request, settings), /Could not read the tip transaction from the chain/);
    expect(log.error).toHaveBeenCalledWith("rejected tip:", expect.stringMatching(/Could not read the tip transaction/));
    expect(loggedLines(log).join("\n")).not.toMatch(/SECRETKEY|rpc\.example/);
  });

  it("logs a chain ID mismatch at error level", async () => {
    chain.reportChainId = 11155111;
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request), /reports chain ID 11155111/);
    expect(log.error).toHaveBeenCalledWith("rejected tip:", expect.stringMatching(/reports chain ID 11155111/));
  });

  it("logs a fixed line, not the claim's text, for a malformed claim", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip(), "x\nINJECTED": 1 } });
    expectFailure(await run(request), /unknown key "x\nINJECTED"/);
    expect(log).toHaveBeenCalledWith("rejected tip:", "Invalid tip claim.");
    expect(loggedLines(log).join("\n")).not.toMatch(/INJECTED/);
  });

  it("logs a fixed line, not the author's wallet entries, when no wallet verifies", async () => {
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() }, wallets: { PRIVATE_MARKER: null } });
    expectFailure(await run(request), /PRIVATE_MARKER/);
    expect(log).toHaveBeenCalledWith("rejected tip:", "The tipper has no valid author.wallets entry.");
    expect(loggedLines(log).join("\n")).not.toMatch(/PRIVATE_MARKER/);
  });

  it("logs a fixed line, not the settings, when saved settings no longer parse", async () => {
    const settings = buildSettings({ tokens: allTokens, rpcUrls: '{"https://rpc.example/SECRETKEY": "https://a.example"}' });
    const request = await makeRequest(tipper, { tip: { chainId: 1, txHash: usdcTip() } });
    expectFailure(await run(request, settings), /Invalid tipping challenge settings/);
    expect(log.error).toHaveBeenCalledWith("rejected tip:", expect.stringMatching(/^Invalid tipping challenge settings\./));
    expect(loggedLines(log).join("\n")).not.toMatch(/SECRETKEY|rpc\.example/);
  });

  it("logs the rejection of a comment that carries its own tip field, even with no claim", async () => {
    expectFailure(await run(await withOwnTipField()), /cannot carry its own tip field/);
    expect(log).toHaveBeenCalledWith("rejected tip:", expect.stringMatching(/cannot carry its own tip field/));
  });

  it("logs a verified tip at trace level with its chain ID, hash and amount only", async () => {
    const txHash = usdcTip(7n);
    expect(await run(await makeRequest(tipper, { tip: { chainId: 1, txHash } }))).toMatchObject({ success: true });
    expect(log.trace).toHaveBeenCalledWith("verified tip:", { chainId: 1, txHash, amount: "7" });
    expect(log).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});
