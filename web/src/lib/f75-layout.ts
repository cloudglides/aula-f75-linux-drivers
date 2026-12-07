import { EFFECTS } from "./protocol";
import {
  CFG_LEN, hasConfigTrailer,
  readConfigRegion, readConfigRegionStrict, writeConfigRegion, readColorTable, writeColorTable,
} from "./f75";
import { runExclusive } from "./hid-lock";
import type { LogFn } from "./webhid";

export interface EffectOffsets { bright: number; speedColor: number }
export interface F75Layout {
  effectSelectOffset: number | null;
  effects: Record<number, EffectOffsets>;
  debounceOffset: number | null;
  sleepOffset: number | null;
  paletteColorOffset: number | null;
}

export const EFFECT_TABLE_BASE = 64; // Ripple (id 7) anchors at 78-79 → base = 78 - 7*2
// Live-hardware confirmed (2026-08-19 knob probe): offset 10 tracked every
// knob-cycled effect (2→3→4→5) while the visible effect changed; byte 12
// stayed frozen and is NOT the select.
export const DEFAULT_EFFECT_SELECT_OFFSET = 10;
const LAYOUT_KEY = "aula.f75.layout";
const SNAPSHOT_KEY = "aula.f75.snapshot";

interface ConfigSnapshot { region: number[]; colors: number[] | null; ts: number }

export function effectOffsetsFor(id: number): EffectOffsets {
  return { bright: EFFECT_TABLE_BASE + id * 2, speedColor: EFFECT_TABLE_BASE + id * 2 + 1 };
}

export function encodeBrightness(level: number): number {
  return Math.max(1, Math.min(9, 1 + Math.round(level) * 2));
}
export function decodeBrightness(b: number): number {
  return Math.max(0, Math.min(4, Math.round((b - 1) / 2)));
}

export function loadLayout(): F75Layout | null {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    return raw ? JSON.parse(raw) as F75Layout : null;
  } catch { return null; }
}
export function saveLayout(l: F75Layout) { localStorage.setItem(LAYOUT_KEY, JSON.stringify(l)); }
export function clearLayout() { localStorage.removeItem(LAYOUT_KEY); }

/**
 * A stored offset is only usable if it points into the control bytes 0–63.
 * Offsets 64+ are the per-effect table and 126–127 the trailer
 * (docs/PROTOCOL.md); a stale or hand-edited layout must never steer a
 * settings write into those.
 */
export function controlOffset(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < EFFECT_TABLE_BASE
    ? value : null;
}

/** Effect-select offset: the calibrated one if valid, else the verified default (10). */
export function effectSelectOffset(layout: F75Layout | null = loadLayout()): number {
  return controlOffset(layout?.effectSelectOffset) ?? DEFAULT_EFFECT_SELECT_OFFSET;
}

/**
 * Debounce / sleep offsets in the wired config region. These are NOT known
 * from hardware (docs/PROTOCOL.md: "calibration-derived"), so they are null
 * unless a saved layout supplies a valid control-byte offset that does not
 * collide with the effect-select byte.
 */
export function calibratedOffsets(layout: F75Layout | null = loadLayout()): { debounce: number | null; sleep: number | null } {
  const sel = effectSelectOffset(layout);
  const pick = (v: unknown) => { const o = controlOffset(v); return o === sel ? null : o; };
  return { debounce: pick(layout?.debounceOffset), sleep: pick(layout?.sleepOffset) };
}

export function diffOffsets(probes: Map<number, Uint8Array>): number[] {
  const values = [...probes.values()];
  if (values.length < 2) return [];
  const out: number[] = [];
  const n = values[0]!.length;
  for (let o = 0; o < n; o++) {
    const first = values[0]![o];
    if (values.slice(1).some(v => v[o] !== first)) out.push(o);
  }
  return out;
}

export function classifySelect(probes: Map<number, Uint8Array>): number | null {
  const entries = [...probes.entries()];
  if (entries.length < 2) return null;
  const n = entries[0]![1].length;
  for (let o = 0; o < n; o++) {
    const readbacks = entries.map(([, r]) => r[o]);
    const varied = new Set(readbacks).size >= 2;
    const rangeLimited = readbacks.every(rb => rb <= 18); // effect ids are 0-18
    const echoesId = entries.some(([v, r]) => r[o] === v);
    if (varied && rangeLimited && echoesId) return o;
  }
  return null;
}

/**
 * Write-probe calibration. Fills the whole region with test patterns, so the
 * original region is written back in a `finally` — a failed probe write or
 * read must not leave the keyboard holding a fill pattern.
 */
