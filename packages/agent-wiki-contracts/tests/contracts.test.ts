import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGENT_WIKI_CONTRACT_VERSION,
  CAPABILITY_NAMES,
  CAPABILITY_STATES,
  DIAGNOSTIC_CODES,
  EVIDENCE_TIERS,
  FRESHNESS_STATES,
  PROVIDER_IDS,
} from "../src/index.js";

const SCHEMA_NAMES = [
  "toolchain-capability-profile",
  "capability-health",
  "ingest-run",
  "contribution-manifest",
  "maintenance-queue-entry",
  "execution-receipt",
  "embedding-fingerprint",
  "query-trace",
] as const;

const VERSIONED_SCHEMA_NAMES = SCHEMA_NAMES.filter((name) => name !== "capability-health");

function json(relative: string): Record<string, unknown> {
  const path = fileURLToPath(new URL(relative, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

type JsonSchema = {
  $ref?: string;
  type?: string;
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  $defs?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  items?: JsonSchema;
  minLength?: number;
  format?: string;
};

function resolveSchema(ref: string, root: JsonSchema): JsonSchema {
  const [file, fragment] = ref.split("#", 2);
  let schema: JsonSchema = file ? json(`../schemas/${file}`) : root;
  if (!fragment) return schema;
  for (const segment of fragment.slice(1).split("/").filter(Boolean)) {
    schema = (schema as Record<string, JsonSchema>)[segment]!;
  }
  return schema;
}

function assertMatchesSchema(value: unknown, schema: JsonSchema, root = schema, path = "$"): void {
  if (schema.$ref) {
    assertMatchesSchema(value, resolveSchema(schema.$ref, root), root, path);
    return;
  }
  if (schema.const !== undefined) assert.deepEqual(value, schema.const, path);
  if (schema.enum) assert.ok(schema.enum.some((candidate) => Object.is(candidate, value)), `${path} must be an allowed value`);
  if (schema.type === "object") {
    assert.equal(typeof value, "object", `${path} must be an object`);
    assert.notEqual(value, null, `${path} must not be null`);
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) assert.ok(key in object, `${path}.${key} is required`);
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(object)) assert.ok(key in (schema.properties ?? {}), `${path}.${key} is not allowed`);
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (key in object) assertMatchesSchema(object[key], propertySchema, root, `${path}.${key}`);
    }
  }
  if (schema.type === "array") {
    assert.ok(Array.isArray(value), `${path} must be an array`);
    if (schema.items) for (const [index, item] of (value as unknown[]).entries()) assertMatchesSchema(item, schema.items, root, `${path}[${index}]`);
  }
  if (schema.type === "string") {
    assert.equal(typeof value, "string", `${path} must be a string`);
    if (schema.minLength !== undefined) assert.ok((value as string).length >= schema.minLength, `${path} is too short`);
    if (schema.format === "date-time") assert.ok(!Number.isNaN(Date.parse(value as string)), `${path} must be a date-time`);
  }
  if (schema.type === "boolean") assert.equal(typeof value, "boolean", `${path} must be a boolean`);
}

