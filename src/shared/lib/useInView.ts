import { useEffect, useRef, useState } from "react";

export function useInView<T extends Element>(rootMargin = "240px", once = true) {
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries[entries.length - 1]?.isIntersecting ?? false;
        setInView(visible);
        if (visible && once) observer.disconnect();
      },
      {
        root: document.getElementById("main-scroll"),
        rootMargin,
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootMargin, once]);

  return { ref, inView };
}
