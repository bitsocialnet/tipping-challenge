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

const anvilPath = fileURLToPath(new URL("../../node_modules/.bin/anvil", import.meta.url));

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

const waitFor = async (what: string, isReady: () => Promise<boolean>, child: ChildProcess, output: () => string): Promise<void> => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${what} exited with code ${child.exitCode}:\n${output()}`);
    if (await isReady().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} was not ready after 60 seconds:\n${output()}`);
};

const collectOutput = (child: ChildProcess): (() => string) => {
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  return () => output.slice(-4000);
};

const stop = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  });

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const kuboRepo = await mkdtemp(join(tmpdir(), "tipping-e2e-kubo-"));
  const kuboEnv = { ...process.env, IPFS_PATH: kuboRepo };
  const kuboPort = await getFreePort();
  const ipfs = (args: string[]): void => void execFileSync(kuboPath(), args, { env: kuboEnv, stdio: "pipe" });

  ipfs(["init", "--profile=test"]);
  ipfs(["config", "Addresses.API", `/ip4/127.0.0.1/tcp/${kuboPort}`]);
  ipfs(["config", "--json", "Addresses.Gateway", "[]"]);

  const kubo = spawn(kuboPath(), ["daemon", "--enable-pubsub-experiment", "--enable-namesys-pubsub"], { env: kuboEnv });
  const kuboOutput = collectOutput(kubo);
  const kuboRpcUrl = `http://127.0.0.1:${kuboPort}/api/v0`;

  const chainPort = await getFreePort();
  const anvil = spawn(anvilPath, ["--port", String(chainPort), "--chain-id", String(E2E_CHAIN_ID), "--silent"]);
  const anvilOutput = collectOutput(anvil);
  const chainRpcUrl = `http://127.0.0.1:${chainPort}`;

  const teardown = async (): Promise<void> => {
    await Promise.all([stop(kubo), stop(anvil)]);
    await rm(kuboRepo, { recursive: true, force: true });
  };

  try {
    await waitFor("kubo", async () => (await fetch(`${kuboRpcUrl}/id`, { method: "POST" })).ok, kubo, kuboOutput);
    await waitFor(
      "anvil",
      async () =>
        (
          await fetch(chainRpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] })
          })
        ).ok,
      anvil,
      anvilOutput
    );
  } catch (e) {
    await teardown();
    throw e;
  }

  project.provide("kuboRpcUrl", kuboRpcUrl);
  project.provide("chainRpcUrl", chainRpcUrl);
  return teardown;
}
