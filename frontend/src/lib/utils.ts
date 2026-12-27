import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

export function readPref<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`fm.${key}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

export function writePref(key: string, value: unknown) {
  try {
    localStorage.setItem(`fm.${key}`, JSON.stringify(value));
  } catch {
    /* storage unavailable — preference simply isn't persisted */
  }
}

export function truncate(s: string | null | undefined, n: number) {
  if (!s) return "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export const CHART_COLORS = ["#0e7c6b", "#3b6fb6", "#c98a1b", "#8a5a9e", "#d0654f", "#6f8f3a", "#3aa0c8", "#c25a7c", "#a68a5b", "#5f6b7a"];
