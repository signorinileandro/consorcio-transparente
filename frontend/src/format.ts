import { locale, t } from "./i18n";

/** Lovelace as ADA, e.g. "1.015 ADA" (es) or "1,015 ADA" (en). */
export function ada(lovelace: bigint, opts: { unit?: boolean } = {}): string {
  const n = Number(lovelace) / 1_000_000;
  const s = n.toLocaleString(locale(), { maximumFractionDigits: 2 });
  return opts.unit === false ? s : `${s} ADA`;
}

/** ADA typed by a person ("12,5" or "12.5") as lovelace, or null if invalid. */
export function parseAda(input: string): bigint | null {
  const clean = input.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{0,6})?$/.test(clean)) return null;
  const [whole, frac = ""] = clean.split(".");
  const lovelace = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  return lovelace > 0n ? lovelace : null;
}

export const pct = (part: number, total: number): string =>
  `${(total === 0 ? 0 : (part * 100) / total).toLocaleString(locale(), { maximumFractionDigits: 1 })} %`;

export function shortHash(hex: string, head = 8, tail = 6): string {
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export const date = (ms: number): string =>
  new Date(ms).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

export const dateTime = (ms: number): string =>
  new Date(ms).toLocaleString(locale(), {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });

/** A remaining time in its two largest units, e.g. "20 d 23 h" or "4 min 10 s". */
export function remaining(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const parts: [number, Parameters<typeof t>[0]][] = [
    [Math.floor(s / 86400), "time.days"],
    [Math.floor((s % 86400) / 3600), "time.hours"],
    [Math.floor((s % 3600) / 60), "time.minutes"],
    [s % 60, "time.seconds"],
  ];
  const first = parts.findIndex(([n]) => n > 0);
  if (first === -1) return t("time.seconds", { n: 0 });
  return parts
    .slice(first, first + 2)
    .filter(([n]) => n > 0)
    .map(([n, key]) => t(key, { n }))
    .join(" ");
}

/** A duration as words: whole days when it is at least one, else minutes. */
export function duration(ms: number): string {
  const days = ms / 86_400_000;
  if (days >= 1 && Number.isInteger(days)) return t("time.daysLong", { n: days });
  return t("time.minutesLong", { n: Math.round(ms / 60_000) });
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Escape text for HTML: every chain value goes through this. */
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);
