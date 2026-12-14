import { useLayoutEffect, useRef } from "react";
import { api } from "./api";
import { useAppStore } from "../app/store";
import { cn } from "./lib/format";

/**
 * Render backend-sanitized HTML. Links are intercepted and opened in the
 * system browser so the application webview never navigates away.
 */
export function SanitizedHtml({
  html,
  className,
}: {
  html: string;
  className?: string;
}) {
  const reportError = useAppStore((state) => state.reportError);

  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    // Template contents are inert. Remove the original sources before any
    // image enters the document, including during the first render.
    const template = document.createElement("template");
    template.innerHTML = html;
    const images = Array.from(template.content.querySelectorAll("img[src]"), (image) => {
      const url = image.getAttribute("src")!;
      image.removeAttribute("src");
      return { image, url };
    });
    root.replaceChildren(template.content);

    let disposed = false;
    let next = 0;
    const load = async () => {
      while (!disposed && next < images.length) {
        const { image, url } = images[next++];
        if (!url.startsWith("https://")) continue;
        try {
          const media = await api.resolveMedia(url);
          if (!disposed && media.kind === "image" && media.url.startsWith("http://127.0.0.1:")) {
            image.setAttribute("src", media.url);
          }
        } catch {
          // Leave the alt text in place. A direct fallback bypasses DNS checks.
        }
      }
    };
    for (let i = 0; i < Math.min(4, images.length); i++) void load();
    return () => {
      disposed = true;
    };
  }, [html]);

  return (
    <div
      className={cn("prose-pawchive", className)}
      onClick={(event) => {
        const anchor = (event.target as HTMLElement).closest("a");
        if (!anchor) return;
        const href = anchor.getAttribute("href");
        if (!href) return;
        event.preventDefault();
        void Promise.resolve(api.openExternal(href)).catch((error) => {
          reportError(error, "Could not open this link");
        });
      }}
      ref={container}
    />
  );
}
