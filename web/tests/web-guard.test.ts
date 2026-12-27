import { describe, expect, it } from "vitest";
import { readCapped } from "@/app/_lib/guard";

const post = (body: BodyInit | null) => new Request("http://side-income:3000/api/x", { method: "POST", body, duplex: "half" } as RequestInit);

describe("bounded body", () => {
  it("reads a body up to the limit, and an absent one as empty", async () => {
    expect(await readCapped(post("12345"), 5)).toBe("12345");
    expect(await readCapped(post(null), 5)).toBe("");
  });

  it("counts bytes as they arrive, whatever length was declared", async () => {
    let sent = 0;
    const endless = new ReadableStream({ pull(c) { sent += 1; c.enqueue(new Uint8Array(4)); } });
    expect(await readCapped(post(endless), 10)).toBeNull();
    expect(sent).toBeLessThan(10);
    expect(await readCapped(post("字字"), 5)).toBeNull();
  });
});
