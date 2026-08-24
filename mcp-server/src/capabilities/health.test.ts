import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { KnowledgeAdaptersRuntimeProfile } from "../adapters/settings-runtime.js";
import {
  createFoundationCapabilityRegistry,
  projectProfileHealth,
} from "./health.js";
import { CapabilityHealthRegistry } from "./registry.js";
import type { CapabilityProbeContext } from "./types.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function context(overrides: Partial<CapabilityProbeContext> = {}): CapabilityProbeContext {
  return {
    runtimeProfile: {
      snapshotId: "test",
      enabledAdapters: [],
      enablement: { valid: true, issues: [], provenance: { source: "product-default", detail: "test" } },
      embeddings: { valid: true, issues: [], defaultProfileId: "ollama/bge-m3", endpoint: "http://localhost:11434/v1/embeddings", indexProfiles: {}, bindings: {}, provenance: {} },
      memu: { enabled: false, valid: true, issues: [], dsn: "", userId: "default", maxResults: 20, timeout: 5000, excludeMemoryTypes: [], pythonExe: "python", memuGraphCwd: ".", graphRecallTimeoutMs: 15000, memuSearchPy: "memu_search.py", memuSearchPythonExe: "python", memuSearchTimeoutMs: 20000, embedProfileId: "ollama/bge-m3", embedEndpoint: "http://localhost:11434/v1/embeddings", embedModel: "bge-m3", embedFingerprint: {} as never, provenance: {} },
      graphify: { enabled: false, valid: true, issues: [], binary: "graphify", autoRescan: false, timeoutMs: 30000, provenance: {} },
    } as unknown as KnowledgeAdaptersRuntimeProfile,
    environment: {},
    ...overrides,
  };
}

describe("CapabilityHealthRegistry", () => {
  it("preserves registration order and returns an immutable descriptor list", () => {
    const registry = new CapabilityHealthRegistry();
    const descriptor = (id: string) => ({
      id,
      version: "1",
      displayName: id,
      required: false,
      probe: async () => ({
        id,
        version: "1",
        state: "available" as const,
        displayName: id,
        summary: "ready",
        required: false,
        checks: [],
        observedAt: new Date().toISOString(),
      }),
    });

    registry.register(descriptor("first"));
    registry.register(descriptor("second"));
    assert.deepEqual(registry.list().map((item) => item.id), ["first", "second"]);
    assert.throws(() => (registry.list() as Array<unknown>).push(descriptor("third")), TypeError);
    assert.throws(() => registry.register(descriptor("first")), /already registered/);
  });

  it("converts a thrown probe into deterministic unavailable health", async () => {
    const registry = new CapabilityHealthRegistry();
    registry.register({
      id: "broken",
      version: "1",
      displayName: "Broken",
      required: true,
      probe: async () => { throw new Error("secret probe detail"); },
    });

    const [result] = await registry.health(context());
    assert.equal(result?.state, "unavailable");
    assert.deepEqual(result?.checks, [{
      id: "probe",
      state: "fail",
      summary: "Capability probe failed.",
      detail: "The capability probe raised an exception.",
    }]);
    assert.equal(JSON.stringify(result).includes("secret probe detail"), false);
    assert.match(result?.observedAt ?? "", /^\\d{4}-\\d{2}-\\d{2}T/);
  });
});

describe("foundation capability projections", () => {
  it("projects filesystem and compiler availability without exposing paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "llmwiki-capability-"));
    roots.push(root);
    const compiler = join(root, "compiler");
    mkdirSync(compiler);
    writeFileSync(join(compiler, "kb_meta.py"), "# test");

    const registry = createFoundationCapabilityRegistry({ vaultPath: root, compilerPath: compiler });
    const results = await registry.health(context());
    assert.equal(results.find((item) => item.id === "filesystem")?.state, "available");
    assert.equal(results.find((item) => item.id === "compiler")?.state, "available");

    const unavailable = await createFoundationCapabilityRegistry({ vaultPath: join(root, "missing"), compilerPath: join(root, "missing-compiler") }).health(context());
    assert.equal(unavailable.find((item) => item.id === "filesystem")?.state, "unavailable");
    assert.equal(unavailable.find((item) => item.id === "compiler")?.state, "unavailable");
    assert.equal(JSON.stringify(results).includes(root), false);
  });

  it("projects disabled, degraded, and available profile states", () => {
    const profile = context().runtimeProfile;
    assert.equal(projectProfileHealth("memu", "MemU", false, true, [], false).state, "disabled");
    assert.equal(projectProfileHealth("memu", "MemU", true, false, [{ code: "bad", key: "adapters.memu.dsn", message: "invalid" }], false).state, "degraded");
    assert.equal(projectProfileHealth("memu", "MemU", true, true, [], false).state, "available");
    assert.equal(profile.embeddings.valid, true);
  });

  it("does not include secret DSNs in profile health", () => {
    const health = projectProfileHealth("memu", "MemU", true, false, [{ code: "memu-dsn-invalid", key: "adapters.memu.dsn", message: "MemU DSN is invalid." }], false);
    assert.equal(JSON.stringify(health).includes("super-secret"), false);
    assert.equal(JSON.stringify(health).includes("memu-dsn-invalid"), true);
  });
});
