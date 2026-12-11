"use client";

import { useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Nodes, Root } from "mdast";
import styles from "./assistant-response.module.css";

// Transform display text only. Stored evidence and code examples remain intact.
function hideCitations({ streaming }: { streaming: boolean }) {
  return (tree: Root) => {
    function visit(node: Nodes) {
      if (node.type === "text") {
        node.value = node.value.replace(/[ \t]*\[S\d+\]/g, "");
        if (streaming && node.position?.end.offset === tree.position?.end.offset) {
          node.value = node.value.replace(/[ \t]*\[S?\d*$/, "");
        }
      }
      if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
  };
}

function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function ResponseImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span className={styles.imageFallback}>{alt || "Image unavailable"}</span>;
  // Evidence may contain arbitrary remote URLs, so Next image optimization is unsuitable here.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={alt || "Response image"} title={title} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export default function AssistantResponse({ content, streaming = false }: { content: string; streaming?: boolean }) {
  return <div className={styles.response}>
    <Markdown
      skipHtml
      remarkPlugins={[remarkGfm, [hideCitations, { streaming }]]}
      urlTransform={httpUrl}
      components={{
        a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{children}</a> : <span>{children}</span>,
        img: ({ src, alt, title }) => <ResponseImage key={typeof src === "string" ? src : "blocked"} src={typeof src === "string" ? src : undefined} alt={alt} title={title} />,
        table: ({ children }) => <div className={styles.tableScroll} role="region" aria-label="Answer table" tabIndex={0}><table>{children}</table></div>,
      }}
    >{content}</Markdown>
  </div>;
}
