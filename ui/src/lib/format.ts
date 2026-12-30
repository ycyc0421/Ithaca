const CN_DIGITS = ["〇", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

function cnNumber(n: number): string {
  if (n <= 10) return CN_DIGITS[n] ?? String(n);
  if (n < 20) return "十" + (CN_DIGITS[n - 10] ?? "");
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return (CN_DIGITS[tens] ?? "") + "十" + (ones ? (CN_DIGITS[ones] ?? "") : "");
}

export function partOfDay(hour: number): string {
  if (hour < 5) return "深夜";
  if (hour < 8) return "清晨";
  if (hour < 11) return "上午";
  if (hour < 13) return "中午";
  if (hour < 18) return "下午";
  if (hour < 22) return "晚上";
  return "深夜";
}

/** `十二月三十日 · 下午` (year prefixed when it is not this year). */
export function dayDividerLabel(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const md = `${cnNumber(d.getMonth() + 1)}月${cnNumber(d.getDate())}日`;
  const year = d.getFullYear() !== n.getFullYear() ? `${d.getFullYear()}年` : "";
  return `${year}${md} · ${partOfDay(d.getHours())}`;
}

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function clockTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function relativeTime(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "刚刚";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.round(h / 24);
  if (days < 30) return `${days} 天前`;
  return dayDividerLabel(ts, now).split(" · ")[0] ?? "";
}

/** `/home/ada/projects/Ithaca` → `~/projects/Ithaca` given the home path. */
export function tildify(path: string | null | undefined, home?: string | null): string {
  if (!path) return "";
  if (home && (path === home || path.startsWith(home.endsWith("/") ? home : home + "/"))) {
    return "~" + path.slice(home.replace(/\/$/, "").length);
  }
  const m = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(path);
  if (m) return "~" + (m[1] ?? "");
  return path;
}

export function compactNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 10_000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
}

export function audienceTag(kind: string, deskId: string): string {
  if (kind === "group") return deskId.startsWith("group:") ? deskId : `group:${deskId}`;
  return kind;
}
