import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mock, test } from "node:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FilesystemAdapter } from "../adapters/filesystem.js";
import { LegacyCompileRunAdapter } from "../compile/compile-run-port.js";
import { createCliRuntime, resolveCompilerPath, type CliRuntimeOptions } from "../application/cli-runtime.js";
import {
  main,
  parseArgs,
  readJsonPayload,
  safeCliError,
  type CliRuntimeFactory,
} from "./research-to-work-cli.js";
function fakeRuntime(disposed: { value: boolean }): Awaited<ReturnType<CliRuntimeFactory>> {
  return {
    ready: Promise.resolve(),
    catalog: { invoke: async () => ({}) },
    dispose: async () => {
      disposed.value = true;
    },
  } as never;
}

test("parseArgs requires vault and payload/flow options by command", () => {
  assert.deepEqual(parseArgs(["research-to-work", "start", "--vault", "D:/vault", "--input-file", "input.json"]), {
    command: "start",
    vaultPath: "D:\\vault",
    inputFile: join(process.cwd(), "input.json"),
  });
  assert.throws(() => parseArgs(["research-to-work", "start", "--input-file", "input.json"]), /--vault is required/);
  assert.throws(() => parseArgs(["research-to-work", "inspect", "--vault", "D:/vault"]), /--flow-id is required/);
  assert.throws(() => parseArgs(["research-to-work", "resume", "--vault", "D:/vault", "--flow-id", "research-to-work/demo/x", "--input-file", "input.json"]), /--input-file is not valid/);
});

