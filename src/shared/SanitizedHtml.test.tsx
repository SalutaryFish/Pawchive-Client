import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { SanitizedHtml } from "./SanitizedHtml";

vi.mock("./api", () => ({
  api: { openExternal: vi.fn(), resolveMedia: vi.fn() },
}));

describe("sanitized HTML", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens links externally without navigating the webview", () => {
    render(
      <SanitizedHtml html='<p>Read <a href="https://example.com/post">more</a></p>' />,
    );
    fireEvent.click(screen.getByText("more"));
    expect(api.openExternal).toHaveBeenCalledWith("https://example.com/post");
  });

  it("keeps remote image URLs out of the live DOM while resolving", async () => {
    const url = "http://127.0.0.1:4001/media/ready";
    vi.mocked(api.resolveMedia).mockResolvedValueOnce({
      url, kind: "image", name: "cover.jpg", provider: "external", size: 42,
    });
    render(<SanitizedHtml html='<img alt="Cover" src="https://example.org/a.jpg">' />);
    const image = screen.getByAltText("Cover");
    expect(image).not.toHaveAttribute("src");
    await waitFor(() => expect(image).toHaveAttribute("src", url));
    expect(api.resolveMedia).toHaveBeenCalledWith("https://example.org/a.jpg");
  });

  it("leaves alternative text when the image resolver refuses a request", async () => {
    vi.mocked(api.resolveMedia).mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => {
      render(<SanitizedHtml html='<img src="https://example.org/a.jpg" alt="Cover">' />);
    });
    expect(screen.getByAltText("Cover")).not.toHaveAttribute("src");
  });
});
