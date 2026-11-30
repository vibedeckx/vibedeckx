"use client";

import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { Download, ImageOff, Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { remoteServerIdOf } from "@/lib/remote-session-id";
import { useRemoteServerName } from "@/hooks/use-remote-server-names";
import { useFileNavigation } from "./file-navigation-context";
import { classifyExternalRef } from "./file-ref-link";
import { ZoomableImage } from "./zoomable-image";

// Inline images an agent writes as markdown with a path on ITS machine —
// Codex in particular answers with `![caption](/tmp/shot.png)`, assuming a
// renderer that can read local files. Handed to the browser verbatim, that
// path becomes `https://<hub>/tmp/shot.png`, which the hub answers with the
// SPA's index.html: a broken <img>, and streamdown's download button (a bare
// fetch that never checks the response) saves the HTML as `shot.png`.
//
// Such a src is fetched the way the file-ref hover preview does it —
// api.getFileBlob reads the absolute path on the agent's machine (or the
// cross-remote machine that wrote it), authFetch carries the auth header —
// and the bytes are shown and downloaded from an object URL.

// Inline images stop here; a bigger file is still one click away in Files.
const INLINE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// True while the message this markdown belongs to is still being streamed.
// The src may be half-written then, and fetching on every partial would fan
// out requests, so loading waits for the message to settle.
export const MarkdownStreamingContext = createContext(false);

/**
 * The absolute agent-machine path an <img src> points at, or null when the
 * src is something the browser can load itself (http(s), data:, blob:, …).
 * remark percent-encodes non-ASCII in URLs, so the path is decoded back.
 */
export function agentLocalImagePath(src: unknown): string | null {
  if (typeof src !== "string" || src === "") return null;
  let path = src;
  if (path.startsWith("file://")) path = path.slice("file://".length);
  else if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) return null;
  try {
    path = decodeURI(path);
  } catch {
    // Not valid percent-encoding — take it as written.
  }
  return classifyExternalRef(path) === "image" ? path : null;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || "image";
}

type ImgProps = ComponentProps<"img"> & { node?: unknown };

// The markdown `img` renderer. Agent-machine paths go through
// AgentLocalImage; anything else renders as a plain image.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function MarkdownImage({ node: _node, src, alt, className, ...rest }: ImgProps) {
  const path = agentLocalImagePath(src);
  if (path) return <AgentLocalImage path={path} alt={alt ?? ""} />;
  if (!src) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src as string} alt={alt ?? ""} className={className ?? "max-w-full rounded-lg"} {...rest} />;
}

// Tagged with the request it answers, so a result for an earlier path or
// scope reads as "still loading" instead of showing the wrong file.
type LoadResult = { key: string } & (
  | { kind: "ready"; url: string; serverId: string | null }
  | { kind: "error"; message: string }
);

/**
 * An image file on the agent's machine, shown inline. Fetches once the
 * message has stopped streaming and the image has scrolled near the
 * viewport, so a long transcript does not pull every screenshot on open.
 *
 * Rendered from inside markdown paragraphs, so it is built from <span>s.
 */
export function AgentLocalImage({ path, alt }: { path: string; alt?: string }) {
  const { scope, openFile } = useFileNavigation();
  const streaming = useContext(MarkdownStreamingContext);
  const hostRef = useRef<HTMLSpanElement>(null);
  // No IntersectionObserver (tests, old browsers): load straight away.
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [result, setResult] = useState<LoadResult | null>(null);
  const label = alt || basename(path);

  useEffect(() => {
    if (visible) return;
    const el = hostRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisible(true);
      },
      { rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  const projectId = scope?.projectId;
  const branch = scope?.branch ?? null;
  const sessionId = scope?.sessionId ?? null;
  const canLoad = !!projectId && !streaming && visible;
  const requestKey = `${projectId}\u0000${branch}\u0000${sessionId}\u0000${path}`;
  const state = result && result.key === requestKey ? result : null;

  useEffect(() => {
    if (!canLoad || !projectId) return;
    let url: string | null = null;
    let cancelled = false;
    api
      .getFileBlob(projectId, path, branch, sessionId)
      .then(({ blob, serverId }) => {
        if (cancelled) return;
        if (blob.size > INLINE_IMAGE_MAX_BYTES) {
          setResult({ key: requestKey, kind: "error", message: "Too large to show inline" });
          return;
        }
        url = URL.createObjectURL(blob);
        setResult({ key: requestKey, kind: "ready", url, serverId });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "";
        setResult({
          key: requestKey,
          kind: "error",
          message: /not found/i.test(msg) ? "File not found" : "Couldn't load image",
        });
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [canLoad, requestKey, projectId, branch, sessionId, path]);

  const serverId = state?.kind === "ready" ? state.serverId : null;
  const foreign = serverId !== null && serverId !== remoteServerIdOf(sessionId ?? "");
  const { label: machine } = useRemoteServerName(foreign ? serverId : null);

  const pathLink = (
    <a
      href="#"
      title="Open in Files"
      className="font-mono break-all underline decoration-dotted underline-offset-2 hover:text-foreground hover:decoration-solid"
      onClick={(e) => {
        e.preventDefault();
        openFile(path, null);
      }}
    >
      {path}
    </a>
  );

  if (state?.kind === "ready") {
    const download = () => {
      const a = document.createElement("a");
      a.href = state.url;
      a.download = basename(path);
      document.body.appendChild(a);
      a.click();
      a.remove();
    };
    return (
      <span ref={hostRef} className="group/agentimg relative my-3 inline-block max-w-full align-top" data-agent-local-image={path}>
        <ZoomableImage src={state.url} alt={label} className="block max-h-[28rem] max-w-full rounded-lg object-contain" />
        <button
          type="button"
          onClick={download}
          title="Download image"
          aria-label="Download image"
          className="absolute right-2 top-2 hidden h-7 w-7 items-center justify-center rounded-md border border-border bg-background/90 text-muted-foreground shadow-sm hover:text-foreground group-hover/agentimg:flex"
        >
          <Download className="h-3.5 w-3.5" />
        </button>
        {machine && (
          <span className="mt-1 block text-xs text-muted-foreground">
            on <span className="text-foreground">{machine}</span>
          </span>
        )}
      </span>
    );
  }

  const failed = state?.kind === "error";
  return (
    <span
      ref={hostRef}
      className="my-2 flex max-w-full items-start gap-2 rounded-md border border-dashed border-border px-2.5 py-2 text-xs text-muted-foreground"
      data-agent-local-image={path}
    >
      {failed ? (
        <ImageOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      ) : (
        <Loader2 className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${canLoad ? "animate-spin" : ""}`} />
      )}
      <span className="min-w-0">
        <span className="block">
          {state?.kind === "error" ? state.message : projectId ? "Loading image…" : "Image on the agent's machine"}
          {alt ? <> — {alt}</> : null}
        </span>
        <span className="block">{pathLink}</span>
      </span>
    </span>
  );
}
