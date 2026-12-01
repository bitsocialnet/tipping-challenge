// Starts what the end-to-end tests run against: a kubo node and an anvil chain, both local, both thrown
// away afterwards. Nothing here reaches the network: kubo is initialised with the `test` profile (no
// bootstrap peers, no discovery, loopback only) and anvil is a chain of its own with made-up funds.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";
import { path as kuboPath } from "kubo";

export const E2E_CHAIN_ID = 31337;

declare module "vitest" {
  export interface ProvidedContext {
    kuboRpcUrl: string;
    chainRpcUrl: string;
  }
}

const READY_TIMEOUT_MS = 60_000;

const anvilPath = fileURLToPath(new URL("../../node_modules/.bin/anvil", import.meta.url));

// The kubo binary is downloaded by `npm install`. It is not downloaded here: a test run uses no network.
const getKuboBinary = (): string => {
  try {
    return kuboPath({ autoDownload: false });
  } catch (e) {
    throw new Error(`The kubo binary is not installed. Run \`npm rebuild kubo\` to download it. (${(e as Error).message})`);
  }
};

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });

// `isReady` gets the time left, so a probe that hangs cannot outlast the deadline.
const waitFor = async (
  what: string,
  isReady: (signal: AbortSignal) => Promise<boolean>,
  child: ChildProcess,
  output: () => string
): Promise<void> => {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${what} exited (code ${child.exitCode}, signal ${child.signalCode}):\n${output()}`);
    }
    if (await isReady(AbortSignal.timeout(Math.max(1, deadline - Date.now()))).catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} was not ready after ${READY_TIMEOUT_MS / 1000} seconds:\n${output()}`);
};

const collectOutput = (child: ChildProcess): (() => string) => {
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  return () => output.slice(-4000);
};

const stop = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    // A child killed by a signal has a signalCode and no exitCode, and its exit event will not come again.
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  });

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const kuboBinary = getKuboBinary();
  const kuboRepo = await mkdtemp(join(tmpdir(), "tipping-e2e-kubo-"));
  const children: ChildProcess[] = [];

  // Releases whatever has been acquired so far, so a failure half way through setup leaves nothing behind.
  const teardown = async (): Promise<void> => {
    await Promise.all(children.map(stop));
    await rm(kuboRepo, { recursive: true, force: true });
  };

  try {
    const kuboEnv = { ...process.env, IPFS_PATH: kuboRepo };
    const kuboPort = await getFreePort();
    const ipfs = (args: string[]): void => void execFileSync(kuboBinary, args, { env: kuboEnv, stdio: "pipe" });

    ipfs(["init", "--profile=test"]);
    ipfs(["config", "Addresses.API", `/ip4/127.0.0.1/tcp/${kuboPort}`]);
    ipfs(["config", "--json", "Addresses.Gateway", "[]"]);

    const kubo = spawn(kuboBinary, ["daemon", "--enable-pubsub-experiment", "--enable-namesys-pubsub"], { env: kuboEnv });
    children.push(kubo);
    const kuboOutput = collectOutput(kubo);
    const kuboRpcUrl = `http://127.0.0.1:${kuboPort}/api/v0`;

    const chainPort = await getFreePort();
    const anvil = spawn(anvilPath, ["--port", String(chainPort), "--chain-id", String(E2E_CHAIN_ID), "--silent"]);
    children.push(anvil);
    const anvilOutput = collectOutput(anvil);
    const chainRpcUrl = `http://127.0.0.1:${chainPort}`;

    await waitFor("kubo", async (signal) => (await fetch(`${kuboRpcUrl}/id`, { method: "POST", signal })).ok, kubo, kuboOutput);
    await waitFor(
      "anvil",
      async (signal) =>
        (
          await fetch(chainRpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
            signal
          })
        ).ok,
      anvil,
      anvilOutput
    );

    project.provide("kuboRpcUrl", kuboRpcUrl);
    project.provide("chainRpcUrl", chainRpcUrl);
    return teardown;
  } catch (e) {
    await teardown();
    throw e;
  }
}
