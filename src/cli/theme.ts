import type { EditorTheme, MarkdownTheme, SelectListTheme } from "@earendil-works/pi-tui";

const wrap =
  (open: string, close = "\x1b[0m") =>
  (text: string): string =>
    `${open}${text}${close}`;

export const ansi = {
  reset: "\x1b[0m",
  bold: wrap("\x1b[1m"),
  dim: wrap("\x1b[2m"),
  italic: wrap("\x1b[3m"),
  underline: wrap("\x1b[4m"),
  strike: wrap("\x1b[9m"),
  cyan: wrap("\x1b[36m"),
  brightCyan: wrap("\x1b[96m"),
  green: wrap("\x1b[32m"),
  yellow: wrap("\x1b[33m"),
  red: wrap("\x1b[31m"),
  magenta: wrap("\x1b[35m"),
  gray: wrap("\x1b[90m"),
  white: wrap("\x1b[97m"),
  bgSubtle: (text: string) => `\x1b[48;5;235m${text}\x1b[0m`,
  bgPanel: (text: string) => `\x1b[48;5;236m${text}\x1b[0m`,
  bgBadge: (text: string) => `\x1b[48;5;24m\x1b[97m${text}\x1b[0m`,
};

export const SELECT_LIST_THEME: SelectListTheme = {
  selectedPrefix: (text) => ansi.brightCyan(ansi.bold(text)),
  selectedText: (text) => ansi.brightCyan(ansi.bold(text)),
  description: (text) => ansi.gray(text),
  scrollInfo: (text) => ansi.gray(text),
  noMatch: (text) => ansi.gray(text),
};

export const EDITOR_THEME: EditorTheme = {
  borderColor: (text) => ansi.gray(text),
  selectList: SELECT_LIST_THEME,
};

export const MARKDOWN_THEME: MarkdownTheme = {
  heading: (text) => ansi.bold(ansi.brightCyan(text)),
  link: (text) => ansi.underline(ansi.cyan(text)),
  linkUrl: (text) => ansi.gray(text),
  code: (text) => ansi.yellow(text),
  codeBlock: (text) => ansi.white(text),
  codeBlockBorder: (text) => ansi.gray(text),
  quote: (text) => ansi.italic(ansi.gray(text)),
  quoteBorder: (text) => ansi.gray(text),
  hr: (text) => ansi.gray(text),
  listBullet: (text) => ansi.cyan(text),
  bold: (text) => ansi.bold(text),
  italic: (text) => ansi.italic(text),
  strikethrough: (text) => ansi.strike(text),
  underline: (text) => ansi.underline(text),
};

export function shortId(id: string): string {
  if (id.length <= 12) return id;
  const prefixEnd = id.indexOf("_") + 1;
  return id.slice(0, prefixEnd) + id.slice(prefixEnd).replaceAll("-", "").slice(-8);
}

export function formatDiffColored(diff: string): string[] {
  return diff.split("\n").map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) return ansi.bold(ansi.gray(line));
    if (line.startsWith("@@")) return ansi.cyan(line);
    if (line.startsWith("+")) return ansi.green(line);
    if (line.startsWith("-")) return ansi.red(line);
    return ansi.gray(line);
  });
}
