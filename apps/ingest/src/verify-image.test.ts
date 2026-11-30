import { test } from "node:test";
import assert from "node:assert/strict";
import { buildImageOf } from "@onrecord/core";

// Shapes taken from real mainnet recipes (research/verify-images/, 30 Nov 2026).

test("no --base-image: the verifier's default image", () => {
  assert.deepEqual(buildImageOf(["--library-name", "vault"]), { image: null, kind: "default", pinned: true });
});

test("official images, by tag or digest", () => {
  assert.equal(buildImageOf(["--base-image", "solanafoundation/solana-verifiable-build:4.3.0"]).kind, "official");
  assert.equal(buildImageOf(["--base-image", "ellipsislabs/solana:1.17.16"]).kind, "official");
  assert.equal(buildImageOf(["--base-image", "ghcr.io/solanafoundation/solana-verifiable-build:2.3.2"]).kind, "official");
  assert.equal(buildImageOf(["--base-image", "quay.io/ottersec/anchor@sha256:" + "0".repeat(64)]).kind, "official");
  assert.equal(buildImageOf(["--base-image", "backpackapp/build:v0.29.0"]).kind, "official");
});

test("a custom image, pinned by digest (Lean Verify)", () => {
  const img = "ghcr.io/midtermdev/lean-amm-verify@sha256:9f5e73defc1187e2011d9f3e7b3509da2db9f3b9bd38f30c199391896c1d6d19";
  assert.deepEqual(buildImageOf(["--library-name", "lean_amm", "--workspace-path", "verify", "--base-image", img]), {
    image: img,
    kind: "custom",
    pinned: true,
  });
});

test("a custom image by tag can be re-pointed", () => {
  const b = buildImageOf(["--base-image=koshak01/tidex6-verify:latest"]);
  assert.equal(b.kind, "custom");
  assert.equal(b.pinned, false);
  assert.equal(buildImageOf(["-b", "ghcr.io/fragmetric-labs/solana-anchor:v0.32.1"]).kind, "custom");
});

test("a lookalike name is not official", () => {
  assert.equal(buildImageOf(["--base-image", "solanafoundation-fake/solana-verifiable-build:4.3.0"]).kind, "custom");
  assert.equal(buildImageOf(["--base-image", "ghcr.io/someone/solanafoundation:1"]).kind, "custom");
});
