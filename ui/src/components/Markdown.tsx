import { Children, isValidElement, memo, useMemo, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { highlight } from "../lib/highlight.ts";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

export function CodeBlock({ code, language }: { code: string; language: string | null }) {
  const [copied, setCopied] = useState(false);
  const html = useMemo(() => highlight(code, language), [code, language]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard unavailable: nothing to do quietly */
    }
  };
  return (
    <figure className="code-block">
      <figcaption>
        <span className="code-lang">{language ?? ""}</span>
        <button type="button" className="quiet-button code-copy" onClick={copy} aria-label="复制代码">
          {copied ? "已复制" : "复制"}
        </button>
      </figcaption>
      <pre>
        {html !== null ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </figure>
  );
}

const components: Components = {
  pre({ children }) {
    const child = Children.toArray(children)[0];
    if (isValidElement(child)) {
      const el = child as ReactElement<{ className?: string; children?: ReactNode }>;
      const m = /language-([\w+-]+)/.exec(el.props.className ?? "");
      const code = textOf(el.props.children).replace(/\n$/, "");
      return <CodeBlock code={code} language={m?.[1] ?? null} />;
    }
    return <pre>{children}</pre>;
  },
  a({ children, href }) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="table-wrap">
        <table>{children}</table>
      </div>
    );
  },
};

/** Minimal HAST shape: enough to walk text without depending on @types/hast. */
interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { offset?: number } };
}

/**
 * Natural ink units: one CJK character or full-width punctuation mark at a time, otherwise a
 * Latin-style word with its trailing whitespace. The `u` flag keeps surrogate pairs whole.
 */
const INK_UNIT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]+\s*|\s+/gu;

function inkify(node: HastNode, settledLength: number): void {
  if (!node.children) return;
  const out: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === "element") {
      // Code blocks keep their exact text: CodeBlock highlights it via dangerouslySetInnerHTML.
      if (child.tagName !== "pre") inkify(child, settledLength);
      out.push(child);
      continue;
    }
    if (child.type !== "text" || !child.value || !child.value.trim()) {
      out.push(child);
      continue;
    }
    const base = child.position?.start?.offset;
    for (const match of child.value.matchAll(INK_UNIT)) {
      // A monotonic source offset per unit: grown text never shifts earlier units, so React
      // keeps their spans (no re-mount, no re-flash) and settled ones skip the bloom entirely.
      const offset = base === undefined ? undefined : base + match.index;
      const settled = offset !== undefined && offset + match[0].length <= settledLength;
      out.push({
        type: "element",
        tagName: "span",
        properties: { className: settled ? ["ink-word", "is-settled"] : ["ink-word"], ...(offset !== undefined && { dataInk: offset }) },
        children: [{ type: "text", value: match[0] }],
      });
    }
  }
  node.children = out;
}

function rehypeInk(options: { settledLength: number }) {
  return (tree: unknown) => inkify(tree as HastNode, options.settledLength);
}

/** Ithaca's voice: Markdown, rendered without raw HTML (react-markdown escapes it). */
export const Markdown = memo(function Markdown({
  text,
  revealing = false,
  settledLength = 0,
}: {
  text: string;
  /** While a live turn is being written, wrap words in blooming ink spans. */
  revealing?: boolean;
  settledLength?: number;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={revealing ? [[rehypeInk, { settledLength }]] : undefined}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
});