export async function calibrate(device: HIDDevice, log: LogFn): Promise<F75Layout | null> {
  return runExclusive(device, async () => {
    let baseline: Uint8Array;
    try {
      baseline = await readConfigRegionStrict(device, log);
    } catch (err) {
      log(`Calibrate aborted: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }

    const probes = new Map<number, Uint8Array>();
    try {
      for (const v of [1, 9, 18, 255]) {
        const region = new Uint8Array(baseline);
        region.fill(v);
        await writeConfigRegion(device, region, log);
        const rb = await readConfigRegion(device, log);
        if (rb) probes.set(v, rb);
      }
    } finally {
      await writeConfigRegion(device, baseline, log);
    }

    const changed = diffOffsets(probes);
    log(`Calibrate: offsets responsive to writes: ${changed.join(",") || "(none)"}`);
    const select = classifySelect(probes);

    const layout: F75Layout = {
      effectSelectOffset: select,
      effects: Object.fromEntries(Object.keys(EFFECTS).map(
        (id) => [Number(id), effectOffsetsFor(Number(id))])),
      debounceOffset: select !== null ? select + 8 : null,
      sleepOffset: select !== null ? select + 9 : null,
      paletteColorOffset: null,
    };
    saveLayout(layout);
    log(`Calibrate: effect select offset = ${select ?? "unknown"}`);
    return layout;
  });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Visual sweep for the board's self-define DISPLAY slot. Raw-hidraw testing
 * proved the color table retains in slots 21 and 22, but whether either
 * actually RENDERS custom colors needs eyes. Paints three marker keys
 * (indices 2-4: red/green/blue) per candidate slot with a pause each.
 */
export async function probeSelfDefineSlots(device: HIDDevice, log: LogFn): Promise<void> {
  await runExclusive(device, async () => {
    let baseline: Uint8Array;
    try {
      baseline = await readConfigRegionStrict(device, log);
    } catch (err) {
      log(`LAB aborted: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }

    const table = new Uint8Array(512);
    const markers: Array<[number, [number, number, number]]> = [
      [2, [255, 0, 0]], [3, [0, 255, 0]], [4, [0, 0, 255]],
    ];
    for (const [i, [r, g, b]] of markers) { table[i * 4] = r; table[i * 4 + 1] = g; table[i * 4 + 2] = b; }

    log("LAB: watch keys 2-4 of row 1 (Tab/Q/W-ish). Each slot lights them red/green/blue IF it renders.");
    try {
      for (const v of [20, 21, 22, 23]) {
        const r = new Uint8Array(baseline); r[DEFAULT_EFFECT_SELECT_OFFSET] = v;
        await writeConfigRegion(device, r, log);
        await writeColorTable(device, table, log);
        log(`LAB: slot ${v} active — LOOK NOW (3.5s)...`);
        await sleep(3500);
      }
    } finally {
      await writeConfigRegion(device, baseline, log);
      log("LAB done, original state restored. Report which slot number lit the three keys.");
    }
  });
}

export function diffSamples(samples: Uint8Array[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (samples.length < 2) return out;
  const n = samples[0]!.length;
  for (let o = 0; o < n; o++) {
    if (!samples.slice(1).some(s => s[o] !== samples[0]![o])) continue;
    out.set(o, samples.map(s => s[o]));
  }
  return out;
}

export function selectCandidatesFromDiff(diff: Map<number, number[]>): number[] {
  return [...diff.entries()]
    .filter(([, vals]) => vals.every(v => v <= 18) && new Set(vals).size >= 2)
    .map(([o]) => o)
    .sort((a, b) => a - b);
}

function defaultLayout(): F75Layout {
  return {
    effectSelectOffset: DEFAULT_EFFECT_SELECT_OFFSET,
    effects: Object.fromEntries(Object.keys(EFFECTS).map(
      (id) => [Number(id), effectOffsetsFor(Number(id))])),
    debounceOffset: null,
    sleepOffset: null,
    paletteColorOffset: null,
  };
}

/**
 * Find the effect-select byte with ZERO writes: the user cycles effects on
 * the keyboard itself (knob short-press or Fn light-mode shortcut) while we
 * take config-region snapshots; the offset that tracks the visible effect
 * (values always 0-18) is the select byte. Write-probes caused USB resets,
 * so this is the safe path. Each read takes the device lock on its own so
 * the app stays usable during the 7 s waits.
 */
export async function probeSelectViaKnob(device: HIDDevice, log: LogFn): Promise<number | null> {
  log("Read-only select probe — no bytes are written to the keyboard.");
  const samples: Uint8Array[] = [];
  for (let round = 0; round < 4; round++) {
    if (round > 0) {
      log(`Round ${round}/3: switch to the NEXT effect on the keyboard now (knob short-press / Fn light-mode key)...`);
      await new Promise((r) => setTimeout(r, 7000));
      if (!device.opened) { log("Probe aborted: keyboard disconnected"); return null; }
    }
    const s = await runExclusive(device, () => readConfigRegion(device, log));
    if (s === null) { log("Probe aborted: config region read failed"); return null; }
    samples.push(s);
  }

  const diff = diffSamples(samples);
  const offsets = [...diff.keys()].sort((a, b) => a - b);
  for (const o of offsets) log(`  offset ${o}: ${diff.get(o)!.join(" → ")}`);
  const cands = selectCandidatesFromDiff(diff).filter(o => o < EFFECT_TABLE_BASE);
  log(`Probe: changed offsets ${offsets.join(",") || "(none)"}`);
  log(`Probe: effect-select candidates ${cands.join(",") || "(none)"}`);

  if (cands.length !== 1) {
    log(cands.length === 0
      ? "No candidate — make sure the VISIBLE effect actually changes between rounds, then re-run."
      : "Multiple candidates — re-run and cycle through more distinct effects.");
    return null;
  }

  const layout = loadLayout() ?? defaultLayout();
  layout.effectSelectOffset = cands[0]!;
  saveLayout(layout);
  log(`✓ Saved effect-select offset = ${cands[0]} — setEffect can now switch effects.`);
  return cands[0];
}

/** A stored region is safe to write back only if it is 128 bytes 0–255 ending in 5A A5. */
export function isValidRegionArray(a: unknown): a is number[] {
  return Array.isArray(a) && a.length === CFG_LEN
    && a.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 0xff)
    && hasConfigTrailer(Uint8Array.from(a));
}

function isValidColorArray(a: unknown): a is number[] {
  return Array.isArray(a) && a.length === 512
    && a.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 0xff);
}

