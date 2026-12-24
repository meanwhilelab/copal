import { describe, expect, it } from "vitest";
import { pool } from "../src/db/client.js";

describe("db pool", () => {
  it("survives an idle-client error (e.g. Postgres restart) instead of crashing", () => {
    const err = Object.assign(new Error("terminating connection due to administrator command"), {
      code: "57P01",
    });
    expect(() => pool.emit("error", err)).not.toThrow();
  });
});
