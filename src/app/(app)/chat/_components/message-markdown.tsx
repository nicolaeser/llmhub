"use client";

import {
  Children,
  createContext,
  isValidElement,
  memo,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type JSX,
} from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { Card, Separator, Table } from "@heroui/react";
import { Image as ImageGlyph, Square, SquareCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import { MARKDOWN_COMPONENTS, MARKDOWN_PLUGINS, codeBlockOf } from "../../_components/markdown";
import { CODE_TONE_CLASS, highlightCode, languageOf, looksLikeJson } from "./code-highlight";
import { protectMath, repairStreamingMarkdown, webHref } from "./markdown-stream";

type Md<T extends keyof JSX.IntrinsicElements> = ComponentProps<T> & ExtraProps;

const STREAMING_HIGHLIGHT_CHARS = 8_000;
const LINK_CLASS = "text-accent underline underline-offset-2";
const CELL_ALIGN = { center: "text-center", right: "text-end" } as const;

const Streaming = createContext(false);

function useFrameValue(value: string, active: boolean): string {
  const [shown, setShown] = useState(value);
  const latest = useRef(value);
  const pending = useRef({ frame: 0 });
  useEffect(() => {
    latest.current = value;
    const box = pending.current;
    if (!active || box.frame) return;
    box.frame = requestAnimationFrame(() => {
      box.frame = 0;
      setShown(latest.current);
    });
  }, [value, active]);
  useEffect(() => {
    const box = pending.current;
    return () => {
      cancelAnimationFrame(box.frame);
      box.frame = 0;
    };
  }, []);
  return active ? shown : value;
}

const CODE_FLOW = {
  scroll: "overflow-x-auto p-3 font-mono text-xs leading-5 sm:text-sm sm:leading-6",
  wrap: "max-h-80 overflow-y-auto p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap",
} as const;

export const CodeBlock = memo(function CodeBlock({
  code,
  language,
  label,
  copyLabel,
  variant = "secondary",
  flow = "scroll",
}: {
  code: string;
  language: string | null;
  label?: string;
  copyLabel?: string;
  variant?: "secondary" | "tertiary";
  flow?: keyof typeof CODE_FLOW;
}) {
  const t = useTranslations("Markdown");
  const streaming = use(Streaming);
  const grammar = language ?? (looksLikeJson(code) ? "json" : null);
  const plain = streaming && code.length > STREAMING_HIGHLIGHT_CHARS;
  const tokens = useMemo(() => highlightCode(plain ? null : grammar, code), [plain, grammar, code]);
  return (
    <Card variant={variant} className="min-w-0 gap-0 p-0">
      <div className="flex items-center justify-between gap-2 py-1 pr-1 pl-3">
        <span className="truncate font-mono text-xs text-muted">{label || grammar || t("code")}</span>
        <CopyButton text={code} label={copyLabel ?? t("copyCode")} />
      </div>
      <Separator />
      <pre dir="ltr" className={CODE_FLOW[flow]}>
        <code>
          {tokens.map((token, index) =>
            token.tone ? (
              <span key={index} className={CODE_TONE_CLASS[token.tone]}>
                {token.text}
              </span>
            ) : (
              token.text
            ),
          )}
        </code>
      </pre>
    </Card>
  );
});

function ChatPre({ node }: Md<"pre">) {
  const { language, text } = codeBlockOf(node);
  return <CodeBlock code={text} language={languageOf(language)} label={language || undefined} />;
}

function InlineCode({ children }: Md<"code">) {
  return <code className="rounded-md bg-default box-decoration-clone px-1.5 py-0.5 font-mono text-sm break-words">{children}</code>;
}

function SmallInlineCode({ children }: Md<"code">) {
  return <code className="rounded bg-default box-decoration-clone px-1 py-0.5 font-mono text-xs break-words">{children}</code>;
}

function TaskBox({ type, checked }: Md<"input">) {
  if (type !== "checkbox") return null;
  return checked ? (
    <SquareCheck size={16} aria-hidden className="text-accent" />
  ) : (
    <Square size={16} aria-hidden className="text-muted" />
  );
}

function taskItem(lineClass: string) {
  return function TaskItem({ className, children }: Md<"li">) {
    if (!className?.includes("task-list-item")) {
      return (
        <li dir="auto" className="ps-1">
          {children}
        </li>
      );
    }
    const [box, ...rest] = Children.toArray(children);
    if (!isValidElement(box) || box.type !== TaskBox) return <li className="flex items-start gap-2">{children}</li>;
    return (
      <li className="flex items-start gap-2.5">
        <span className={`flex shrink-0 items-center ${lineClass}`}>{box}</span>
        <span dir="auto" className="min-w-0 flex-1">
          {rest}
        </span>
      </li>
    );
  };
}

function ChatLink({ href, children }: Md<"a">) {
  const safe = webHref(href);
  if (!safe) return <span>{children}</span>;
  return (
    <a href={safe} target="_blank" rel="noreferrer noopener" className={LINK_CLASS}>
      {children}
    </a>
  );
}

function ChatImage({ src, alt }: Md<"img">) {
  const t = useTranslations("Markdown");
  const safe = typeof src === "string" ? webHref(src) : null;
  const label = alt || t("image");
  if (!safe) return <span className="text-muted">{label}</span>;
  return (
    <a href={safe} target="_blank" rel="noreferrer noopener" className={LINK_CLASS}>
      <ImageGlyph size={14} aria-hidden className="me-1 inline align-text-bottom" />
      {label}
    </a>
  );
}

function ChatTable({ node, children }: Md<"table">) {
  const t = useTranslations("Markdown");
  const hasBody = node?.children.some((child) => child.type === "element" && child.tagName === "tbody") ?? false;
  return (
    <Table variant="secondary">
      <Table.ScrollContainer>
        <Table.Content aria-label={t("table")} className="w-max min-w-full">
          {children}
          {hasBody ? null : <Table.Body>{[]}</Table.Body>}
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  );
}

function ChatCell({ style, children }: Md<"td">) {
  const side = style?.textAlign;
  const align = side === "center" || side === "right" ? CELL_ALIGN[side] : "";
  return (
    <Table.Cell className={`max-w-xs min-w-16 align-top ${align}`}>
      <span dir="auto" className="block break-words">
        {children}
      </span>
    </Table.Cell>
  );
}

const SHARED_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  p: ({ children }) => <p dir="auto">{children}</p>,
  blockquote: ({ children }) => (
    <blockquote dir="auto" className="space-y-2 border-s-2 border-border ps-3 text-muted">
      {children}
    </blockquote>
  ),
  ul: ({ className, children }) => (
    <ul dir="auto" className={className?.includes("contains-task-list") ? "space-y-1" : "list-disc space-y-1 ps-5"}>
      {children}
    </ul>
  ),
  ol: ({ start, children }) => (
    <ol dir="auto" start={start} className="list-decimal space-y-1 ps-6">
      {children}
    </ol>
  ),
  a: ChatLink,
  img: ChatImage,
  table: ChatTable,
  td: ChatCell,
  pre: ChatPre,
  input: TaskBox,
};