export function loadSnapshot(): ConfigSnapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    return raw ? JSON.parse(raw) as ConfigSnapshot : null;
  } catch { return null; }
}

/**
 * Save the keyboard's current config region (and color table, best-effort)
 * as the "defaults" snapshot. Everything the app tweaks on this keyboard
 * (effects, brightness, speed, layout probes) is written through the config
 * region, so restoring this snapshot undoes all of those tweaks.
 */
export async function snapshotConfig(device: HIDDevice, log: LogFn): Promise<boolean> {
  return runExclusive(device, async () => {
    let region: Uint8Array;
    try {
      region = await readConfigRegionStrict(device, log);
    } catch (err) {
      log(`Snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }

    let colors: number[] | null = null;
    try {
      const t = await readColorTable(device, log);
      if (t) colors = Array.from(t);
    } catch { /* optional — color table snapshot is best-effort */ }

    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
      region: Array.from(region), colors, ts: Date.now(),
    } satisfies ConfigSnapshot));
    log(`Snapshot saved: config region (128B)${colors ? ` + color table (${colors.length}B)` : ""} at ${new Date().toLocaleTimeString("en", { hour12: false })}.`);
    return true;
  });
}

/**
 * Restore the config region (and color table, best-effort) from the last
 * snapshot. This is the safe way to undo every tweak made through the
 * config region, without zeroing unknown control bytes.
 */
export async function restoreSnapshot(device: HIDDevice, log: LogFn): Promise<boolean> {
  const snap = loadSnapshot();
  if (!snap?.region) { log("Restore failed: no snapshot saved yet. Click \"Snapshot defaults\" first."); return false; }
  if (!isValidRegionArray(snap.region)) {
    log("Restore failed: the saved snapshot is not a valid 128-byte config region (missing 5A A5 trailer). Take a new snapshot.");
    return false;
  }
  const region = Uint8Array.from(snap.region);
  const colors = isValidColorArray(snap.colors) ? Uint8Array.from(snap.colors) : null;
  if (snap.colors && !colors) log("WARN: the snapshot's color table is malformed — restoring the config region only.");

  return runExclusive(device, async () => {
    await writeConfigRegion(device, region, log);
    log("Config region restored from snapshot.");

    if (colors) {
      try {
        await writeColorTable(device, colors, log);
        log("Color table restored from snapshot.");
      } catch (err: unknown) {
        log(`WARN: color table restore failed (${err instanceof Error ? err.message : String(err)}) — config region is still restored.`);
      }
    }
    log("✓ Snapshot restore complete.");
    return true;
  });
}

/** Read the config region for a profile's lighting snapshot (validated, locked). */
export async function readLightingRegion(device: HIDDevice, log: LogFn): Promise<Uint8Array> {
  return runExclusive(device, () => readConfigRegionStrict(device, log));
}

/** Write a profile's lighting snapshot back; refuses anything that is not a valid region. */
export async function writeLightingRegion(device: HIDDevice, lighting: unknown, log: LogFn): Promise<void> {
  if (!isValidRegionArray(lighting)) {
    throw new Error("profile lighting is not a valid 128-byte config region (missing 5A A5 trailer), so it was not written");
  }
  const region = Uint8Array.from(lighting);
  await runExclusive(device, () => writeConfigRegion(device, region, log));
}
