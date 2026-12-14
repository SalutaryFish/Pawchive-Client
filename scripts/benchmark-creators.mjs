// Run against the local production preview only. Playwright is optional
// development tooling and may be installed outside the project.
import { createRequire } from "node:module";
import { preview } from "vite";

const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "http://127.0.0.1:15443";

/* global window, document, requestAnimationFrame, performance */
function archiveFixture() {
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback() {},
    async invoke(command, args) {
      switch (command) {
        case "get_settings":
          return {
            sidebarVisible: true, postCardSize: "medium", resumePlayback: true, loadAheadPages: 1,
            autoCheckUpdates: false, hiddenKeywords: [], blockedCreators: [], accentColor: "#d6aea8",
            mediaFilter: "all", volume: 1, playbackSpeed: 1,
          };
        case "get_config":
          return {
            apiBase: "https://example.org", staticBase: "https://example.org",
            imageBase: "https://example.org", fileBase: "https://example.org", appVersion: "1.0.9",
          };
        case "get_creator_index_status":
          return { count: 100000, syncedAt: Date.now() / 1000 };
        case "list_creators":
          return {
            items: Array.from({ length: 60 }, (_, i) => ({
              id: String(args.offset + i + 1), name: "Test " + (args.offset + i),
              service: "patreon", is_favorite: false, updated: 1763039000, favorited: 132,
            })),
            offset: args.offset, hasMore: args.offset < 1140, total: 1200, synced: true,
          };
        case "get_account_state": return { loggedIn: false };
        case "get_popular_posts": return { items: [], hasMore: false };
        case "can_transcode": return false;
        default: return [];
      }
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

async function measure(browser, width, height) {
  const page = await browser.newPage({
    viewport: { width, height }, userAgent: width === 390 ? "iPhone" : "Macintosh",
  });
  const session = await page.context().newCDPSession(page);
  async function heapMiB() {
    await session.send("HeapProfiler.collectGarbage");
    const { usedSize } = await session.send("Runtime.getHeapUsage");
    return Number((usedSize / 1048576).toFixed(1));
  }
  await page.route("**/*", route => route.request().url().startsWith(origin + "/")
    ? route.continue()
    : route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>',
      }));
  await page.addInitScript(archiveFixture);
  await page.goto(origin + "/#/creators");
  await page.waitForSelector(".card-grid-item");
  const startupMs = Math.round(await page.evaluate(() => performance.now()));
  const startHeapMiB = await heapMiB();
  for (let i = 1; i < 20; i++) {
    await page.locator("#main-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForFunction(n => document.querySelectorAll(".card-grid-item").length > n, i * 60);
  }
  const endHeapMiB = await heapMiB();
  const timings = await page.evaluate(async () => {
    const el = document.getElementById("main-scroll");
    const frames = [];
    let last = performance.now();
    for (let i = 0; i < 100; i++) {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * (1 - i / 99);
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      frames.push(now - last);
      last = now;
    }
    frames.sort((a, b) => a - b);
    return {
      p50Ms: frames[50].toFixed(1), p95Ms: frames[94].toFixed(1),
      cards: document.querySelectorAll(".card-grid-item").length,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });
  console.log({ width, startupMs, startHeapMiB, endHeapMiB, ...timings });
  await page.close();
}

const server = await preview({ preview: { host: "127.0.0.1", port: 15443, strictPort: true } });
let browser;
try {
  browser = await chromium.launch();
  await measure(browser, 1280, 800);
  await measure(browser, 390, 844);
} finally {
  await browser?.close();
  await server.close();
}
