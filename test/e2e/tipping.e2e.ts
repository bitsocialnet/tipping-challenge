// End to end: a real pkc-js community runs the challenge, an author publishes through pkc-js, and the
// payments are real transactions on a local anvil chain. Nothing is faked on either side, so this is where
// a change in pkc-js (the private APIs the challenge calls, how a pre-answer travels, where the verified
// result ends up) or in how an EVM node answers shows up.
//
// The client side below is written from the README alone: the helpers are its snippets, not imports from
// src/. If a snippet and the challenge disagree, a test here fails.

import { createPrivateKey, sign as signWithKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import PKC from "@pkcprotocol/pkc-js";
import { encode as encodeCbor } from "cborg";
import {
  concatHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  getAddress,
  http,
  keccak256,
  parseEther,
  stringToHex,
  type Address,
  type Hex
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import tippingChallenge, { defaultOptions, defaultPublicOptions } from "../../src/index.js";
import { compileTestTokens } from "./contracts.js";
import { E2E_CHAIN_ID } from "./global-setup.js";

const CHALLENGE_NAME = "@bitsocial/tipping-challenge";

type PKCInstance = Awaited<ReturnType<typeof PKC>>;
type Signer = Awaited<ReturnType<PKCInstance["createSigner"]>>;
type Comment = Awaited<ReturnType<PKCInstance["createComment"]>>;
type Community = Awaited<ReturnType<PKCInstance["createCommunity"]>>;

interface Author {
  signer: Signer;
  account: PrivateKeyAccount;
  wallets: Record<string, unknown>;
  // author.name: a name that resolves to the signer's key
  name?: string;
}

interface PublishResult {
  success: boolean;
  // every reason the community gave, joined: the verification's reason and each challenge's error
  why: string;
  // whether the community stored the publication as pending a moderator's approval
  pendingApproval: boolean;
  // the tip record in the comment update the community answered with, if any
  tip: Record<string, unknown> | undefined;
}

// --- the README's client snippets ---------------------------------------------------------------------

// "Wallet proofs": the exact string the wallet signs.
const getWalletMessageToSign = (authorKeyAddress: string, walletAddress: string, timestamp: number): string =>
  `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${authorKeyAddress}","walletAddress":"${walletAddress.toLowerCase()}","timestamp":${timestamp}}`;

// "Send the payment": the parent binding.
const getSuffix = (parentCid: string): Hex =>
  concatHex(["0xa1616da167", stringToHex("bso-tip"), "0x5820", keccak256(stringToHex(parentCid)), "0x002e02", `0x${"8021".repeat(8)}`]);

interface TokenEntry {
  chainId: number;
  type: string;
  address?: Address;
  minAmount?: string;
  fees?: Record<string, { percent?: string; amount?: string; token?: Address }>;
}

interface OwedFee {
  recipient: string;
  amount: bigint;
  feeToken: Address | undefined;
}

interface TipClaim {
  chainId: number;
  txHash: Hex;
  feeTxHashes?: Record<string, Hex>;
}

// "Send the payment": the fees owed under one token entry, one per recipient.
const getOwedFees = (token: TokenEntry, amount: bigint): OwedFee[] =>
  Object.entries(token.fees ?? {}).map(([recipient, fee]) => {
    if (fee.amount !== undefined) {
      return { recipient, amount: BigInt(fee.amount), feeToken: token.type === "erc721" ? fee.token : token.address };
    }
    const [whole, fraction = ""] = (fee.percent as string).split(".");
    const scaled = BigInt(whole + fraction.padEnd(4, "0"));
    return { recipient, amount: (amount * scaled) / 1_000_000n, feeToken: token.address };
  });

// "Send the payment": the claim lists every fee the tip owes.
const buildTipClaim = (chainId: number, txHash: Hex, fees: OwedFee[], feeTxHashOf: Record<string, Hex>): TipClaim => {
  if (fees.length === 0) return { chainId, txHash };
  return { chainId, txHash, feeTxHashes: Object.fromEntries(fees.map((fee) => [fee.recipient, feeTxHashOf[fee.recipient] as Hex])) };
};

// "Pick the recipient's wallet": never the user's own wallet, never a fee's recipient, `eth` first.
const pickRecipientAddress = (
  validEntries: Record<string, { address: string }>,
  userAddresses: string[],
  token: TokenEntry
): string | undefined => {
  const leftOut = new Set([...userAddresses, ...Object.keys(token.fees ?? {})].map((address) => address.toLowerCase()));
  const keys = Object.keys(validEntries)
    .filter((key) => !leftOut.has((validEntries[key] as { address: string }).address.toLowerCase()))
    .sort();
  const key = keys.includes("eth") ? "eth" : keys[0];
  return key === undefined ? undefined : (validEntries[key] as { address: string }).address;
};

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

// --- the setup -----------------------------------------------------------------------------------------

const chainRpcUrl = inject("chainRpcUrl");
const kuboRpcUrl = inject("kuboRpcUrl");

const publicClient = createPublicClient({ chain: foundry, transport: http(chainRpcUrl) });
const testClient = createTestClient({ chain: foundry, mode: "anvil", transport: http(chainRpcUrl) });
const walletOf = (account: PrivateKeyAccount) => createWalletClient({ account, chain: foundry, transport: http(chainRpcUrl) });

let dataPath: string;
let pkc: PKCInstance;
let community: Community;
let erc20: Address;
let erc721: Address;
let tokens: TokenEntry[];
// viem gives the address with its checksum. The tip record keys a fee by its recipient in lowercase.
const feeRecipient = privateKeyToAccount(generatePrivateKey()).address;
const feeKey = feeRecipient.toLowerCase();

// A name resolver that answers from memory, in place of one that reads a name service on a chain. A name
// in `namedKeys` resolves to the key it is mapped to. Any other name under .bso has no record.
const namedKeys = new Map<string, string>();
const fakeNameResolver = {
  key: "e2e-in-memory",
  provider: "e2e-in-memory",
  normalize: ({ name }: { name: string }): string => name,
  canResolve: ({ name }: { name: string }): boolean => name.endsWith(".bso"),
  resolve: async ({ name }: { name: string }): Promise<{ publicKey: string } | undefined> => {
    const publicKey = namedKeys.get(name);
    return publicKey ? { publicKey } : undefined;
  }
};

const createPkc = async (): Promise<PKCInstance> => {
  const instance = await PKC({
    nameResolvers: [fakeNameResolver],
    dataPath,
    kuboRpcClientsOptions: [kuboRpcUrl],
    pubsubKuboRpcClientsOptions: [kuboRpcUrl],
    httpRoutersOptions: [],
    publishInterval: 1000,
    updateInterval: 500
  });
  // pkc-js has no default error listener. Without one, an emitted error crashes the process.
  instance.on("error", (error: unknown) => console.error("pkc error:", error));
  return instance;
};

const startCommunity = async (target: Community): Promise<void> => {
  await target.start();
  await waitUntil("the community publishes its record", () => typeof target.updatedAt === "number");
};

// A started community that runs the tipping challenge, set up as "With pkc-js, without RPC" in the README.
const createTippingCommunity = async (
  features?: Record<string, unknown>,
  minConfirmations?: Record<string, number>,
  tokenList: TokenEntry[] = tokens
): Promise<Community> => {
  const created = await pkc.createCommunity({});
  await created.edit({
    ...(features ? { features } : {}),
    settings: {
      ...created.settings,
      challenges: [
        {
          name: CHALLENGE_NAME,
          options: {
            "tipping/v1/tokens": JSON.stringify(tokenList),
            ...(minConfirmations ? { "tipping/v1/minConfirmations": JSON.stringify(minConfirmations) } : {}),
            rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
          },
          publicOptions: ["tipping/v1/tokens", ...(minConfirmations ? ["tipping/v1/minConfirmations"] : [])]
        }
      ]
    }
  } as Parameters<Community["edit"]>[0]);
  await startCommunity(created);
  return created;
};

const waitUntil = async (what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 90_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting until ${what}`);
};

// What a comment by this author carries under `author`.
const authorFieldOf = (author: Author): Record<string, unknown> => ({
  wallets: author.wallets,
  ...(author.name ? { name: author.name } : {})
});

const createAuthor = async (name?: string): Promise<Author> => {
  const signer = await pkc.createSigner();
  if (name) namedKeys.set(name, signer.address);
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther("100") });

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await account.signMessage({ message: getWalletMessageToSign(signer.address, account.address, timestamp) });
  return {
    signer,
    account,
    wallets: { eth: { address: account.address, timestamp, signature: { signature, type: "eip191" } } },
    ...(name ? { name } : {})
  };
};

const publish = (comment: Comment): Promise<PublishResult> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no challenge verification after 90 seconds")), 90_000);
    comment.once("challengeverification", (verification) => {
      clearTimeout(timer);
      const why = [verification.reason, ...Object.values(verification.challengeErrors ?? {})].filter(Boolean).join(" | ");
      const update = (verification as { commentUpdate?: { pendingApproval?: boolean; tip?: Record<string, unknown> } }).commentUpdate;
      resolve({ success: verification.challengeSuccess, why, pendingApproval: update?.pendingApproval === true, tip: update?.tip });
    });
    comment.publish().catch((error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });

// "Find out whether the community accepts tips": the tipping challenge is the first challenge that has the
// key, whatever its value.
type PublishedChallenge = { publicOptions?: Record<string, string> };
const hasTokenList = (challenge: PublishedChallenge): boolean =>
  challenge.publicOptions != null && "tipping/v1/tokens" in challenge.publicOptions;

// Chain ID to the confirmations a claimed transaction needs there. Returns undefined when the option is
// present and not valid: the community accepts no tips then.
const parseMinConfirmations = (raw: string | undefined, tokenList: { chainId: number }[]): Record<string, number> | undefined => {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  for (const [key, value] of Object.entries(parsed)) {
    const isChainIdOfTheList = /^[1-9][0-9]*$/.test(key) && tokenList.some((token) => String(token.chainId) === key);
    if (!isChainIdOfTheList || !Number.isInteger(value) || (value as number) < 1) return undefined;
  }
  return parsed as Record<string, number>;
};

// Returns undefined when the community accepts no tips.
const getTippingConfig = (target: {
  challenges?: PublishedChallenge[];
}): { challengeIndex: number; tokens: TokenEntry[]; minConfirmations: Record<string, number> } | undefined => {
  const challengeIndex = (target.challenges ?? []).findIndex(hasTokenList);
  if (challengeIndex === -1) return undefined;
  const publicOptions = (target.challenges as PublishedChallenge[])[challengeIndex]?.publicOptions as Record<string, string>;
  try {
    const tokenList: unknown = JSON.parse(publicOptions["tipping/v1/tokens"] as string);
    if (!Array.isArray(tokenList)) return undefined;
    const minConfirmations = parseMinConfirmations(publicOptions["tipping/v1/minConfirmations"], tokenList);
    if (minConfirmations === undefined) return undefined;
    return { challengeIndex, tokens: tokenList as TokenEntry[], minConfirmations };
  } catch {
    return undefined;
  }
};

// "Wait, then publish": the claim goes under the tipping challenge's index.
const getChallengeIndex = (target: Community = community): number =>
  (getTippingConfig(target as unknown as { challenges?: PublishedChallenge[] }) as { challengeIndex: number }).challengeIndex;

const createPost = async (author: Author, target: Community = community): Promise<Comment> => {
  const post = await pkc.createComment({
    communityAddress: target.address,
    signer: author.signer,
    author: authorFieldOf(author),
    title: `post ${Math.random()}`,
    content: "a post worth tipping"
  } as Parameters<PKCInstance["createComment"]>[0]);
  const result = await publish(post);
  expect(result, result.why).toMatchObject({ success: true });
  return post;
};

const createReply = (
  author: Author,
  parent: Comment,
  claim?: TipClaim,
  { target = community }: { target?: Community } = {}
): Promise<Comment> =>
  pkc.createComment({
    communityAddress: target.address,
    signer: author.signer,
    author: authorFieldOf(author),
    parentCid: parent.cid,
    postCid: parent.postCid ?? parent.cid,
    content: `reply ${Math.random()}`,
    ...(claim ? { challengeRequest: { challengeAnswers: { [String(getChallengeIndex(target))]: JSON.stringify(claim) } } } : {})
  } as Parameters<PKCInstance["createComment"]>[0]);

// "Read a tip record": the tip is read from the comment update, never from the comment.
const readTip = async (cid: string): Promise<Record<string, unknown> | undefined> => {
  const loaded = await pkc.createComment({ cid });
  await loaded.update();
  try {
    await waitUntil("the reply's comment update arrives", () => loaded.raw.commentUpdate !== undefined);
    return (loaded.raw.commentUpdate as { tip?: Record<string, unknown> } | undefined)?.tip;
  } finally {
    await loaded.stop();
  }
};

// What an attacker does and pkc-js's own createComment refuses to: adds a top-level field to an already
// signed comment and signs it again with the field among the signed properties, so the community's
// signature check passes. pkc-js signs the CBOR of the signed properties with the author's ed25519 key.
const addSignedField = (comment: Comment, author: Author, field: Record<string, unknown>): void => {
  const signed = comment.raw.pubsubMessageToPublish as unknown as Record<string, unknown> & {
    signature: { signedPropertyNames: string[]; publicKey: string; type: string };
  };
  const forged: Record<string, unknown> = { ...signed, ...field };
  const signedPropertyNames = [...signed.signature.signedPropertyNames, ...Object.keys(field)];
  const toSign = Object.fromEntries(signedPropertyNames.filter((name) => forged[name] !== undefined).map((name) => [name, forged[name]]));

  // An ed25519 private key in PKCS#8 is this fixed prefix followed by the 32 bytes of the key.
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(author.signer.privateKey, "base64")]),
    format: "der",
    type: "pkcs8"
  });
  forged["signature"] = {
    ...signed.signature,
    signature: signWithKey(null, encodeCbor(toSign), key).toString("base64"),
    signedPropertyNames: Object.keys(toSign)
  };

  const internals = comment as unknown as {
    raw: { pubsubMessageToPublish: unknown };
    _validateSignatureHook: () => Promise<void>;
  };
  internals.raw.pubsubMessageToPublish = forged;
  // The publisher's own check before sending. The community's check is the one under test.
  internals._validateSignatureHook = async () => {};
};

// A reply that is fully signed, so a field can be added to it before it is published.
const createSignedReply = async (...args: Parameters<typeof createReply>): Promise<Comment> => {
  const reply = await createReply(...args);
  const internals = reply as unknown as { _initCommunity(): Promise<void>; _signPublicationWithCommunityFields(): Promise<void> };
  if (!reply.raw.pubsubMessageToPublish) {
    await internals._initCommunity();
    await internals._signPublicationWithCommunityFields();
  }
  return reply;
};

const mined = async (hash: Hex): Promise<Hex> => {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe("success");
  return hash;
};

const sendNative = async (from: Author, to: Address, value: bigint, parentCid: string): Promise<Hex> =>
  mined(await walletOf(from.account).sendTransaction({ to, value, data: getSuffix(parentCid) }));

const sendErc20 = async (from: Author, to: Address, amount: bigint, parentCid: string): Promise<Hex> =>
  mined(
    await walletOf(from.account).sendTransaction({
      to: erc20,
      data: concatHex([encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }), getSuffix(parentCid)])
    })
  );

const erc20ExtraAbi = [
  { type: "function", name: "burn", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  {
    type: "function",
    name: "transferMany",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address[]" },
      { name: "amounts", type: "uint256[]" }
    ],
    outputs: []
  }
] as const;

// "Pay a fee to the zero address with burn(uint256)": the call's calldata, then the suffix.
const burnErc20 = async (from: Author, amount: bigint, parentCid: string): Promise<Hex> =>
  mined(
    await walletOf(from.account).sendTransaction({
      to: erc20,
      data: concatHex([encodeFunctionData({ abi: erc20ExtraAbi, functionName: "burn", args: [amount] }), getSuffix(parentCid)])
    })
  );

// One transaction that moves the ERC-20 to several receivers, in the order given: a batch.
const sendErc20Batch = async (from: Author, transfers: [Address, bigint][], parentCid: string): Promise<Hex> =>
  mined(
    await walletOf(from.account).sendTransaction({
      to: erc20,
      data: concatHex([
        encodeFunctionData({
          abi: erc20ExtraAbi,
          functionName: "transferMany",
          args: [transfers.map(([to]) => to), transfers.map(([, amount]) => amount)]
        }),
        getSuffix(parentCid)
      ])
    })
  );

// Sends one fee as a transaction of its own, in whatever it is paid in.
const payFee = async (from: Author, fee: OwedFee, parentCid: string): Promise<Hex> => {
  if (fee.feeToken === undefined) return sendNative(from, fee.recipient as Address, fee.amount, parentCid);
  if (fee.recipient === ZERO_ADDRESS) return burnErc20(from, fee.amount, parentCid);
  return sendErc20(from, fee.recipient as Address, fee.amount, parentCid);
};

// Every fee of a token entry, each in its own transaction, as "Send the payment" tells a client: the fees
// first, then the tip.
const payFees = async (from: Author, fees: OwedFee[], parentCid: string): Promise<Record<string, Hex>> => {
  const feeTxHashOf: Record<string, Hex> = {};
  for (const fee of fees) feeTxHashOf[fee.recipient] = await payFee(from, fee, parentCid);
  return feeTxHashOf;
};

// A native coin tip with the fees the community's token entry asks for.
const tipNative = async (from: Author, to: Address, amount: bigint, parentCid: string): Promise<TipClaim> => {
  const fees = getOwedFees(tokenOfType("native"), amount);
  const feeTxHashOf = await payFees(from, fees, parentCid);
  const txHash = await sendNative(from, to, amount, parentCid);
  return buildTipClaim(E2E_CHAIN_ID, txHash, fees, feeTxHashOf);
};

const sumOf = (fees: OwedFee[]): bigint => fees.reduce((sum, fee) => sum + fee.amount, 0n);

const tokenOfType = (type: string) => tokens.find((token) => token.type === type) as (typeof tokens)[number];

beforeAll(async () => {
  dataPath = await mkdtemp(join(tmpdir(), "tipping-e2e-pkc-"));

  // The token contracts, deployed by an account that holds the whole ERC-20 supply.
  const deployer = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: deployer.address, value: parseEther("100") });
  const compiled = compileTestTokens();
  const deploy = async (contract: { abi: readonly unknown[]; bytecode: Hex }): Promise<Address> => {
    const hash = await walletOf(deployer).deployContract({ abi: contract.abi, bytecode: contract.bytecode });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    return getAddress(receipt.contractAddress as Address);
  };
  erc20 = await deploy(compiled.erc20);
  erc721 = await deploy(compiled.erc721);

  tokens = [
    { chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000", fees: { [feeRecipient]: { percent: "2" } } },
    // Two fees: one to the fee recipient, one burned.
    { chainId: E2E_CHAIN_ID, type: "erc20", address: erc20, minAmount: "1000", fees: { [feeRecipient]: { percent: "2.5" }, [ZERO_ADDRESS]: { percent: "1" } } },
    // A flat fee in the native coin on an NFT tip.
    { chainId: E2E_CHAIN_ID, type: "erc721", address: erc721, fees: { [feeRecipient]: { amount: "500" } } }
  ];

  // "With pkc-js, without RPC" in the README.
  (PKC as unknown as { challenges: Record<string, unknown> }).challenges[CHALLENGE_NAME] = tippingChallenge;
  pkc = await createPkc();
  community = await createTippingCommunity();
});

afterAll(async () => {
  await pkc?.destroy();
  if (dataPath) await rm(dataPath, { recursive: true, force: true });
});

describe("the community record", () => {
  it("gives a client the token list, the challenge's index and no confirmation numbers", () => {
    expect(getTippingConfig(community as unknown as { challenges?: PublishedChallenge[] })).toEqual({
      challengeIndex: 0,
      tokens,
      minConfirmations: {}
    });
  });

  // What a client reads from a record that this package would not have saved.
  it("gives a client no tipping config when the first challenge with the key is not valid", () => {
    const list = JSON.stringify([{ chainId: 1, type: "native" }]);
    const valid = { publicOptions: { "tipping/v1/tokens": list } };
    const withConfirmations = (value: string) => ({
      challenges: [{ publicOptions: { "tipping/v1/tokens": list, "tipping/v1/minConfirmations": value } }]
    });
    expect(getTippingConfig({})).toBeUndefined();
    expect(getTippingConfig({ challenges: [{}, valid] })).toMatchObject({ challengeIndex: 1 });
    // A later challenge is never read, even when the first one's value is empty.
    for (const first of ["", "{}", "not json"]) {
      expect(getTippingConfig({ challenges: [{ publicOptions: { "tipping/v1/tokens": first } }, valid] }), first).toBeUndefined();
    }
    expect(getTippingConfig(withConfirmations('{"1":2}'))).toMatchObject({ minConfirmations: { "1": 2 } });
    for (const invalid of ["", "x", "[]", '{"1":0}', '{"1":1.5}', '{"1":"2"}', '{"01":2}', '{"5":2}']) {
      expect(getTippingConfig(withConfirmations(invalid)), invalid).toBeUndefined();
    }
  });

  it("publishes the token list, with each fee under its recipient, and keeps the RPC URLs private", () => {
    const challenge = (community.challenges ?? [])[getChallengeIndex()] as { publicOptions?: Record<string, string> };
    expect(JSON.parse(challenge.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
    expect(Object.keys(challenge.publicOptions ?? {})).toEqual(["tipping/v1/tokens"]);
    expect(JSON.stringify(community.challenges)).not.toContain(chainRpcUrl);
  });

  // pkc-js does not run a challenge for an author its exclude matches, so that author's paid tip would be
  // accepted unverified and never recorded.
  it("refuses to save exclude on the challenge", async () => {
    const current = community.settings?.challenges?.[0] as Record<string, unknown>;
    const excluding = { ...current, exclude: [{ roles: ["moderator"] }] };
    const error = await community
      .edit({ settings: { ...community.settings, challenges: [excluding] } } as Parameters<Community["edit"]>[0])
      .then(
        () => undefined,
        (e: unknown) => e as { details?: unknown }
      );
    // pkc-js wraps the challenge's own message in the details of its error.
    expect(JSON.stringify(error?.details)).toContain("exclude cannot be set on the tipping challenge");
    expect(community.settings?.challenges?.[0]?.exclude).toBeUndefined();
  });

  // pkc-js publishes a public option that is an empty string, and a client reads a record that has the
  // option present and not valid as "no tips", while the challenge would accept them with 1 confirmation.
  it("refuses to save an empty tipping/v1/minConfirmations, so a client never reads one", async () => {
    const current = community.settings?.challenges?.[0] as { options: Record<string, string>; publicOptions: string[] };
    const empty = {
      ...current,
      options: { ...current.options, "tipping/v1/minConfirmations": "" },
      publicOptions: [...current.publicOptions, "tipping/v1/minConfirmations"]
    };
    const error = await community
      .edit({ settings: { ...community.settings, challenges: [empty] } } as Parameters<Community["edit"]>[0])
      .then(
        () => undefined,
        (e: unknown) => e as { details?: unknown }
      );
    expect(JSON.stringify(error?.details)).toContain("tipping/v1/minConfirmations is empty");
    const published = (community.challenges ?? [])[0]?.publicOptions ?? {};
    expect("tipping/v1/minConfirmations" in published).toBe(false);
    expect(getTippingConfig(community as unknown as { challenges?: PublishedChallenge[] })).toMatchObject({ minConfirmations: {} });
  });

  // validateChallengeSettings also runs when a community starts, and pkc-js reports a failure there without
  // stopping the community. The settings are saved here by the challenge with its settings check taken
  // away, as a version of this package from before the check would have saved them.
  it("still starts and verifies tips for a community that saved an empty tipping/v1/minConfirmations before it was refused", async () => {
    const name = "tipping-challenge-from-before-the-empty-check";
    const registry = (PKC as unknown as { challenges: Record<string, unknown> }).challenges;
    registry[name] = (args: Parameters<typeof tippingChallenge>[0]) => {
      const { validateChallengeSettings: _removed, ...file } = tippingChallenge(args);
      return file;
    };
    const created = await pkc.createCommunity({});
    await created.edit({
      settings: {
        ...created.settings,
        challenges: [
          {
            name,
            options: {
              "tipping/v1/tokens": JSON.stringify(tokens),
              "tipping/v1/minConfirmations": "",
              rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
            },
            publicOptions: ["tipping/v1/tokens"]
          }
        ]
      }
    } as Parameters<Community["edit"]>[0]);

    // The upgrade: the same settings, now read by the challenge that has the check.
    registry[name] = tippingChallenge;
    const errors: string[] = [];
    created.on("error", (error: unknown) => errors.push(JSON.stringify(error, Object.getOwnPropertyNames(error as object))));
    await startCommunity(created);
    await waitUntil("pkc-js reports the empty option", () => errors.some((error) => error.includes("tipping/v1/minConfirmations is empty")));

    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient, created);
    const amount = parseEther("1");
    const claim = await tipNative(tipper, recipient.account.address, amount, post.cid as string);
    const reply = await createReply(tipper, post, claim, { target: created });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true, tip: { txHash: claim.txHash, amount: amount.toString() } });
    await created.stop();
  });

  it("refuses to save a token list that breaks the contract", async () => {
    const current = community.settings?.challenges?.[0] as { options: Record<string, string> };
    const broken = { ...current, options: { ...current.options, "tipping/v1/tokens": JSON.stringify([{ chainId: "1", type: "native" }]) } };
    await expect(
      community.edit({ settings: { ...community.settings, challenges: [broken] } } as Parameters<Community["edit"]>[0])
    ).rejects.toThrow();
    expect(JSON.parse((community.challenges ?? [])[0]?.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
  });
});

describe("the default setup", () => {
  // "With pkc-js, without RPC" in the README: the exported defaults, with the owner's own fee added as the
  // second fee of each entry. Nothing is read from a chain when settings are saved, and chain ID 1 has a
  // built-in RPC, so a real community takes the edit as it is.
  it("is saved by a real community and published for clients to read", async () => {
    const owner = privateKeyToAccount(generatePrivateKey()).address;
    const withOwner = (JSON.parse(defaultOptions["tipping/v1/tokens"] as string) as TokenEntry[]).map((token) => ({
      ...token,
      fees: { ...token.fees, [owner]: { percent: "2.5" } }
    }));
    const created = await pkc.createCommunity({});
    await created.edit({
      settings: {
        ...created.settings,
        challenges: [{ name: CHALLENGE_NAME, options: { ...defaultOptions, "tipping/v1/tokens": JSON.stringify(withOwner) }, publicOptions: defaultPublicOptions }]
      }
    } as Parameters<Community["edit"]>[0]);

    const published = JSON.parse((created.challenges ?? [])[0]?.publicOptions?.["tipping/v1/tokens"] as string) as TokenEntry[];
    expect(published).toEqual(withOwner);
    // The default setup lists tipping/v1/minConfirmations as public and does not set it: nothing is published for it.
    expect(defaultPublicOptions).toContain("tipping/v1/minConfirmations");
    expect(Object.keys((created.challenges ?? [])[0]?.publicOptions ?? {})).toEqual(["tipping/v1/tokens"]);
    expect(published.map((token) => Object.keys(token.fees ?? {}).length)).toEqual([2, 2]);
    // What a client computes from it: 2.5% to each recipient of the native entry, on its smallest tip.
    expect(getOwedFees(published[0] as TokenEntry, BigInt(published[0]?.minAmount as string)).map((fee) => fee.amount)).toEqual([
      2_500_000_000_000n,
      2_500_000_000_000n
    ]);
  });
});

describe("a token list with a percentage fee", () => {
  // A tip for which a fee comes to 0 is rejected, so the list must not let such a tip in.
  it("is refused when the entry has no minAmount, or one on which the fee comes to 0", async () => {
    const current = community.settings?.challenges?.[0] as { options: Record<string, string> };
    for (const [minAmount, message] of [
      [undefined, "minAmount is required because the entry has a percentage fee"],
      ["49", "comes to 0"]
    ] as const) {
      const list = [{ chainId: E2E_CHAIN_ID, type: "native", ...(minAmount ? { minAmount } : {}), fees: { [feeRecipient]: { percent: "2" } } }];
      const edited = { ...current, options: { ...current.options, "tipping/v1/tokens": JSON.stringify(list) } };
      const error = await community
        .edit({ settings: { ...community.settings, challenges: [edited] } } as Parameters<Community["edit"]>[0])
        .then(
          () => undefined,
          (e: unknown) => e as { details?: unknown }
        );
      expect(JSON.stringify(error?.details)).toContain(message);
      expect(JSON.parse((community.challenges ?? [])[0]?.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
    }
  });
});

describe("a reply without a tip", () => {
  it("is published as usual and carries no tip", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const reply = await createReply(tipper, post);
    const result = await publish(reply);

    expect(result, result.why).toMatchObject({ success: true });
    expect(await readTip(reply.cid as string)).toBeUndefined();
  });
});

describe("a verified tip", () => {
  it("shows a native coin tip, with its fee, in the reply's comment update", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const parentCid = post.cid as string;

    const amount = parseEther("1");
    const fees = getOwedFees(tokenOfType("native"), amount);
    const fee = (fees[0] as OwedFee).amount;
    const before = await publicClient.getBalance({ address: recipient.account.address });
    // The fee first, then the tip, as the README tells a client.
    const feeTxHash = await sendNative(tipper, feeRecipient, fee, parentCid);
    const txHash = await sendNative(tipper, recipient.account.address, amount, parentCid);

    const reply = await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, txHash, fees, { [feeRecipient]: feeTxHash }));
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });

    expect(await readTip(reply.cid as string)).toEqual({
      contract: "tipping/v1",
      chainId: E2E_CHAIN_ID,
      txHash,
      type: "native",
      from: tipper.account.address,
      to: recipient.account.address,
      amount: amount.toString(),
      fees: { [feeKey]: { amount: fee.toString(), txHash: feeTxHash } }
    });
    // The money really moved: the whole tip reached the recipient, and the fee was paid on top of it.
    expect((await publicClient.getBalance({ address: recipient.account.address })) - before).toBe(amount);
    expect(await publicClient.getBalance({ address: feeRecipient })).toBeGreaterThanOrEqual(fee);
  });

  it("shows an ERC-20 tip whose transfer calldata is followed by the parent binding", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const parentCid = post.cid as string;

    const amount = 4_000_000n;
    const fees = getOwedFees(tokenOfType("erc20"), amount);
    expect(fees.map((fee) => fee.amount)).toEqual([100_000n, 40_000n]);
    await fundErc20(tipper.account.address, amount + sumOf(fees));
    const supplyBefore = await erc20BalanceOf(ZERO_ADDRESS);

    // One fee is a transfer to the fee recipient. The other is burned with burn(uint256), since this token
    // reverts on a transfer to the zero address.
    const feeTxHashOf = await payFees(tipper, fees, parentCid);
    const txHash = await sendErc20(tipper, recipient.account.address, amount, parentCid);

    const reply = await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, txHash, fees, feeTxHashOf));
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });

    expect(await readTip(reply.cid as string)).toEqual({
      contract: "tipping/v1",
      chainId: E2E_CHAIN_ID,
      txHash,
      type: "erc20",
      token: erc20,
      from: tipper.account.address,
      to: recipient.account.address,
      amount: amount.toString(),
      fees: {
        [feeKey]: { token: erc20, amount: "100000", txHash: feeTxHashOf[feeRecipient] },
        [ZERO_ADDRESS]: { token: erc20, amount: "40000", txHash: feeTxHashOf[ZERO_ADDRESS] }
      }
    });
    expect(await erc20BalanceOf(recipient.account.address)).toBe(amount);
    expect(await erc20BalanceOf(feeRecipient)).toBeGreaterThanOrEqual(100_000n);
    // Burned, not parked: nothing arrived at the zero address, and the tipper holds nothing more.
    expect(await erc20BalanceOf(ZERO_ADDRESS)).toBe(supplyBefore);
    expect(await erc20BalanceOf(tipper.account.address)).toBe(0n);
  });

  // A batch: the tip's transfer first, then both fees, in one transaction. The claim lists each fee with
  // the tip's own hash, and a claim that leaves a recipient out is rejected, with no fallback to txHash.
  it("shows an ERC-20 tip that carries both fees in its own transaction, once the claim lists them", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const parentCid = post.cid as string;

    const amount = 2_000_000n;
    const fees = getOwedFees(tokenOfType("erc20"), amount);
    await fundErc20(tipper.account.address, amount + sumOf(fees));
    // This token cannot move to the zero address in a transfer, so the burned fee goes in its own
    // transaction and the other fee shares the tip's.
    const [toRecipient, burned] = fees as [OwedFee, OwedFee];
    const burnTxHash = await burnErc20(tipper, burned.amount, parentCid);
    const txHash = await sendErc20Batch(
      tipper,
      [
        [recipient.account.address, amount],
        [feeRecipient, toRecipient.amount]
      ],
      parentCid
    );

    const incomplete = await publish(await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash, feeTxHashes: { [ZERO_ADDRESS]: burnTxHash } }));
    expect(incomplete.success).toBe(false);
    expect(incomplete.why).toContain("feeTxHashes has no key for that recipient");
    const none = await publish(await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash }));
    expect(none.success).toBe(false);
    expect(none.why).toContain("feeTxHashes has no key for that recipient");

    // The same payment, with the key added.
    const claim = buildTipClaim(E2E_CHAIN_ID, txHash, fees, { [feeRecipient]: txHash, [ZERO_ADDRESS]: burnTxHash });
    const reply = await createReply(tipper, post, claim);
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });
    expect(await readTip(reply.cid as string)).toMatchObject({
      txHash,
      amount: amount.toString(),
      fees: {
        [feeKey]: { token: erc20, amount: toRecipient.amount.toString(), txHash },
        [ZERO_ADDRESS]: { token: erc20, amount: burned.amount.toString(), txHash: burnTxHash }
      }
    });
  });

  it("shows an ERC-721 tip with its token ID, and its flat fee in the native coin", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const tokenId = 4242n;

    await mined(
      await walletOf(tipper.account).writeContract({
        address: erc721,
        abi: [{ type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }], outputs: [] }],
        functionName: "mint",
        args: [tokenId]
      })
    );
    const txHash = await mined(
      await walletOf(tipper.account).sendTransaction({
        to: erc721,
        data: concatHex([
          encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [tipper.account.address, recipient.account.address, tokenId] }),
          getSuffix(post.cid as string)
        ])
      })
    );

    const fees = getOwedFees(tokenOfType("erc721"), 0n);
    expect(fees).toEqual([{ recipient: feeRecipient, amount: 500n, feeToken: undefined }]);
    const feeTxHashOf = await payFees(tipper, fees, post.cid as string);

    const reply = await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, txHash, fees, feeTxHashOf));
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });

    expect(await readTip(reply.cid as string)).toEqual({
      contract: "tipping/v1",
      chainId: E2E_CHAIN_ID,
      txHash,
      type: "erc721",
      token: erc721,
      from: tipper.account.address,
      to: recipient.account.address,
      tokenId: tokenId.toString(),
      fees: { [feeKey]: { amount: "500", txHash: feeTxHashOf[feeRecipient] } }
    });
  });
});

describe("a tip that does not verify", () => {
  it("rejects the reply when the fee was not paid", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const amount = parseEther("1");
    const txHash = await sendNative(tipper, recipient.account.address, amount, post.cid as string);
    // A fee transaction that pays one unit too little.
    const fees = getOwedFees(tokenOfType("native"), amount);
    const short = await sendNative(tipper, feeRecipient, (fees[0] as OwedFee).amount - 1n, post.cid as string);
    const result = await publish(await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, txHash, fees, { [feeRecipient]: short })));

    expect(result.success).toBe(false);
    expect(result.why).toContain("This tip owes a fee of");
  });

  it("rejects a payment made for another comment", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const otherPost = await createPost(recipient);

    const claim = await tipNative(tipper, recipient.account.address, 1000n, otherPost.cid as string);
    const result = await publish(await createReply(tipper, post, claim));

    expect(result.success).toBe(false);
    expect(result.why).toContain("parent binding");
  });

  it("rejects somebody else's payment", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const stranger = await createAuthor();
    const post = await createPost(recipient);

    const claim = await tipNative(stranger, recipient.account.address, 1000n, post.cid as string);
    const result = await publish(await createReply(tipper, post, claim));

    expect(result.success).toBe(false);
    expect(result.why).toContain("not sent by one of your proven wallets");
  });
});

describe("an author whose wallet receives a fee", () => {
  // The community's owner receives the fee at one wallet and proves a second one. A tip paid to the first
  // is rejected: a tip and a fee to one address could be told apart only by trusting the community. The
  // README's wallet rule sends a client to the second.
  it("cannot be tipped at that wallet, and is tipped at another one with every fee paid", async () => {
    const owner = await createAuthor();
    const feeWallet = owner.account.address;
    const second = privateKeyToAccount(generatePrivateKey());
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await second.signMessage({ message: getWalletMessageToSign(owner.signer.address, second.address, timestamp) });
    // `eth` is the wallet that receives the fee, so a client that ignored the rule would pay it.
    owner.wallets = { ...owner.wallets, other: { address: second.address, timestamp, signature: { signature, type: "eip191" } } };

    const entry: TokenEntry = { chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000", fees: { [feeWallet]: { percent: "2" } } };
    const owned = await createTippingCommunity(undefined, undefined, [entry]);
    const tipper = await createAuthor();
    const post = await createPost(owner, owned);
    const parentCid = post.cid as string;
    const fees = getOwedFees(entry, 1000n);

    // Tip and fee as two sends to the wallet that receives the fee.
    const wrongFee = await sendNative(tipper, feeWallet, (fees[0] as OwedFee).amount, parentCid);
    const wrongTip = await sendNative(tipper, feeWallet, 1000n, parentCid);
    const wrongReply = await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, wrongTip, fees, { [feeWallet]: wrongFee }), { target: owned });
    const rejected = await publish(wrongReply);
    expect(rejected.success).toBe(false);
    expect(rejected.why).toContain("A tip cannot be paid to a fee's recipient");
    expect(wrongReply.cid).toBeUndefined();

    // What the README's client does: leave out the wallet that receives a fee.
    const picked = pickRecipientAddress(owner.wallets as Record<string, { address: string }>, [tipper.account.address], entry);
    expect(picked).toBe(second.address);
    const feeTxHashOf = await payFees(tipper, fees, parentCid);
    const txHash = await sendNative(tipper, picked as Address, 1000n, parentCid);
    const reply = await createReply(tipper, post, buildTipClaim(E2E_CHAIN_ID, txHash, fees, feeTxHashOf), { target: owned });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });
    expect(await readTip(reply.cid as string)).toMatchObject({
      txHash,
      to: second.address,
      amount: "1000",
      fees: { [feeWallet.toLowerCase()]: { amount: "20", txHash: feeTxHashOf[feeWallet] } }
    });
  });
});

describe("a comment that carries its own tip field", () => {
  const forged = { contract: "tipping/v1", chainId: E2E_CHAIN_ID, txHash: `0x${"ab".repeat(32)}`, type: "native", amount: "1" };

  it("is rejected, with or without a claim", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const withoutClaim = await createSignedReply(tipper, post);
    addSignedField(withoutClaim, tipper, { tip: forged });
    const first = await publish(withoutClaim);
    expect(first.success).toBe(false);
    expect(first.why).toContain("cannot carry its own tip field");

    const claim = await tipNative(tipper, recipient.account.address, 1000n, post.cid as string);
    const withClaim = await createSignedReply(tipper, post, claim);
    addSignedField(withClaim, tipper, { tip: forged });
    const second = await publish(withClaim);
    expect(second.success).toBe(false);
    expect(second.why).toContain("cannot carry its own tip field");

    // The rejected claim did not use up the payment.
    const third = await publish(await createReply(tipper, post, claim));
    expect(third, third.why).toMatchObject({ success: true });
  });
});

describe("a community that hides authors", () => {
  // Such a community replaces each author's identity with an alias: the comment it stores and serves has
  // the alias's key and no author.wallets, so a tip it accepted could never be displayed. pkc-js runs the
  // challenge's settings check on every edit, with the community as the edit leaves it, so the two settings
  // cannot be combined in either order.
  // Built when a test runs: the token list and the chain's URL are set up in beforeAll.
  const tippingChallenge = (): Record<string, unknown> => ({
    name: CHALLENGE_NAME,
    options: {
      "tipping/v1/tokens": JSON.stringify(tokens),
      rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
    },
    publicOptions: ["tipping/v1/tokens"]
  });
  const editError = (target: Community, edit: Record<string, unknown>): Promise<{ details?: unknown } | undefined> =>
    target.edit(edit as Parameters<Community["edit"]>[0]).then(
      () => undefined,
      (e: unknown) => e as { details?: unknown }
    );
  const refusal = "the tipping challenge cannot be used while features.pseudonymityMode is set";

  it("refuses to hide authors in a community that runs the tipping challenge", async () => {
    const created = await pkc.createCommunity({});
    await created.edit({ settings: { ...created.settings, challenges: [tippingChallenge()] } } as Parameters<Community["edit"]>[0]);

    const error = await editError(created, { features: { pseudonymityMode: "per-author" } });
    expect(JSON.stringify(error?.details)).toContain(refusal);
    expect(created.features?.pseudonymityMode).toBeUndefined();
  });

  it("refuses to add the tipping challenge to a community that hides authors", async () => {
    const created = await pkc.createCommunity({});
    await created.edit({ features: { pseudonymityMode: "per-author" } } as Parameters<Community["edit"]>[0]);

    const error = await editError(created, { settings: { ...created.settings, challenges: [tippingChallenge()] } });
    expect(JSON.stringify(error?.details)).toContain(refusal);
    expect((created.settings?.challenges ?? []).some((challenge) => challenge.name === CHALLENGE_NAME)).toBe(false);
  });

  it("refuses an edit that sets both at once", async () => {
    const created = await pkc.createCommunity({});
    const error = await editError(created, {
      features: { pseudonymityMode: "per-reply" },
      settings: { ...created.settings, challenges: [tippingChallenge()] }
    });
    expect(JSON.stringify(error?.details)).toContain(refusal);
  });
});

describe("the community's other challenges", () => {
  // pkc-js runs the challenge's settings check on every edit, with the community as the edit leaves it and
  // the challenge's place in settings.challenges. So these hold whichever challenge the edit changes.
  const tipping = (tokenList: TokenEntry[] = tokens): Record<string, unknown> => ({
    name: CHALLENGE_NAME,
    options: { "tipping/v1/tokens": JSON.stringify(tokenList), rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl }) },
    publicOptions: ["tipping/v1/tokens"]
  });
  const question = (exclude?: unknown): Record<string, unknown> => ({
    name: "question",
    options: { question: "What is the password?", answer: "right" },
    ...(exclude !== undefined ? { exclude } : {})
  });
  const setChallenges = (target: Community, challenges: unknown[]): Promise<{ details?: unknown } | undefined> =>
    target.edit({ settings: { ...target.settings, challenges } } as Parameters<Community["edit"]>[0]).then(
      () => undefined,
      (e: unknown) => e as { details?: unknown }
    );
  const savedChallenges = (target: Community): unknown => JSON.parse(JSON.stringify(target.settings?.challenges ?? []));

  describe("an exclude on another challenge that names the tipping challenge", () => {
    const refusal = "The tipping challenge succeeds for every publication that carries no tip";

    // Why it is refused. The same challenge, registered under another name with its settings check taken
    // away, shows what such a setup does: the tipping challenge succeeds for a post with no claim, the
    // exclude then excuses the author from the question, and a wrong answer is accepted.
    it("would let every author who does not tip skip that challenge", async () => {
      const uncheckedName = "tipping-challenge-without-its-settings-check";
      (PKC as unknown as { challenges: Record<string, unknown> }).challenges[uncheckedName] = (args: Parameters<typeof tippingChallenge>[0]) => {
        const { validateChallengeSettings: _removed, ...file } = tippingChallenge(args);
        return file;
      };
      const postTo = async (target: Community, answers: Record<string, string>): Promise<PublishResult> => {
        const author = await createAuthor();
        return publish(
          await pkc.createComment({
            communityAddress: target.address,
            signer: author.signer,
            title: `post ${Math.random()}`,
            content: "no tip here",
            challengeRequest: { challengeAnswers: answers }
          } as Parameters<PKCInstance["createComment"]>[0])
        );
      };

      // Without the exclude, the question is asked of everyone.
      const guarded = await pkc.createCommunity({});
      expect(await setChallenges(guarded, [{ ...tipping(), name: uncheckedName }, question()])).toBeUndefined();
      await startCommunity(guarded);
      const wrong = await postTo(guarded, { "1": "wrong" });
      expect(wrong.success).toBe(false);

      // With it, a post with no claim and a wrong answer is accepted.
      const open = await pkc.createCommunity({});
      expect(await setChallenges(open, [{ ...tipping(), name: uncheckedName }, question([{ challenges: [0] }])])).toBeUndefined();
      await startCommunity(open);
      const excused = await postTo(open, { "1": "wrong" });
      expect(excused, excused.why).toMatchObject({ success: true });
    });

    it("is refused when an edit adds it, and the saved settings are unchanged", async () => {
      const created = await pkc.createCommunity({});
      expect(await setChallenges(created, [tipping(), question()])).toBeUndefined();
      const before = savedChallenges(created);

      const error = await setChallenges(created, [tipping(), question([{ challenges: [0] }])]);
      expect(JSON.stringify(error?.details)).toContain("settings.challenges[1] has an exclude item whose challenges lists 0");
      expect(JSON.stringify(error?.details)).toContain(refusal);
      expect(savedChallenges(created)).toEqual(before);
    });

    it("is refused when an edit adds the tipping challenge to a community that already has it", async () => {
      const created = await pkc.createCommunity({});
      // Index 1 names nothing yet: the question is the community's only challenge.
      expect(await setChallenges(created, [question([{ challenges: [1] }])])).toBeUndefined();
      const before = savedChallenges(created);

      const error = await setChallenges(created, [question([{ challenges: [1] }]), tipping()]);
      expect(JSON.stringify(error?.details)).toContain("settings.challenges[0] has an exclude item whose challenges lists 1");
      expect(savedChallenges(created)).toEqual(before);
    });

    it("is refused when an edit reorders the challenges so that an existing exclude now points at the tipping challenge", async () => {
      const created = await pkc.createCommunity({});
      // The exclude names index 0, which is a second question. The tipping challenge is at index 2.
      const excluding = question([{ challenges: [0] }]);
      expect(await setChallenges(created, [question(), excluding, tipping()])).toBeUndefined();
      const before = savedChallenges(created);

      const error = await setChallenges(created, [tipping(), excluding, question()]);
      expect(JSON.stringify(error?.details)).toContain("settings.challenges[1] has an exclude item whose challenges lists 0");
      expect(savedChallenges(created)).toEqual(before);
    });
  });

  describe("a second tipping challenge", () => {
    const refusal = "settings.challenges[0] and settings.challenges[1] are both tipping challenges";
    const otherTokens = (): TokenEntry[] => [{ chainId: E2E_CHAIN_ID, type: "erc721", address: erc721 }];

    it("is refused when an edit sets two at once", async () => {
      const created = await pkc.createCommunity({});
      const before = savedChallenges(created);
      const error = await setChallenges(created, [tipping(), tipping(otherTokens())]);
      expect(JSON.stringify(error?.details)).toContain(refusal);
      expect(savedChallenges(created)).toEqual(before);
    });

    it("is refused when an edit adds one to a community that has one, and the saved settings are unchanged", async () => {
      const created = await pkc.createCommunity({});
      expect(await setChallenges(created, [tipping()])).toBeUndefined();
      const before = savedChallenges(created);

      const error = await setChallenges(created, [tipping(), tipping(otherTokens())]);
      expect(JSON.stringify(error?.details)).toContain(refusal);
      expect(savedChallenges(created)).toEqual(before);
      expect(JSON.parse((created.challenges ?? [])[0]?.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
    });
  });
});

describe("pendingApproval on the tipping challenge", () => {
  // pkc-js sends a publication to pending approval when a challenge that has pendingApproval set returns
  // success. The tipping challenge returns success for every comment that carries no claim, so the flag
  // holds every post and reply in the community, not only tip replies. These tests pin that down, and what
  // happens to a claimed transaction while its reply is pending, disapproved, and purged.
  const feeFree = (): TokenEntry[] => [{ chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000" }];
  const PURGE_AFTER_SECONDS = 4;
  let held: Community;
  let moderator: Author;
  let recipient: Author;
  let post: Comment;

  const moderate = async (cid: string, commentModeration: Record<string, unknown>): Promise<void> => {
    const moderation = await pkc.createCommentModeration({
      communityAddress: held.address,
      commentCid: cid,
      commentModeration,
      signer: moderator.signer
    } as Parameters<PKCInstance["createCommentModeration"]>[0]);
    const result = await publish(moderation as unknown as Comment);
    expect(result, result.why).toMatchObject({ success: true });
  };
  const tipTo = async (tipper: Author): Promise<TipClaim> => ({
    chainId: E2E_CHAIN_ID,
    txHash: await sendNative(tipper, recipient.account.address, 1000n, post.cid as string)
  });

  beforeAll(async () => {
    moderator = await createAuthor();
    held = await pkc.createCommunity({});
    await held.edit({
      roles: { [moderator.signer.address]: { role: "moderator" } },
      // Disapproved comments are deleted a few seconds after the disapproval: long enough for a test to
      // publish while one is still stored.
      settings: {
        ...held.settings,
        purgeDisapprovedCommentsOlderThan: PURGE_AFTER_SECONDS,
        challenges: [
          {
            name: CHALLENGE_NAME,
            pendingApproval: true,
            options: { "tipping/v1/tokens": JSON.stringify(feeFree()), rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl }) },
            publicOptions: ["tipping/v1/tokens"]
          }
        ]
      }
    } as Parameters<Community["edit"]>[0]);
    await startCommunity(held);

    recipient = await createAuthor();
    post = await pkc.createComment({
      communityAddress: held.address,
      signer: recipient.signer,
      author: { wallets: recipient.wallets },
      title: `post ${Math.random()}`,
      content: "a post worth tipping"
    } as Parameters<PKCInstance["createComment"]>[0]);
  });

  it("holds a post that carries no claim", async () => {
    const result = await publish(post);
    expect(result, result.why).toMatchObject({ success: true, pendingApproval: true });
    expect(result.tip).toBeUndefined();
    // Nobody can reply to a comment that is pending, so the moderator approves it for the tests below.
    await moderate(post.cid as string, { approved: true });
  });

  it("holds a reply that carries no claim", async () => {
    const author = await createAuthor();
    const result = await publish(await createReply(author, post, undefined, { target: held }));
    expect(result, result.why).toMatchObject({ success: true, pendingApproval: true });
    expect(result.tip).toBeUndefined();
  });

  it("rejects a reply with a bad claim, and does not hold it", async () => {
    const tipper = await createAuthor();
    // A payment made for another comment.
    const txHash = await sendNative(tipper, recipient.account.address, 1000n, "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG");
    const reply = await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash }, { target: held });
    const result = await publish(reply);
    expect(result.success).toBe(false);
    expect(result.pendingApproval).toBe(false);
    expect(result.why).toContain("parent binding");
    expect(reply.cid).toBeUndefined();
  });

  it("holds a reply with a valid tip, and shows the tip once a moderator approves it", async () => {
    const tipper = await createAuthor();
    const claim = await tipTo(tipper);
    const reply = await createReply(tipper, post, claim, { target: held });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true, pendingApproval: true });
    // The tip record is already in the comment update the community answers with.
    expect(result.tip).toMatchObject({ contract: "tipping/v1", txHash: claim.txHash, amount: "1000" });

    // A pending reply uses its transaction: a second reply that claims it is rejected.
    const second = await publish(await createReply(tipper, post, claim, { target: held }));
    expect(second.success).toBe(false);
    expect(second.why).toContain("already been used");

    await moderate(reply.cid as string, { approved: true });
    expect(await readTip(reply.cid as string)).toMatchObject({ contract: "tipping/v1", txHash: claim.txHash, amount: "1000" });
  });

  const isStored = (cid: string): boolean =>
    (held as unknown as { _dbHandler: { queryComment(cid: string): unknown } })._dbHandler.queryComment(cid) !== undefined;

  // pkc-js keeps a disapproved comment when the moderation says more than `approved: false`, here a
  // reason, and deletes it after settings.purgeDisapprovedCommentsOlderThan.
  it("keeps the transaction of a disapproved reply used while the reply is stored, and frees it once the reply is purged", async () => {
    const tipper = await createAuthor();
    const claim = await tipTo(tipper);
    const reply = await createReply(tipper, post, claim, { target: held });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true, pendingApproval: true });
    const cid = reply.cid as string;
    expect(isStored(cid)).toBe(true);

    await moderate(cid, { approved: false, reason: "not this one" });
    const whileStored = await publish(await createReply(tipper, post, claim, { target: held }));
    expect(isStored(cid)).toBe(true);
    expect(whileStored.success).toBe(false);
    expect(whileStored.why).toContain("already been used");

    // pkc-js deletes the disapproved reply. The payment can then back a new reply.
    await waitUntil("pkc-js purges the disapproved reply", () => !isStored(cid));
    const accepted = await publish(await createReply(tipper, post, claim, { target: held }));
    expect(accepted, accepted.why).toMatchObject({ success: true, pendingApproval: true });
    expect(accepted.tip).toMatchObject({ txHash: claim.txHash, amount: "1000" });
  });

  // A moderation that says only `approved: false` makes pkc-js delete the comment at once.
  it("frees the transaction at once when a plain disapproval makes pkc-js delete the reply", async () => {
    const tipper = await createAuthor();
    const claim = await tipTo(tipper);
    const reply = await createReply(tipper, post, claim, { target: held });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true, pendingApproval: true });

    await moderate(reply.cid as string, { approved: false });
    expect(isStored(reply.cid as string)).toBe(false);

    const accepted = await publish(await createReply(tipper, post, claim, { target: held }));
    expect(accepted, accepted.why).toMatchObject({ success: true, pendingApproval: true });
    expect(accepted.tip).toMatchObject({ txHash: claim.txHash, amount: "1000" });
  });
});

describe("tips to and from the community's owner, admins and moderators", () => {
  // The challenge has no code that looks at roles, so a tip to or from a role holder should be verified,
  // recorded and displayed like any other. pkc-js treats role holders differently in several places, so
  // this is run in a real community.
  const roleNames = ["owner", "admin", "moderator"] as const;
  // A moderator whose role is given to a name, not to a key. pkc-js gives the role to an author whose
  // author.name is that name and resolves to the key that signed the publication.
  const MODERATOR_NAME = "tipping-moderator.bso";
  type Party = (typeof roleNames)[number] | "regular" | "namedModerator";
  let staffed: Community;
  const authors = {} as Record<Party, Author>;
  const posts = {} as Record<Party, Comment>;

  // "Read a tip record": BSIP-24's wallet check, on the comments as the community serves them. `from` is a
  // valid wallet of the reply's author, `to` is a valid wallet of the parent's author and not one of the
  // tipper's, and the two comments are signed by different keys.
  const isValidWallet = async (entry: unknown, authorKeyAddress: string): Promise<boolean> => {
    const wallet = entry as { address: Address; timestamp: number; signature: { signature: Hex; type: string } };
    return (
      wallet.signature.type === "eip191" &&
      (await publicClient.verifyMessage({
        address: wallet.address,
        message: getWalletMessageToSign(authorKeyAddress, wallet.address, wallet.timestamp),
        signature: wallet.signature.signature
      }))
    );
  };
  const servedWallets = async (cid: string, author: Author): Promise<{ addresses: string[]; publicKey: string }> => {
    const loaded = await pkc.createComment({ cid });
    await loaded.update();
    try {
      await waitUntil("the comment loads", () => loaded.signature !== undefined);
      const wallets = (loaded.author as { wallets?: Record<string, { address: string }> }).wallets ?? {};
      const addresses: string[] = [];
      for (const entry of Object.values(wallets)) {
        if (await isValidWallet(entry, author.signer.address)) addresses.push(entry.address.toLowerCase());
      }
      return { addresses, publicKey: loaded.signature?.publicKey as string };
    } finally {
      await loaded.stop();
    }
  };
  const expectWalletChecked = async (tip: Record<string, unknown>, reply: Comment, tipper: Author, parent: Comment, tipped: Author) => {
    const fromSide = await servedWallets(reply.cid as string, tipper);
    const toSide = await servedWallets(parent.cid as string, tipped);
    expect(tip["contract"]).toBe("tipping/v1");
    expect(fromSide.publicKey).not.toBe(toSide.publicKey);
    expect(fromSide.addresses).toContain((tip["from"] as string).toLowerCase());
    expect(toSide.addresses).toContain((tip["to"] as string).toLowerCase());
    expect(fromSide.addresses).not.toContain((tip["to"] as string).toLowerCase());
  };

  const tip = async (from: Party, to: Party): Promise<void> => {
    const tipper = authors[from];
    const parent = posts[to];
    const txHash = await sendNative(tipper, authors[to].account.address, 1000n, parent.cid as string);
    const reply = await createReply(tipper, parent, { chainId: E2E_CHAIN_ID, txHash }, { target: staffed });
    const result = await publish(reply);
    expect(result, `${from} tips ${to}: ${result.why}`).toMatchObject({ success: true, pendingApproval: false });

    const record = await readTip(reply.cid as string);
    expect(record, `${from} tips ${to}`).toEqual({
      contract: "tipping/v1",
      chainId: E2E_CHAIN_ID,
      txHash,
      type: "native",
      from: tipper.account.address,
      to: authors[to].account.address,
      amount: "1000"
    });
    await expectWalletChecked(record as Record<string, unknown>, reply, tipper, parent, authors[to]);
  };

  beforeAll(async () => {
    for (const party of [...roleNames, "regular"] as const) authors[party] = await createAuthor();
    authors.namedModerator = await createAuthor(MODERATOR_NAME);
    staffed = await pkc.createCommunity({});
    await staffed.edit({
      roles: {
        ...Object.fromEntries(roleNames.map((role) => [authors[role].signer.address, { role }])),
        [MODERATOR_NAME]: { role: "moderator" }
      },
      settings: {
        ...staffed.settings,
        challenges: [
          {
            name: CHALLENGE_NAME,
            options: {
              "tipping/v1/tokens": JSON.stringify([{ chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000" }]),
              rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
            },
            publicOptions: ["tipping/v1/tokens"]
          }
        ]
      }
    } as Parameters<Community["edit"]>[0]);
    await startCommunity(staffed);
    for (const party of [...roleNames, "regular", "namedModerator"] as const) posts[party] = await createPost(authors[party], staffed);
  });

  it.each(roleNames)("records a regular author's tip to the %s", async (role) => {
    await tip("regular", role);
  });

  it.each(roleNames)("records a tip from the %s to a regular author", async (role) => {
    await tip(role, "regular");
  });

  // The role is listed under the name only, so the lock below is accepted only if pkc-js resolved the name
  // to this author's key. The tips show that the challenge reads the wallets of an author who has a name
  // as it does anyone's: a wallet proof is signed over the author's key, never the name.
  it("records tips to and from a moderator whose role is given to a name", async () => {
    expect(Object.keys(staffed.roles ?? {})).not.toContain(authors.namedModerator.signer.address);
    const thread = await createPost(authors.regular, staffed);
    const moderation = await pkc.createCommentModeration({
      communityAddress: staffed.address,
      commentCid: thread.cid,
      commentModeration: { locked: true },
      signer: authors.namedModerator.signer,
      author: { name: MODERATOR_NAME }
    } as Parameters<PKCInstance["createCommentModeration"]>[0]);
    const locked = await publish(moderation as unknown as Comment);
    expect(locked, locked.why).toMatchObject({ success: true });

    // The same key without the name holds no role: its reply in the locked thread is refused.
    const { name: _name, ...unnamed } = authors.namedModerator;
    const refused = await publish(await createReply(unnamed, thread, undefined, { target: staffed }));
    expect(refused.success).toBe(false);
    expect(refused.why).toMatch(/lock/i);

    // With the name it is a moderator's reply, accepted in the locked thread with its tip.
    const txHash = await sendNative(authors.namedModerator, authors.regular.account.address, 1000n, thread.cid as string);
    const reply = await createReply(authors.namedModerator, thread, { chainId: E2E_CHAIN_ID, txHash }, { target: staffed });
    const result = await publish(reply);
    expect(result, result.why).toMatchObject({ success: true });
    expect(await readTip(reply.cid as string)).toMatchObject({
      from: authors.namedModerator.account.address,
      to: authors.regular.account.address,
      amount: "1000"
    });

    await tip("namedModerator", "regular");
    await tip("regular", "namedModerator");
    await tip("admin", "namedModerator");
  });

  it("records a tip from one role holder to another", async () => {
    await tip("admin", "moderator");
    await tip("moderator", "owner");
  });

  // pkc-js accepts a moderator's reply in a locked thread and rejects a regular author's. It checks the
  // lock before it runs any challenge, so the regular author's claim never reaches the tipping challenge
  // and the payment is neither held nor used: the same claim is accepted once the thread is unlocked.
  it("records a moderator's tip in a locked thread, and a regular author's once it is unlocked", async () => {
    const lock = async (locked: boolean): Promise<void> => {
      const moderation = await pkc.createCommentModeration({
        communityAddress: staffed.address,
        commentCid: posts.regular.cid,
        commentModeration: { locked },
        signer: authors.moderator.signer
      } as Parameters<PKCInstance["createCommentModeration"]>[0]);
      const result = await publish(moderation as unknown as Comment);
      expect(result, result.why).toMatchObject({ success: true });
    };
    const outsider = await createAuthor();
    const parentCid = posts.regular.cid as string;
    await lock(true);

    const txHash = await sendNative(outsider, authors.regular.account.address, 1000n, parentCid);
    const claim = { chainId: E2E_CHAIN_ID, txHash };
    const refused = await publish(await createReply(outsider, posts.regular, claim, { target: staffed }));
    expect(refused.success).toBe(false);
    expect(refused.why).toMatch(/lock/i);

    await tip("moderator", "regular");

    await lock(false);
    const reply = await createReply(outsider, posts.regular, claim, { target: staffed });
    const accepted = await publish(reply);
    expect(accepted, accepted.why).toMatchObject({ success: true });
    expect(await readTip(reply.cid as string)).toMatchObject({ txHash, amount: "1000" });
  });
});

describe("a community that requires confirmations", () => {
  it("publishes the number, rejects a tip that has too few, and accepts the same signed reply once it has them", async () => {
    const strict = await createTippingCommunity(undefined, { [String(E2E_CHAIN_ID)]: 3 });
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient, strict);

    // What a client reads to know how long to wait.
    const config = getTippingConfig(strict as unknown as { challenges?: PublishedChallenge[] });
    const required = config?.minConfirmations[String(E2E_CHAIN_ID)];
    expect(required).toBe(3);

    // anvil mines a block per transaction: the fee now has 2 confirmations, the tip 1.
    const claim = await tipNative(tipper, recipient.account.address, 1000n, post.cid as string);
    const reply = await createReply(tipper, post, claim, { target: strict });
    const early = await publish(reply);
    expect(early.success).toBe(false);
    expect(early.why).toContain("tip transaction has 1 of the 3 confirmations");

    // What the README's client does: wait for that many confirmations, then publish the same publication.
    await testClient.mine({ blocks: 2 });
    await publicClient.waitForTransactionReceipt({ hash: claim.txHash, confirmations: required, timeout: 0 });
    for (const hash of Object.values(claim.feeTxHashes ?? {})) {
      await publicClient.waitForTransactionReceipt({ hash, confirmations: required, timeout: 0 });
    }
    const again = await pkc.createComment({
      raw: { pubsubMessageToPublish: reply.raw.pubsubMessageToPublish },
      signer: tipper.signer,
      communityAddress: strict.address,
      challengeRequest: { challengeAnswers: { [String(getChallengeIndex(strict))]: JSON.stringify(claim) } }
    } as Parameters<PKCInstance["createComment"]>[0]);
    const late = await publish(again);
    expect(late, late.why).toMatchObject({ success: true });
    expect(await readTip(again.cid as string)).toMatchObject({ txHash: claim.txHash, amount: "1000" });
  });
});

describe("a transaction backs one tip only", () => {
  it("rejects a second reply that claims a transaction already shown as a tip", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const claim = await tipNative(tipper, recipient.account.address, 1000n, post.cid as string);
    const first = await publish(await createReply(tipper, post, claim));
    expect(first, first.why).toMatchObject({ success: true });

    const second = await publish(await createReply(tipper, post, claim));
    expect(second.success).toBe(false);
    expect(second.why).toContain("already been used");
  });

  it("rejects a second reply that claims the fee transaction of a reply already stored", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);
    const parentCid = post.cid as string;

    const firstClaim = await tipNative(tipper, recipient.account.address, 1000n, parentCid);
    const firstReply = await createReply(tipper, post, firstClaim);
    const first = await publish(firstReply);
    expect(first, first.why).toMatchObject({ success: true });
    const usedFeeTxHash = (firstClaim.feeTxHashes as Record<string, Hex>)[feeRecipient] as Hex;

    // A new tip of the same amount, which owes the same fee, with the first tip's fee transaction as its own.
    const txHash = await sendNative(tipper, recipient.account.address, 1000n, parentCid);
    const secondReply = await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash, feeTxHashes: { [feeRecipient]: usedFeeTxHash } });
    const second = await publish(secondReply);
    expect(second.success).toBe(false);
    expect(second.why).toContain(`Transaction ${usedFeeTxHash} has already been used`);

    // Only the first reply has a tip record, and the rejected one was not stored.
    expect(await readTip(firstReply.cid as string)).toMatchObject({ txHash: firstClaim.txHash, fees: { [feeKey]: { txHash: usedFeeTxHash } } });
    expect(secondReply.cid).toBeUndefined();
  });

  // A reply that passes the tipping challenge and is still answering another one can still land, so the
  // transaction is held for it. Once its exchange has ended without it landing, the transaction is free at
  // once: the author has paid, and can only publish again as a newly signed reply.
  it("holds a transaction while the reply that claimed it can still land, and frees it when that reply fails", async () => {
    const created = await pkc.createCommunity({});
    await created.edit({
      settings: {
        ...created.settings,
        challenges: [
          {
            name: CHALLENGE_NAME,
            options: {
              "tipping/v1/tokens": JSON.stringify(tokens),
              rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
            },
            publicOptions: ["tipping/v1/tokens"]
          },
          { name: "question", options: { question: "What is the password?", answer: "right" } }
        ]
      }
    } as Parameters<Community["edit"]>[0]);
    await startCommunity(created);

    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const replyWith = (parent: Comment, answers: Record<string, string>): Promise<Comment> =>
      pkc.createComment({
        communityAddress: created.address,
        signer: tipper.signer,
        author: { wallets: tipper.wallets },
        parentCid: parent.cid,
        postCid: parent.cid,
        content: `reply ${Math.random()}`,
        challengeRequest: { challengeAnswers: answers }
      } as Parameters<PKCInstance["createComment"]>[0]);

    const post = await pkc.createComment({
      communityAddress: created.address,
      signer: recipient.signer,
      author: { wallets: recipient.wallets },
      title: `post ${Math.random()}`,
      content: "a post worth tipping",
      challengeRequest: { challengeAnswers: { "1": "right" } }
    } as Parameters<PKCInstance["createComment"]>[0]);
    const posted = await publish(post);
    expect(posted, posted.why).toMatchObject({ success: true });

    const claim = JSON.stringify(await tipNative(tipper, recipient.account.address, 1000n, post.cid as string));

    // The first reply passes the tipping challenge and is asked the question. Its exchange stays open.
    const first = await replyWith(post, { "0": claim });
    const asked = new Promise<void>((resolve) => first.once("challenge", () => resolve()));
    const firstResult = publish(first);
    await asked;

    const second = await publish(await replyWith(post, { "0": claim, "1": "right" }));
    expect(second.success).toBe(false);
    expect(second.why).toContain("is held for another publication");
    expect(second.why).toContain("free again as soon as that exchange ends");
    expect(second.why).not.toContain("already been used");

    // The first reply fails the question, so it does not land and its exchange ends.
    await first.publishChallengeAnswers({ challengeAnswers: { "1": "wrong" } });
    expect((await firstResult).success).toBe(false);

    const third = await replyWith(post, { "0": claim, "1": "right" });
    const thirdResult = await publish(third);
    expect(thirdResult, thirdResult.why).toMatchObject({ success: true });
    expect(await readTip(third.cid as string)).toMatchObject({ amount: "1000" });
  });

  it("still rejects it after the node restarts", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const claim = await tipNative(tipper, recipient.account.address, 1000n, post.cid as string);
    const first = await publish(await createReply(tipper, post, claim));
    expect(first, first.why).toMatchObject({ success: true });

    const address = community.address;
    await pkc.destroy();
    pkc = await createPkc();
    community = await pkc.createCommunity({ address });
    await startCommunity(community);

    const second = await publish(await createReply(tipper, post, claim));
    expect(second.success).toBe(false);
    expect(second.why).toContain("already been used");
  });
});

describe("the hold on a claimed transaction", () => {
  // A transaction is held for the first publication that claims it, for as long as that publication can
  // still be stored. If the hold ended sooner, a second publication could pass with the same transaction,
  // the first be stored after it, and one payment get two tip records.
  const createQuestionCommunity = async (exchangeTtlMs?: number): Promise<Community> => {
    const created = await pkc.createCommunity({});
    await created.edit({
      settings: {
        ...created.settings,
        challenges: [
          {
            name: CHALLENGE_NAME,
            options: {
              "tipping/v1/tokens": JSON.stringify([{ chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000" }]),
              rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
            },
            publicOptions: ["tipping/v1/tokens"]
          },
          { name: "question", options: { question: "What is the password?", answer: "right" } }
        ]
      }
    } as Parameters<Community["edit"]>[0]);
    // How long pkc-js keeps a challenge exchange open for an author who does not answer: 10 minutes by
    // default. Read when the community starts.
    if (exchangeTtlMs !== undefined) (created as unknown as { _challengeExchangeTtlMs: number })._challengeExchangeTtlMs = exchangeTtlMs;
    await startCommunity(created);
    return created;
  };
  const setUp = async (target: Community) => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await pkc.createComment({
      communityAddress: target.address,
      signer: recipient.signer,
      author: { wallets: recipient.wallets },
      title: `post ${Math.random()}`,
      content: "a post worth tipping",
      challengeRequest: { challengeAnswers: { "1": "right" } }
    } as Parameters<PKCInstance["createComment"]>[0]);
    const posted = await publish(post);
    expect(posted, posted.why).toMatchObject({ success: true });

    const claim = JSON.stringify({
      chainId: E2E_CHAIN_ID,
      txHash: await sendNative(tipper, recipient.account.address, 1000n, post.cid as string)
    });
    const replyWith = (answers: Record<string, string>): Promise<Comment> =>
      pkc.createComment({
        communityAddress: target.address,
        signer: tipper.signer,
        author: { wallets: tipper.wallets },
        parentCid: post.cid,
        postCid: post.cid,
        content: `reply ${Math.random()}`,
        challengeRequest: { challengeAnswers: answers }
      } as Parameters<PKCInstance["createComment"]>[0]);
    // A reply that passes the tipping challenge and is asked the question. Its exchange stays open.
    const publishAndWaitForQuestion = async (): Promise<{ reply: Comment; result: Promise<PublishResult> }> => {
      const reply = await replyWith({ "0": claim });
      const asked = new Promise<void>((resolve) => reply.once("challenge", () => resolve()));
      const result = publish(reply);
      await asked;
      return { reply, result };
    };
    return { post, claim, replyWith, publishAndWaitForQuestion };
  };
  // The replies to a post that the community has in its database.
  const storedRepliesOf = (target: Community, postCid: string): string[] =>
    (target as unknown as { _dbHandler: { queryCommentsUnderComment(parentCid: string): { cid: string }[] } })._dbHandler
      .queryCommentsUnderComment(postCid)
      .map((row) => row.cid);

  it("lets the first reply land when it answers late, and accepts no second reply with its transaction in between or after", async () => {
    const target = await createQuestionCommunity();
    const { post, claim, replyWith, publishAndWaitForQuestion } = await setUp(target);
    const first = await publishAndWaitForQuestion();

    // While the first reply has not answered, a second one that would pass every challenge is rejected.
    for (let attempt = 0; attempt < 3; attempt++) {
      const second = await replyWith({ "0": claim, "1": "right" });
      const result = await publish(second);
      expect(result.success).toBe(false);
      expect(result.why).toContain("is held for another publication");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // The first reply answers, late, and is stored with the tip.
    await first.reply.publishChallengeAnswers({ challengeAnswers: { "1": "right" } });
    const landed = await first.result;
    expect(landed, landed.why).toMatchObject({ success: true });
    expect(await readTip(first.reply.cid as string)).toMatchObject({ amount: "1000" });

    // The transaction is now used for good.
    const after = await replyWith({ "0": claim, "1": "right" });
    const afterResult = await publish(after);
    expect(afterResult.success).toBe(false);
    expect(afterResult.why).toContain("already been used");

    // One payment, one tip record: the community stored the first reply and no other.
    expect(storedRepliesOf(target, post.cid as string)).toEqual([first.reply.cid]);
  });

  it("holds the transaction until pkc-js closes the unanswered exchange, and frees it then", async () => {
    const exchangeTtlMs = 6000;
    const target = await createQuestionCommunity(exchangeTtlMs);
    const { post, claim, replyWith, publishAndWaitForQuestion } = await setUp(target);
    const first = await publishAndWaitForQuestion();
    const askedAt = Date.now();
    // The author never answers. Nothing listens for this reply's outcome.
    first.result.catch(() => undefined);

    // Rejected for the whole time the exchange is open, up to shortly before pkc-js closes it.
    while (Date.now() - askedAt < exchangeTtlMs - 1500) {
      const second = await publish(await replyWith({ "0": claim, "1": "right" }));
      expect(second.success).toBe(false);
      expect(second.why).toContain("is held for another publication");
      await new Promise((resolve) => setTimeout(resolve, 700));
    }

    // Once the exchange is closed the first reply can no longer land, and the payment backs a new reply.
    let accepted: Comment | undefined;
    await waitUntil(
      "the transaction is free again",
      async () => {
        const next = await replyWith({ "0": claim, "1": "right" });
        const result = await publish(next);
        if (!result.success) {
          expect(result.why).toContain("is held for another publication");
          return false;
        }
        accepted = next;
        return true;
      },
      30_000
    );
    expect(Date.now() - askedAt).toBeGreaterThanOrEqual(exchangeTtlMs - 1500);
    expect(await readTip((accepted as Comment).cid as string)).toMatchObject({ amount: "1000" });

    // The first reply was never stored: the community has the new reply and no other.
    expect(storedRepliesOf(target, post.cid as string)).toEqual([(accepted as Comment).cid]);
  });
});

describe("publishing before the transaction is mined", () => {
  it("rejects the reply, then accepts the same signed reply once the transaction is mined", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    await testClient.setAutomine(false);
    try {
      // The fee first, then the tip, without waiting for the fee to be mined in between.
      const parentCid = post.cid as string;
      const wallet = walletOf(tipper.account);
      const fees = getOwedFees(tokenOfType("native"), 1000n);
      const feeTxHash = await wallet.sendTransaction({ to: feeRecipient, value: (fees[0] as OwedFee).amount, data: getSuffix(parentCid) });
      const txHash = await wallet.sendTransaction({ to: recipient.account.address, value: 1000n, data: getSuffix(parentCid) });
      const claim = buildTipClaim(E2E_CHAIN_ID, txHash, fees, { [feeRecipient]: feeTxHash });

      const reply = await createReply(tipper, post, claim);
      const early = await publish(reply);
      expect(early.success).toBe(false);
      expect(early.why).toContain("not mined yet");

      await testClient.mine({ blocks: 1 });
      await mined(feeTxHash);
      await mined(txHash);

      // "publish the same signed publication again, with the same pre-answer"
      const again = await pkc.createComment({
        raw: { pubsubMessageToPublish: reply.raw.pubsubMessageToPublish },
        signer: tipper.signer,
        communityAddress: community.address,
        challengeRequest: { challengeAnswers: { [String(getChallengeIndex())]: JSON.stringify(claim) } }
      } as Parameters<PKCInstance["createComment"]>[0]);
      const late = await publish(again);
      expect(late, late.why).toMatchObject({ success: true });
      expect(again.signature?.signature).toBe(reply.signature?.signature);
      expect(await readTip(again.cid as string)).toMatchObject({ txHash, amount: "1000", fees: { [feeKey]: { txHash: feeTxHash } } });
    } finally {
      await testClient.setAutomine(true);
    }
  });
});

async function erc20BalanceOf(address: Address): Promise<bigint> {
  return publicClient.readContract({ address: erc20, abi: erc20Abi, functionName: "balanceOf", args: [address] });
}

// The test token lets anyone mint, so a tipper is funded by a real mint transaction, not by patching storage.
async function fundErc20(to: Address, amount: bigint): Promise<void> {
  const funder = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: funder.address, value: parseEther("1") });
  await mined(
    await walletOf(funder).writeContract({
      address: erc20,
      abi: [
        {
          type: "function",
          name: "mint",
          stateMutability: "nonpayable",
          inputs: [
            { name: "to", type: "address" },
            { name: "amount", type: "uint256" }
          ],
          outputs: []
        }
      ],
      functionName: "mint",
      args: [to, amount]
    })
  );
}
