// Runtime switch: test files import their test API from here, never from vitest or bun:test.
// Test files may use top-level await; src/ may not.
// The two runners share the API subset the tests use, so the shared API is typed as vitest's.
import type * as Vitest from "vitest";

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const api = (isBun ? await import("bun:test") : await import("vitest")) as unknown as typeof Vitest;
export const { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } = api;
