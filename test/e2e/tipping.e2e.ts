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
import tippingChallenge from "../../src/index.js";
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
}

interface PublishResult {
  success: boolean;
  // every reason the community gave, joined: the verification's reason and each challenge's error
  why: string;
}

// --- the README's client snippets ---------------------------------------------------------------------

// "Wallet proofs": the exact string the wallet signs.
const getWalletMessageToSign = (authorKeyAddress: string, walletAddress: string, timestamp: number): string =>
  `{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"${authorKeyAddress}","walletAddress":"${walletAddress.toLowerCase()}","timestamp":${timestamp}}`;

// "Send the payment": the parent binding.
const getSuffix = (parentCid: string): Hex =>
  concatHex(["0xa1616da167", stringToHex("bso-tip"), "0x5820", keccak256(stringToHex(parentCid)), "0x002e02", `0x${"8021".repeat(8)}`]);

// "Send the payment": the fee owed under one token entry.
const getOwedFee = (token: { fee?: { percent?: string; amount?: string } }, amount: bigint): bigint => {
  const fee = token.fee;
  if (!fee) return 0n;
  if (fee.amount !== undefined) return BigInt(fee.amount);
  const [whole, fraction = ""] = (fee.percent as string).split(".");
  const scaled = BigInt(whole + fraction.padEnd(4, "0"));
  return (amount * scaled) / 1_000_000n;
};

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
let tokens: { chainId: number; type: string; address?: Address; minAmount?: string; fee?: { percent: string } }[];
const feeRecipient = privateKeyToAccount(generatePrivateKey()).address;

const createPkc = async (): Promise<PKCInstance> => {
  const instance = await PKC({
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
  minConfirmations?: Record<string, number>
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
            "tipping/v1/tokens": JSON.stringify(tokens),
            "tipping/v1/feeRecipient": feeRecipient,
            ...(minConfirmations ? { "tipping/v1/minConfirmations": JSON.stringify(minConfirmations) } : {}),
            rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
          },
          publicOptions: ["tipping/v1/tokens", "tipping/v1/feeRecipient", ...(minConfirmations ? ["tipping/v1/minConfirmations"] : [])]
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

const createAuthor = async (): Promise<Author> => {
  const signer = await pkc.createSigner();
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther("100") });

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await account.signMessage({ message: getWalletMessageToSign(signer.address, account.address, timestamp) });
  return { signer, account, wallets: { eth: { address: account.address, timestamp, signature: { signature, type: "eip191" } } } };
};

const publish = (comment: Comment): Promise<PublishResult> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no challenge verification after 90 seconds")), 90_000);
    comment.once("challengeverification", (verification) => {
      clearTimeout(timer);
      const why = [verification.reason, ...Object.values(verification.challengeErrors ?? {})].filter(Boolean).join(" | ");
      resolve({ success: verification.challengeSuccess, why });
    });
    comment.publish().catch((error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });

// "Find out whether the community accepts tips" and "Wait, then publish": the claim goes under the index of
// the challenge whose publicOptions carry the token list.
const getChallengeIndex = (target: Community = community): number =>
  (target.challenges ?? []).findIndex((challenge) => challenge.publicOptions?.["tipping/v1/tokens"]);

