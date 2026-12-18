import { describe, expect, it, vi } from "vitest";
import {
  createThumbnailStore,
  thumbnailBucket,
  thumbnailType,
  type ThumbnailRenderer,
} from "./localThumbnails";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("local image thumbnails", () => {
  it("rounds display sizes into shared buckets", () => {
    expect(thumbnailBucket(0)).toBe(96);
    expect(thumbnailBucket(112)).toBe(128);
    expect(thumbnailBucket(129)).toBe(192);
    expect(thumbnailBucket(5000)).toBe(1024);
    expect(thumbnailType("/a/photo.JPG")).toBe("image/jpeg");
    expect(thumbnailType("/a/art.png")).toBe("image/png");
  });

  it("shares one render per file and size and limits parallel decodes", async () => {
    const pending: Array<ReturnType<typeof deferred<Awaited<ReturnType<ThumbnailRenderer>>>>> = [];
    const render = vi.fn<ThumbnailRenderer>(() => {
      const next = deferred<Awaited<ReturnType<ThumbnailRenderer>>>();
      pending.push(next);
      return next.promise;
    });
    let created = 0;
    const store = createThumbnailStore({
      render,
      concurrency: 2,
      createUrl: () => `blob:${++created}`,
      revokeUrl: () => undefined,
    });
    const first = store.get("/a.jpg", "http://127.0.0.1/a?t=1", 112);
    expect(store.get("/a.jpg", "http://127.0.0.1/a?t=2", 120)).toBe(first);
    void store.get("/b.jpg", "http://127.0.0.1/b", 112);
    void store.get("/c.jpg", "http://127.0.0.1/c", 112);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenCalledWith("http://127.0.0.1/a?t=1", 128, "image/jpeg");

    pending[0].resolve({ blob: new Blob(["x"]), width: 3000, height: 2000 });
    await expect(first).resolves.toEqual({ url: "blob:1", width: 3000, height: 2000 });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(3));
  });

  it("falls back to the original and revokes evicted thumbnails", async () => {
    const revoked: string[] = [];
    let count = 0;
    const store = createThumbnailStore({
      render: async (source) =>
        source.includes("small")
          ? { blob: null, width: 80, height: 80 }
          : { blob: new Blob(["x"]), width: 4000, height: 3000 },
      limit: 2,
      createUrl: () => `blob:${++count}`,
      revokeUrl: (url) => revoked.push(url),
    });
    await expect(store.get("/small.jpg", "small", 112)).resolves.toEqual({
      url: null,
      width: 80,
      height: 80,
    });
    await store.get("/one.jpg", "one", 112);
    await store.get("/two.jpg", "two", 112);
    expect(store.size).toBe(2);
    await vi.waitFor(() => expect(revoked).toEqual([]));
    await store.get("/three.jpg", "three", 112);
    await vi.waitFor(() => expect(revoked).toEqual(["blob:1"]));

    const failing = createThumbnailStore({
      render: async () => {
        throw new Error("decode failed");
      },
    });
    await expect(failing.get("/bad.jpg", "bad", 112)).resolves.toBeNull();
  });

  it("turns itself off when the first thumbnails all fail", async () => {
    const store = createThumbnailStore({
      render: async () => {
        throw new Error("blocked");
      },
      failureLimit: 3,
    });
    expect(store.disabled).toBe(false);
    await store.get("/a.jpg", "a", 112);
    await store.get("/b.jpg", "b", 112);
    expect(store.disabled).toBe(false);
    await store.get("/c.jpg", "c", 112);
    expect(store.disabled).toBe(true);

    let fail = false;
    const recovering = createThumbnailStore({
      render: async () => {
        if (fail) throw new Error("missing file");
        return { blob: new Blob(["x"]), width: 4000, height: 3000 };
      },
      failureLimit: 2,
      createUrl: () => "blob:ok",
    });
    await recovering.get("/ok.jpg", "ok", 112);
    fail = true;
    await recovering.get("/gone1.jpg", "gone1", 112);
    await recovering.get("/gone2.jpg", "gone2", 112);
    // Once thumbnails have worked, single missing files do not turn them off.
    expect(recovering.disabled).toBe(false);
  });
});
