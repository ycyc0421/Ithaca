import { Children, isValidElement, memo, useMemo, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { INK_MS, type InkBatch } from "../hooks/useSmoothStream.ts";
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

function InkRun({ start, at, children }: InkBatch & { children: ReactNode }) {
  // Markdown can reparent text (e.g. when ** closes). Resume the original fade on mount;
  // changing the delay on subsequent renders would advance the same CSS clock twice.
  const [delay] = useState(() => Math.min(0, at - performance.now()));
  return (
    <span className="ink-word" data-ink={start} style={{ animationDuration: `${INK_MS}ms`, animationDelay: `${delay}ms` }}>
      {children}
    </span>
  );
}

const components: Components = {
  span({ node, children, ...props }) {
    const { dataInk, dataAt } = node?.properties ?? {};
    if (typeof dataInk !== "number" || typeof dataAt !== "number") return <span {...props}>{children}</span>;
    return <InkRun key={dataAt} start={dataInk} at={dataAt}>{children}</InkRun>;
  },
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
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

/** Split just the live tail at reveal boundaries, not every character in the reply. */
function inkify(node: HastNode, ink: InkBatch[]): void {
  if (!node.children) return;
  const out: HastNode[] = [];
  for (const child of node.children) {
    const start = child.position?.start?.offset;
    const end = child.position?.end?.offset;
    if (end !== undefined && end <= ink[0]!.start) {
      out.push(child);
      continue;
    }
    if (child.type === "element") {
      if (child.tagName !== "pre" && child.tagName !== "code") inkify(child, ink);
      out.push(child);
      continue;
    }
    // Escapes, entities and generated text may not map 1:1 onto the source. Leave them intact.
    if (child.type !== "text" || !child.value || start === undefined || end === undefined || end - start !== child.value.length) {
      out.push(child);
      continue;
    }
    if (start < ink[0]!.start) out.push({ type: "text", value: child.value.slice(0, ink[0]!.start - start) });
    for (const [i, batch] of ink.entries()) {
      const from = Math.max(start, batch.start);
      const to = Math.min(end, ink[i + 1]?.start ?? end);
      if (from >= to) continue;
      out.push({
        type: "element",
        tagName: "span",
        properties: { dataInk: from, dataAt: batch.at },
        children: [{ type: "text", value: child.value.slice(from - start, to - start) }],
      });
    }
  }
  node.children = out;
}

function rehypeInk(options: { ink: InkBatch[] }) {
  return (tree: unknown) => inkify(tree as HastNode, options.ink);
}

/** Ithaca's voice: Markdown, rendered without raw HTML (react-markdown escapes it). */
export const Markdown = memo(function Markdown({ text, ink }: { text: string; ink?: InkBatch[] }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={ink?.length ? [[rehypeInk, { ink }]] : undefined}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
});