const createPost = async (author: Author, target: Community = community): Promise<Comment> => {
  const post = await pkc.createComment({
    communityAddress: target.address,
    signer: author.signer,
    author: { wallets: author.wallets },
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
  claim?: { chainId: number; txHash: Hex; feeTxHash?: Hex },
  { target = community }: { target?: Community } = {}
): Promise<Comment> =>
  pkc.createComment({
    communityAddress: target.address,
    signer: author.signer,
    author: { wallets: author.wallets },
    parentCid: parent.cid,
    postCid: parent.postCid ?? parent.cid,
    content: `reply ${Math.random()}`,
    ...(claim ? { challengeRequest: { challengeAnswers: { [String(getChallengeIndex(target))]: JSON.stringify(claim) } } } : {})
  } as Parameters<PKCInstance["createComment"]>[0]);

// "Display verified tips only": the tip is read from the comment update, never from the comment.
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

// A native coin tip with the fee the community's token entry asks for: the fee first, then the tip.
const tipNative = async (
  from: Author,
  to: Address,
  amount: bigint,
  parentCid: string
): Promise<{ chainId: number; txHash: Hex; feeTxHash: Hex }> => {
  const feeTxHash = await sendNative(from, feeRecipient, getOwedFee(tokenOfType("native"), amount), parentCid);
  const txHash = await sendNative(from, to, amount, parentCid);
  return { chainId: E2E_CHAIN_ID, txHash, feeTxHash };
};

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
    { chainId: E2E_CHAIN_ID, type: "native", minAmount: "1000", fee: { percent: "2" } },
    { chainId: E2E_CHAIN_ID, type: "erc20", address: erc20, minAmount: "1000", fee: { percent: "2.5" } },
    { chainId: E2E_CHAIN_ID, type: "erc721", address: erc721 }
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
  it("publishes the token list and the fee recipient, and keeps the RPC URLs private", () => {
    const challenge = (community.challenges ?? [])[getChallengeIndex()] as { publicOptions?: Record<string, string> };
    expect(JSON.parse(challenge.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
    expect(challenge.publicOptions?.["tipping/v1/feeRecipient"]).toBe(feeRecipient);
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

  it("refuses to save a token list that breaks the contract", async () => {
    const current = community.settings?.challenges?.[0] as { options: Record<string, string> };
    const broken = { ...current, options: { ...current.options, "tipping/v1/tokens": JSON.stringify([{ chainId: "1", type: "native" }]) } };
    await expect(
      community.edit({ settings: { ...community.settings, challenges: [broken] } } as Parameters<Community["edit"]>[0])
    ).rejects.toThrow();
    expect(JSON.parse((community.challenges ?? [])[0]?.publicOptions?.["tipping/v1/tokens"] as string)).toEqual(tokens);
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
    const fee = getOwedFee(tokenOfType("native"), amount);
    const before = await publicClient.getBalance({ address: recipient.account.address });
    // The fee first, then the tip, as the README tells a client.
    const feeTxHash = await sendNative(tipper, feeRecipient, fee, parentCid);
    const txHash = await sendNative(tipper, recipient.account.address, amount, parentCid);

    const reply = await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash, feeTxHash });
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
      fee: { txHash: feeTxHash, to: feeRecipient, amount: fee.toString() }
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
    const fee = getOwedFee(tokenOfType("erc20"), amount);
    await fundErc20(tipper.account.address, amount + fee);

    const feeTxHash = await sendErc20(tipper, feeRecipient, fee, parentCid);
    const txHash = await sendErc20(tipper, recipient.account.address, amount, parentCid);

    const reply = await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash, feeTxHash });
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
      fee: { txHash: feeTxHash, to: feeRecipient, amount: fee.toString(), token: erc20 }
    });
    expect(await publicClient.readContract({ address: erc20, abi: erc20Abi, functionName: "balanceOf", args: [recipient.account.address] })).toBe(amount);
  });

  it("shows an ERC-721 tip with its token ID", async () => {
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

    const reply = await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash });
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
      tokenId: tokenId.toString()
    });
  });
});

describe("a tip that does not verify", () => {
  it("rejects the reply when the fee was not paid", async () => {
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient);

    const txHash = await sendNative(tipper, recipient.account.address, parseEther("1"), post.cid as string);
    const result = await publish(await createReply(tipper, post, { chainId: E2E_CHAIN_ID, txHash }));

    expect(result.success).toBe(false);
    expect(result.why).toContain("owes the community a fee");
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
      "tipping/v1/feeRecipient": feeRecipient,
      rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
    },
    publicOptions: ["tipping/v1/tokens", "tipping/v1/feeRecipient"]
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

describe("a community that requires confirmations", () => {
  it("publishes the number, rejects a tip that has too few, and accepts the same signed reply once it has them", async () => {
    const strict = await createTippingCommunity(undefined, { [String(E2E_CHAIN_ID)]: 3 });
    const recipient = await createAuthor();
    const tipper = await createAuthor();
    const post = await createPost(recipient, strict);

    // What a client reads to know how long to wait.
    const challenge = (strict.challenges ?? [])[getChallengeIndex(strict)];
    const required = JSON.parse(challenge?.publicOptions?.["tipping/v1/minConfirmations"] as string)[String(E2E_CHAIN_ID)];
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
    await publicClient.waitForTransactionReceipt({ hash: claim.feeTxHash, confirmations: required, timeout: 0 });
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
              "tipping/v1/feeRecipient": feeRecipient,
              rpcUrls: JSON.stringify({ [String(E2E_CHAIN_ID)]: chainRpcUrl })
            },
            publicOptions: ["tipping/v1/tokens", "tipping/v1/feeRecipient"]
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
      const feeTxHash = await wallet.sendTransaction({ to: feeRecipient, value: getOwedFee(tokenOfType("native"), 1000n), data: getSuffix(parentCid) });
      const txHash = await wallet.sendTransaction({ to: recipient.account.address, value: 1000n, data: getSuffix(parentCid) });
      const claim = { chainId: E2E_CHAIN_ID, txHash, feeTxHash };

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
      expect(await readTip(again.cid as string)).toMatchObject({ txHash, amount: "1000", fee: { txHash: feeTxHash } });
    } finally {
      await testClient.setAutomine(true);
    }
  });
});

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
