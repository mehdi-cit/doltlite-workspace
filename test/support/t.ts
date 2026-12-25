// Test files import their test API from here, never from vitest directly.
// Test files may use top-level await; src/ may not.
export { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
