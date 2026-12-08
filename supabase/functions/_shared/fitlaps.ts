// Ndure · read the laps your watch recorded from a Garmin activity download (ZIP → .FIT)
// deno-lint-ignore-file no-explicit-any
import { unzipSync } from "npm:fflate@0.8.2";
import { Decoder, Stream } from "npm:@garmin/fitsdk@21.221.0";

export type FitLap = {
  n: number; t0: number; dur: number; elapsed: number; dist: number | null;
  hr: number | null; hrMax: number | null; speed: number | null; maxSpeed: number | null;
  power: number | null; cadence: number | null; ascent: number | null;
  intensity: string | null; trigger: string | null; step: number | null;
};

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
const r3 = (x: number | null) => (x == null ? null : Math.round(x * 1000) / 1000);

export function lapsFromZip(zip: Uint8Array): FitLap[] | null {
  let fit: Uint8Array | null = zip;
  // Garmin sends a ZIP; accept a bare .FIT too
  if (zip[0] === 0x50 && zip[1] === 0x4b) {
    const files = unzipSync(zip);
    const name = Object.keys(files).find((n) => /\.fit$/i.test(n));
    fit = name ? files[name] : null;
  }
  if (!fit) return null;
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.isFIT()) return null;
  const { messages } = decoder.read({ convertDateTimesToDates: true, includeUnknownData: false });
  const laps: any[] = messages?.lapMesgs ?? [];
  if (!laps.length) return null;
  const start0 = laps[0].startTime instanceof Date ? laps[0].startTime.getTime() : null;
  let timer = 0;
  return laps.map((l, k) => {
    const dur = num(l.totalTimerTime) ?? num(l.totalElapsedTime) ?? 0;
    const lap: FitLap = {
      n: k + 1,
      t0: r1(timer)!, // timer seconds from the start, same clock as the track's t
      dur: r1(dur)!,
      elapsed: r1(num(l.totalElapsedTime) ?? dur)!,
      dist: r1(num(l.totalDistance)),
      hr: num(l.avgHeartRate), hrMax: num(l.maxHeartRate),
      speed: r3(num(l.enhancedAvgSpeed) ?? num(l.avgSpeed)),
      maxSpeed: r3(num(l.enhancedMaxSpeed) ?? num(l.maxSpeed)),
      power: num(l.avgPower), cadence: num(l.avgRunningCadence) ?? num(l.avgCadence),
      ascent: num(l.totalAscent),
      intensity: l.intensity != null ? String(l.intensity) : null,
      trigger: l.lapTrigger != null ? String(l.lapTrigger) : null,
      step: num(l.wktStepIndex),
    };
    timer += dur;
    void start0;
    return lap;
  });
}