describe("Agent Wiki shared contracts", () => {
  test("publishes each lifecycle contract under a stable versioned schema id", () => {
    const ids = new Set<string>();
    for (const name of SCHEMA_NAMES) {
      const schema = json(`../schemas/${name}.schema.json`);
      assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
      assert.equal(schema.$id, `https://schemas.llmwiki.org/agent-wiki/v1/${name}.schema.json`);
      assert.equal(ids.has(String(schema.$id)), false);
      ids.add(String(schema.$id));
      assert.equal(schema.type, "object");
      assert.equal(schema.additionalProperties, false);
    }
  });

  test("keeps normalized vocabulary identical in TypeScript, fixture, and common schema", () => {
    const fixture = json("../fixtures/v1/vocabulary.json");
    const common = json("../schemas/common.schema.json") as {
      $defs: Record<string, { enum?: string[] }>;
    };
    assert.equal(fixture.schemaVersion, AGENT_WIKI_CONTRACT_VERSION);
    assert.deepEqual(fixture.providerIds, PROVIDER_IDS);
    assert.deepEqual(fixture.diagnosticCodes, DIAGNOSTIC_CODES);
    assert.deepEqual(fixture.evidenceTiers, EVIDENCE_TIERS);
    assert.deepEqual(fixture.freshnessStates, FRESHNESS_STATES);
    assert.deepEqual(fixture.capabilityNames, CAPABILITY_NAMES);
    assert.deepEqual(common.$defs.providerId?.enum, PROVIDER_IDS);
    assert.deepEqual(common.$defs.diagnosticCode?.enum, DIAGNOSTIC_CODES);
    assert.deepEqual(common.$defs.evidenceTier?.enum, EVIDENCE_TIERS);
    assert.deepEqual(common.$defs.freshnessState?.enum, FRESHNESS_STATES);
    assert.deepEqual(common.$defs.capabilityName?.enum, CAPABILITY_NAMES);
    assert.deepEqual(CAPABILITY_NAMES, [...new Set(CAPABILITY_NAMES)].sort());
  });

  test("provides a serialization fixture satisfying every schema's required surface", () => {
    const fixture = json("../fixtures/v1/serialization-cases.json") as {
      schemaVersion: number;
      cases: Record<string, Record<string, unknown>>;
    };
    assert.equal(fixture.schemaVersion, AGENT_WIKI_CONTRACT_VERSION);
    const caseNames = [
      "toolchainCapabilityProfile",
      "ingestRun",
      "contributionManifest",
      "maintenanceQueueEntry",
      "executionReceipt",
      "embeddingFingerprint",
      "queryTrace",
    ];
    assert.equal(Object.keys(fixture.cases).length, caseNames.length);
    VERSIONED_SCHEMA_NAMES.forEach((schemaName, index) => {
      const schema = json(`../schemas/${schemaName}.schema.json`) as {
        required: string[];
        properties: Record<string, unknown>;
      };
      const value = fixture.cases[caseNames[index]!]!;
      assert.equal(value.schemaVersion, AGENT_WIKI_CONTRACT_VERSION);
      for (const key of schema.required) assert.ok(key in value, `${caseNames[index]} requires ${key}`);
      for (const key of Object.keys(value)) assert.ok(key in schema.properties, `${caseNames[index]} declares ${key}`);
    });

    const profileSchema = json("../schemas/toolchain-capability-profile.schema.json") as JsonSchema;
    const profile = fixture.cases.toolchainCapabilityProfile;
    assertMatchesSchema(profile, profileSchema);
    assert.throws(
      () => assertMatchesSchema({ ...profile, health: "unknown" }, profileSchema),
      /allowed value/,
    );
  });

  test("validates the capability health fixture and rejects invalid states", () => {
    const schema = json("../schemas/capability-health.schema.json") as JsonSchema;
    const fixture = json("../fixtures/v1/capability-health.json");
    assertMatchesSchema(fixture, schema);
    assert.deepEqual(schema.$defs?.capabilityState?.enum, CAPABILITY_STATES);

    assert.throws(() => assertMatchesSchema({ ...fixture, state: "unknown" }, schema), /allowed value/);

    const { observedAt: _observedAt, ...withoutObservedAt } = fixture;
    assert.throws(() => assertMatchesSchema(withoutObservedAt, schema), /observedAt is required/);

    assert.throws(
      () => assertMatchesSchema({ ...fixture, id: "" }, schema),
      /too short/,
    );

    const remediation = (fixture.remediation as Record<string, unknown>[])[0]!;
    assert.throws(
      () => assertMatchesSchema({ ...fixture, remediation: [{ ...remediation, action: "run-shell" }] }, schema),
      /allowed value/,
    );
  });

  test("fixtures never serialize credential material or raw machine paths", () => {
    const serialized = JSON.stringify(json("../fixtures/v1/serialization-cases.json"));
    assert.doesNotMatch(serialized, /(?:api[_-]?key|bearer |password|sk-[a-z0-9]|[a-z]:\\\\users\\)/i);
  });
});
