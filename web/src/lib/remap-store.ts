import keymap from "../data/f75-keymap.json";
import { LAYER_BASE, LAYER_FN, defaultBlob, validateBlob, type F75Key, type Layer } from "./keybind";

/** localStorage key for the Remap tab's working Default/FN1 layers. */
export const REMAP_STORAGE_KEY = "aula-f75.remap";

export type LayerBlobs = Record<Layer, Uint8Array>;

function storedBlob(raw: unknown, layer: Layer): Uint8Array | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 0xff)) return null;
  const blob = Uint8Array.from(raw);
  try { validateBlob(blob); } catch { return null; }
  return blob[2] === layer ? blob : null;
}

/**
 * The working remap layers. Any layer that is missing or not a valid
 * 520-byte blob for that layer falls back to the KB.ini defaults, so callers
 * never get an all-zero or truncated blob they would then try to send.
 */
export function loadRemapBlobs(keys: F75Key[] = keymap.keys): LayerBlobs {
  let stored: Record<string, unknown> = {};
  try {
    const raw = globalThis.localStorage?.getItem(REMAP_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") stored = parsed as Record<string, unknown>;
  } catch { /* corrupt or unavailable storage -> defaults */ }
  return {
    [LAYER_BASE]: storedBlob(stored[String(LAYER_BASE)], LAYER_BASE) ?? defaultBlob(LAYER_BASE, keys),
    [LAYER_FN]: storedBlob(stored[String(LAYER_FN)], LAYER_FN) ?? defaultBlob(LAYER_FN, keys),
  };
}

export function saveRemapBlobs(blobs: LayerBlobs): void {
  try {
    globalThis.localStorage?.setItem(REMAP_STORAGE_KEY, JSON.stringify({
      [String(LAYER_BASE)]: Array.from(blobs[LAYER_BASE]),
      [String(LAYER_FN)]: Array.from(blobs[LAYER_FN]),
    }));
  } catch { /* storage full or blocked: the in-memory layers still work */ }
}
