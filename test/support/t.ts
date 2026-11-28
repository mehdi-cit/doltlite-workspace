// Runtime switch: test files import their test API from here, never from vitest or bun:test.
// Test files may use top-level await; src/ may not.
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const api = isBun ? await import("bun:test") : await import("vitest");
export const { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } = api;
