import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { UpdateDialog } from "./UpdateDialog";

vi.mock("../../../shared/api", () => ({
  api: {
    saveSettings: vi.fn(),
    openExternal: vi.fn(),
  },
}));

const info = {
  currentVersion: "1.0.3.1",
  latestVersion: "1.0.4",
  updateAvailable: true,
  url: "https://github.com/tplw/Pawchive-Client/releases/tag/v1.0.4",
  releaseName: "Pawchive 1.0.4",
};

describe("UpdateDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
    vi.mocked(api.openExternal).mockResolvedValue(undefined);
    useAppStore.setState({
      updateInfo: info,
      settings: { ...DEFAULT_SETTINGS, dismissedUpdateVersion: "" },
    });
  });

  it("shows once and persists the dismissed version", async () => {
    render(<UpdateDialog />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Pawchive 1.0.4 is ready")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() =>
      expect(useAppStore.getState().settings.dismissedUpdateVersion).toBe(
        "1.0.4",
      ),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps a failed release link available for retry", async () => {
    useAppStore.setState({ toasts: [] });
    vi.mocked(api.openExternal).mockRejectedValueOnce(new Error("No browser"));
    render(<UpdateDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Get version 1.0.4" }));
    await waitFor(() => expect(useAppStore.getState().toasts[0]?.kind).toBe("error"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Get version 1.0.4" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens the release and dismisses the prompt", async () => {
    render(<UpdateDialog />);
    fireEvent.click(
      screen.getByRole("button", { name: "Get version 1.0.4" }),
    );

    expect(api.openExternal).toHaveBeenCalledWith(info.url);
    await waitFor(() =>
      expect(useAppStore.getState().settings.dismissedUpdateVersion).toBe(
        "1.0.4",
      ),
    );
  });

  it("stays hidden for a dismissed version, but returns for a newer one", () => {
    useAppStore.setState({
      settings: { ...DEFAULT_SETTINGS, dismissedUpdateVersion: "1.0.4" },
    });
    const { rerender } = render(<UpdateDialog />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    act(() => useAppStore.setState({
      updateInfo: { ...info, latestVersion: "1.0.4.1" },
    }));
    rerender(<UpdateDialog />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