const BASE_COMPONENTS: Components = {
  ...SHARED_COMPONENTS,
  h1: ({ children }) => (
    <h2 dir="auto" className="mt-6 text-xl font-semibold tracking-tight first:mt-0">
      {children}
    </h2>
  ),
  h2: ({ children }) => (
    <h3 dir="auto" className="mt-6 text-lg font-semibold tracking-tight first:mt-0">
      {children}
    </h3>
  ),
  h3: ({ children }) => (
    <h4 dir="auto" className="mt-4 text-base font-semibold first:mt-0">
      {children}
    </h4>
  ),
  h4: ({ children }) => (
    <h4 dir="auto" className="mt-4 text-base font-semibold first:mt-0">
      {children}
    </h4>
  ),
  h5: ({ children }) => (
    <h4 dir="auto" className="mt-4 font-semibold first:mt-0">
      {children}
    </h4>
  ),
  h6: ({ children }) => (
    <h4 dir="auto" className="mt-4 font-semibold first:mt-0">
      {children}
    </h4>
  ),
  code: InlineCode,
  li: taskItem("h-7"),
};

const SMALL_COMPONENTS: Components = {
  ...SHARED_COMPONENTS,
  code: SmallInlineCode,
  li: taskItem("h-6"),
};

const MarkdownBody = memo(function MarkdownBody({ source, small }: { source: string; small: boolean }) {
  const t = useTranslations("ChatThread");
  const footnotes = t("footnotes");
  const options = useMemo(
    () => ({ footnoteLabel: footnotes, footnoteLabelTagName: "h4", footnoteLabelProperties: {}, footnoteBackContent: () => [] }),
    [footnotes],
  );
  return (
    <ReactMarkdown
      remarkPlugins={MARKDOWN_PLUGINS}
      remarkRehypeOptions={options}
      components={small ? SMALL_COMPONENTS : BASE_COMPONENTS}
    >
      {source}
    </ReactMarkdown>
  );
});

export default memo(function MessageMarkdown({
  text,
  streaming = false,
  size = "base",
  muted = false,
}: {
  text: string;
  streaming?: boolean;
  size?: "base" | "sm";
  muted?: boolean;
}) {
  const shown = useFrameValue(text, streaming);
  const source = useMemo(() => protectMath(streaming ? repairStreamingMarkdown(shown) : shown), [shown, streaming]);
  const type = size === "sm" ? "space-y-3 text-sm leading-6" : "space-y-4 text-base leading-7";
  return (
    <div className={`min-w-0 break-words ${type} ${muted ? "text-muted" : "text-foreground"}`}>
      <Streaming value={streaming}>
        <MarkdownBody source={source} small={size === "sm"} />
      </Streaming>
    </div>
  );
});