test("readJsonPayload accepts object payloads and rejects non-objects", () => {
  const directory = mkdtempSync(join(tmpdir(), "research-to-work-cli-payload-"));
  try {
    const path = join(directory, "input.json");
    writeFileSync(path, JSON.stringify({ question: "What changed?" }), "utf8");
    assert.deepEqual(readJsonPayload(path), { question: "What changed?" });
    writeFileSync(path, "[]", "utf8");
    assert.throws(() => readJsonPayload(path), /input JSON must be an object/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("safeCliError redacts secrets and absolute paths", () => {
  const error = safeCliError(new Error("token=shh at D:/private/vault/note.md"));
  assert.equal(error.code, -32000);
  assert.equal(error.message, "token=[REDACTED] at [redacted-path]");
  assert.doesNotMatch(error.message, /shh|D:\\private/);
});

test("safeCliError redacts Unix, file URLs, drive, UNC, and credential values", () => {
  const previous = process.env.CUSTOM_ACCESS_TOKEN;
  process.env.CUSTOM_ACCESS_TOKEN = "value with spaces, commas";
  try {
    for (const message of [
      "failed at /vault",
      "failed at file:///private/my note.md",
      "failed at C:\\vault\\my note.md",
      "failed at \\\\server\\share\\my note.md",
    ]) {
      const redacted = safeCliError(new Error(message)).message;
      assert.doesNotMatch(redacted, /\/vault|file:\/\/\/private|C:\\\\vault|\\\\\\\\server/);
      assert.match(redacted, /redacted-path/);
    }
    const credentials = safeCliError(new Error("CUSTOM_ACCESS_TOKEN=value with spaces, commas diagnostic code=EACCES")).message;
    assert.doesNotMatch(credentials, /value with spaces, commas/);
    assert.match(credentials, /diagnostic code=EACCES/);
  } finally {
    if (previous === undefined) delete process.env.CUSTOM_ACCESS_TOKEN;
    else process.env.CUSTOM_ACCESS_TOKEN = previous;
  }
});
test("safeCliError uses injected environment and bounds redacted output", () => {
  const secret = "injected-cli-secret";
  const message = `${"x".repeat(2_000)} ${secret} ${"y".repeat(2_000)}`;
  const error = safeCliError(new Error(message), { INJECTED_TOKEN: secret });
  assert.ok(error.message.length <= 512);
  assert.doesNotMatch(error.message, /injected-cli-secret/u);
});
test("safeCliError redacts short injected secrets", () => {
  const error = safeCliError(new Error("TOKEN=x diagnostic"), { TOKEN: "x" });
  assert.doesNotMatch(error.message, /TOKEN=x/u);
  assert.match(error.message, /TOKEN=\[REDACTED\]/u);
});

test("safeCliError redacts schemes, JWT assignments, qualified keys, nested values, and escaped quotes", () => {
  const message = 'Authorization: Bearer eyJ.jwt.secret Basic basic-secret jwt=eyJ.raw.jwt standalone eyJheader.payload.signature compact eyJhbGciOiJub25lIn0.e30. hs256 eyJhbGciOiJIUzI1NiJ9.e30.sig foo.apiToken="quoted-token" nested={"private_key":"pem-secret"} client_secret="escaped-secret\\"suffix"';
  const redacted = safeCliError(new Error(message), {}).message;
  for (const secret of ['eyJ.jwt.secret', 'basic-secret', 'eyJ.raw.jwt', 'eyJheader.payload.signature', 'eyJhbGciOiJub25lIn0.e30.', 'eyJhbGciOiJIUzI1NiJ9.e30.sig', 'quoted-token', 'pem-secret', 'escaped-secret', 'suffix']) {
    assert.doesNotMatch(redacted, new RegExp(secret.replace(/[.]/gu, '\\.'), 'u'));
  }
  assert.match(redacted, /Authorization: \[REDACTED\]/u);
  assert.match(redacted, /Basic \[REDACTED\]/u);
});
test("safeCliError redacts Unix paths after punctuation delimiters", () => {
  for (const message of [
    "path:/private/secret.txt",
    "failed at `/private/secret.txt`",
    "{path:/private/secret.txt}",
  ]) {
    const redacted = safeCliError(new Error(message), {}).message;
    assert.doesNotMatch(redacted, /\/private\/secret/u);
    assert.match(redacted, /redacted-path/u);
  }
});


test("bundled CLI compiler resolution finds the packaged repo compiler without environment overrides", () => {
  const repoRoot = [resolve(process.cwd()), resolve(process.cwd(), "..")].find((candidate) => existsSync(join(candidate, "compiler", "kb_meta.py")));
  assert.ok(repoRoot);
  assert.equal(resolveCompilerPath(repoRoot, {}), join(repoRoot, "compiler"));
});
test("createCliRuntime disposes initialized resources when bootstrap fails", async () => {

  const vaultPath = mkdtempSync(join(tmpdir(), "research-to-work-cli-bootstrap-"));
  let disposed = 0;
  const disposeMock = mock.method(FilesystemAdapter.prototype, "dispose", async () => {
    disposed += 1;
  });
  const recoverMock = mock.method(LegacyCompileRunAdapter.prototype, "recover", async () => {
    throw new Error("bootstrap failed");
  });
  try {
    await assert.rejects(
      createCliRuntime({ vaultPath, compilerPath: join(vaultPath, "compiler"), python: "python" }),
      /bootstrap failed/,
    );
    assert.equal(disposed, 1);
  } finally {
    recoverMock.mock.restore();
    disposeMock.mock.restore();
    rmSync(vaultPath, { recursive: true, force: true });
  }
});

test("main emits one JSON success result and disposes the runtime", async () => {
  const vaultPath = mkdtempSync(join(tmpdir(), "research-to-work-cli-output-"));
  const flowId = "research-to-work/demo/flow-1";
  const receiptPath = join(vaultPath, "01-Projects", "demo", "runs", "research-to-work", "flow-1.json");
  mkdirSync(join(vaultPath, "01-Projects", "demo", "runs", "research-to-work"), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify({
    schemaVersion: "research-to-work/v1",
    flowId,
    projectId: "project/demo",
    stage: "awaiting_decision",
    inputFingerprint: "sha256:input",
    sourceId: "source-1",
    sourceRevision: "1",
    citations: ["Evidence/note.md"],
    updatedAt: "2026-09-02T00:00:00.000Z",
  }), "utf8");
  const disposed = { value: false };
  let stdout = "";
  let stderr = "";
  try {
    const code = await main(
      ["research-to-work", "inspect", "--vault", vaultPath, "--flow-id", flowId],
      {
        createRuntime: async () => fakeRuntime(disposed),
        stdout: { write: (value) => { stdout += value; } },
        stderr: { write: (value) => { stderr += value; } },
      },
    );
    assert.equal(code, 0);
    assert.equal(stderr, "");
    const result = JSON.parse(stdout) as Record<string, unknown>;
    assert.equal(result.flowId, flowId);
    assert.equal(result.stage, "awaiting_decision");
    assert.deepEqual(result.citations, ["Evidence/note.md"]);
    assert.equal(disposed.value, true);
  } finally {
    rmSync(vaultPath, { recursive: true, force: true });
  }
});
test("CLI environment cannot spoof promotion identity", async () => {
  const captured: CliRuntimeOptions[] = [];
  const vaultPath = mkdtempSync(join(tmpdir(), "research-to-work-cli-auth-"));
  try {
    await main(
      ["research-to-work", "inspect", "--vault", vaultPath, "--flow-id", "research-to-work/demo/flow"],
      {
        environment: { VAULT_MIND_ACTOR: "mallory", VAULT_MIND_ROLE: "human" },
        createRuntime: async (runtimeOptions) => {
          captured.push(runtimeOptions);
          return fakeRuntime({ value: false });
        },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      },
    );
    assert.equal(captured[0]?.trustedAuth, undefined);
    assert.equal(captured[0]?.readOnly, true);
  } finally {
    rmSync(vaultPath, { recursive: true, force: true });
  }
});

test("host-injected trusted auth is passed separately from CLI environment", async () => {
  const captured: CliRuntimeOptions[] = [];
  const vaultPath = mkdtempSync(join(tmpdir(), "research-to-work-cli-trusted-auth-"));
  try {
    await main(
      ["research-to-work", "inspect", "--vault", vaultPath, "--flow-id", "research-to-work/demo/flow"],
      {
        environment: { VAULT_MIND_ACTOR: "mallory", VAULT_MIND_ROLE: "human" },
        trustedAuth: { actor: "codex", role: "human" },
        createRuntime: async (runtimeOptions) => {
          captured.push(runtimeOptions);
          return fakeRuntime({ value: false });
        },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      },
    );
    assert.deepEqual(captured[0]?.trustedAuth, { actor: "codex", role: "human" });
  } finally {
    rmSync(vaultPath, { recursive: true, force: true });
  }
});

test("main emits a redacted JSON error and exit code one", async () => {
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["research-to-work", "resume", "--vault", "D:/private/vault", "--flow-id", "research-to-work/demo/flow"],
    {
      createRuntime: async () => {
        throw new Error("authorization=secret-token at D:/private/vault");
      },
      stdout: { write: (value) => { stdout += value; } },
      stderr: { write: (value) => { stderr += value; } },
    },
  );
  assert.equal(code, 1);
  assert.equal(stdout, "");
  const result = JSON.parse(stderr) as { code: number; message: string };
  assert.equal(result.code, -32000);
  assert.doesNotMatch(result.message, /secret-token|D:\\private/);
});

test("package metadata publishes the workflow bin and bundle", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    bin: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };
  assert.equal(packageJson.bin["llmwiki-workflow"], "research-to-work-cli.js");
  assert.ok(packageJson.files.includes("research-to-work-cli.js"));
  assert.match(packageJson.scripts["bundle:research-to-work"], /dist\/scripts\/research-to-work-cli\.js/);
  assert.match(packageJson.scripts.bundle, /bundle:research-to-work/);
});
