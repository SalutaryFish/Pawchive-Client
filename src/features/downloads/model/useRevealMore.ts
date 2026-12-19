import { useEffect, useRef, useState } from "react";

/**
 * Render a long list in chunks and reveal the next chunk when a sentinel
 * near the end of the list scrolls into view.
 */
export function useRevealMore(total: number, chunk: number, resetKey: unknown = null) {
  const [count, setCount] = useState(chunk);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCount(chunk);
  }, [chunk, resetKey]);

  useEffect(() => {
    if (count >= total) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    if (typeof IntersectionObserver === "undefined") {
      setCount(total);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setCount((value) => Math.min(value + chunk, total));
        }
      },
      { root: document.getElementById("main-scroll"), rootMargin: "800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [chunk, count, total]);

  return { count: Math.min(count, total), more: count < total, sentinelRef };
}
