import { describe, expect, it } from "vitest";
import { parseRoute, routeToHash, routeTitle } from "./router";

describe("hash router", () => {
  it("parses the home route and unknown routes", () => {
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("#/home")).toEqual({ name: "home" });
    expect(parseRoute("#/not-a-page")).toEqual({ name: "home" });
  });

  it("parses creator and post routes", () => {
    expect(parseRoute("#/creator/patreon/42")).toEqual({
      name: "creator",
      service: "patreon",
      creatorId: "42",
    });
    expect(parseRoute("#/post/fanbox/7/99")).toEqual({
      name: "post",
      service: "fanbox",
      creatorId: "7",
      postId: "99",
    });
  });

  it("decodes search and creator queries", () => {
    expect(parseRoute("#/search?q=hello%20world")).toEqual({
      name: "search",
      query: "hello world",
    });
    expect(parseRoute("#/creators?q=ada")).toEqual({
      name: "creators",
      query: "ada",
    });
  });

  it("parses and writes a creator inside the downloads library", () => {
    expect(parseRoute("#/downloads")).toEqual({ name: "downloads" });
    expect(parseRoute("#/downloads/patreon/42")).toEqual({
      name: "downloads",
      service: "patreon",
      creatorId: "42",
    });
    expect(parseRoute("#/downloads/patreon")).toEqual({ name: "downloads" });
    expect(
      routeToHash({ name: "downloads", service: "fan box", creatorId: "a/b" }),
    ).toBe("#/downloads/fan%20box/a%2Fb");
    expect(routeToHash({ name: "downloads" })).toBe("#/downloads");
    expect(
      parseRoute(routeToHash({ name: "downloads", service: "patreon", creatorId: "" })),
    ).toEqual({ name: "downloads" });
  });

  it("parses playlist routes", () => {
    expect(parseRoute("#/playlist/12")).toEqual({
      name: "playlist",
      playlistId: 12,
    });
    expect(routeToHash({ name: "playlist", playlistId: 12 })).toBe("#/playlist/12");
  });

  it("keeps playlist id zero instead of treating it as missing", () => {
    expect(parseRoute("#/playlist/0")).toEqual({
      name: "playlist",
      playlistId: 0,
    });
    expect(routeToHash({ name: "playlist", playlistId: 0 })).toBe("#/playlist/0");
  });

  it("falls back when route identifiers are incomplete", () => {
    expect(parseRoute("#/creator/patreon")).toEqual({ name: "creators" });
    expect(parseRoute("#/post/patreon/1")).toEqual({ name: "discover" });
  });

  it("serializes routes with encoded components", () => {
    expect(routeToHash({ name: "search", query: "a&b c" })).toBe(
      "#/search?q=a%26b%20c",
    );
    expect(
      routeToHash({ name: "creator", service: "fanbox", creatorId: "12/3" }),
    ).toBe("#/creator/fanbox/12%2F3");
    expect(routeToHash({ name: "creators", query: "ada" })).toBe(
      "#/creators?q=ada",
    );
  });

  it("returns a readable title", () => {
    expect(routeTitle({ name: "search" })).toBe("Search");
    expect(routeTitle({ name: "post" })).toBe("Post");
  });

  it.each(["1.5", "-1", "9007199254740993"])("rejects invalid playlist ID %s", (id) => {
    expect(parseRoute("#/playlist/" + id)).toEqual({ name: "home" });
  });
});
