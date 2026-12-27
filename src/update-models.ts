#!/usr/bin/env bun
/**
 * Developer script to manually download and refresh the models.dev catalog.
 *
 * Usage:
 *   bun src/update-models.ts
 *   bun src/update-models.ts --force
 *   bun src/update-models.ts --ttl=24h
 */

import { refreshModelCatalog } from "./index.ts";
import { ConfigError } from "./types/errors.ts";

const args = process.argv.slice(2);
// Force is true only with an explicit --force.
const force = args.includes("--force");

// Parses a strict positive `--ttl` duration with optional ms/s/m/h/d suffix; in: CLI args, out: milliseconds or throws ConfigError.
function parseTtlArg(val: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(val);
  if (!match) {
    throw new ConfigError(
      `Invalid --ttl value "${val}": expected a positive number with optional ms/s/m/h/d suffix (e.g. --ttl=24h).`
    );
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const mult =
    unit === "d"
      ? 24 * 60 * 60 * 1000
      : unit === "h"
        ? 60 * 60 * 1000
        : unit === "m"
          ? 60 * 1000
          : unit === "s"
            ? 1000
            : 1;
  const ms = amount * mult;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ConfigError(
      `Invalid --ttl value "${val}": expected a positive number with optional ms/s/m/h/d suffix (e.g. --ttl=24h).`
    );
  }
  return ms;
}

let customTtlMs: number | undefined;
for (const arg of args) {
  if (arg.startsWith("--ttl=")) {
    customTtlMs = parseTtlArg(arg.slice(6));
  }
}

console.log("\x1b[36m[Agent Accelerator]\x1b[0m Checking models catalog from https://models.dev/api.json...");
const startTime = Date.now();

try {
  const result = await refreshModelCatalog({ force, ttlMs: customTtlMs });
  const duration = ((Date.now() - startTime) / 1000).toFixed(2);
  const ttlHours = (result.ttlMs / (1000 * 60 * 60)).toFixed(1);

  if (result.error) {
    // A failed download leaves the saved catalog (if any) in place, but this command was asked to download: it fails.
    console.error(`\x1b[31m✖ Failed to download the model catalog:\x1b[0m ${result.error}`);
    if (result.loaded)
      console.error(`  \x1b[90mThe saved catalog (${result.modelCount.toLocaleString()} models) is still used.\x1b[0m`);
    process.exit(1);
  }
  if (result.fromCache) {
    console.log(`\x1b[32m✓\x1b[0m Models catalog is already fresh (within ${ttlHours}h TTL).`);
  } else {
    console.log(
      `\x1b[32m✓\x1b[0m Successfully downloaded and cached \x1b[1m${result.modelCount.toLocaleString()}\x1b[0m models ` +
        `across \x1b[1m${result.providerCount}\x1b[0m providers in ${duration}s.`
    );
  }
  console.log(`  \x1b[90mCache location: ${result.cachePath}\x1b[0m`);
  console.log(`  \x1b[90mTTL: ${ttlHours} hours\x1b[0m`);
  if (result.expiresAt) {
    console.log(`  \x1b[90mNext refresh after: ${new Date(result.expiresAt).toLocaleString()}\x1b[0m`);
  }
} catch (error) {
  console.error(`\x1b[31m✖ Failed to refresh model catalog:\x1b[0m`, (error as Error | undefined)?.message || error);
  process.exit(1);
}
