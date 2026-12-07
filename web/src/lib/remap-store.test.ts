import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMAP_STORAGE_KEY, loadRemapBlobs, saveRemapBlobs } from "./remap-store";
import { LAYER_BASE, LAYER_FN, defaultBlob, emptyBlob, getSlot, setSlot, validateBlob } from "./keybind";
import keymap from "../data/f75-keymap.json";
import { installStorage } from "../test/fake-hid";

let restore: () => void;
beforeEach(() => { restore = installStorage(); });
afterEach(() => restore());

describe("remap store (regression: profiles captured all-zero layers when Remap was never opened)", () => {
  it("falls back to the KB.ini defaults when nothing is stored", () => {
    const b = loadRemapBlobs();
    expect(Array.from(b[LAYER_BASE])).toEqual(Array.from(defaultBlob(LAYER_BASE, keymap.keys)));
    expect(Array.from(b[LAYER_FN])).toEqual(Array.from(defaultBlob(LAYER_FN, keymap.keys)));
    expect(() => validateBlob(b[LAYER_BASE])).not.toThrow();
  });

  it("round-trips saved layers", () => {
    const base = emptyBlob(LAYER_BASE);
    setSlot(base, 9, { page: 0x02, usage: 0xe9 });
    saveRemapBlobs({ [LAYER_BASE]: base, [LAYER_FN]: emptyBlob(LAYER_FN) });
    expect(getSlot(loadRemapBlobs()[LAYER_BASE], 9)).toEqual({ page: 0x02, usage: 0xe9 });
  });

  it("replaces a truncated, all-zero or wrong-layer stored blob with the default", () => {
    localStorage.setItem(REMAP_STORAGE_KEY, JSON.stringify({
      "0": [], "1": Array.from(emptyBlob(LAYER_BASE)), // FN slot holding a base-layer blob
    }));
    const b = loadRemapBlobs();
    expect(b[LAYER_BASE]).toHaveLength(520);
    expect(b[LAYER_FN][2]).toBe(LAYER_FN);
    localStorage.setItem(REMAP_STORAGE_KEY, JSON.stringify({ "0": new Array(520).fill(0) }));
    expect(loadRemapBlobs()[LAYER_BASE][0]).toBe(0x06);
    localStorage.setItem(REMAP_STORAGE_KEY, "not json");
    expect(loadRemapBlobs()[LAYER_BASE][0]).toBe(0x06);
  });
});
