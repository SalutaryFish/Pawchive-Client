import { describe, expect, it } from "vitest";
import { swipeDirection } from "./useImageViewerGestures";
import { clampPan } from "./useImageViewerTransform";
import { createWheelSwipe, WHEEL_SWIPE_DISTANCE } from "./useImageViewerWheel";

describe("image viewer gestures", () => {
  it("changes image on a long horizontal swipe or a short flick", () => {
    expect(swipeDirection(-80, 10, 600)).toBe(1);
    expect(swipeDirection(80, -10, 600)).toBe(-1);
    expect(swipeDirection(-40, 0, 600)).toBe(0);
    expect(swipeDirection(-40, 0, 120)).toBe(1);
    expect(swipeDirection(-80, 120, 120)).toBe(0);
  });

  it("clamps pan to the scaled image instead of the window", () => {
    const bounds = { width: 400, height: 800, viewWidth: 1000, viewHeight: 800 };
    // A narrow portrait image zoomed 2x is still narrower than the view.
    expect(clampPan({ x: 300, y: 900 }, 2, bounds)).toEqual({ x: 0, y: 400 });
    expect(clampPan({ x: -900, y: 0 }, 4, bounds)).toEqual({ x: -300, y: 0 });
  });

  it("changes image once per trackpad swipe, including its inertia", () => {
    const swipe = createWheelSwipe();
    expect(swipe.push(WHEEL_SWIPE_DISTANCE / 2, 0)).toBe(0);
    expect(swipe.push(WHEEL_SWIPE_DISTANCE / 2, 16)).toBe(1);
    expect(swipe.push(WHEEL_SWIPE_DISTANCE * 2, 32)).toBe(0);
    expect(swipe.active).toBe(true);
    // After a pause a new swipe in the other direction goes back.
    expect(swipe.push(-WHEEL_SWIPE_DISTANCE, 1000)).toBe(-1);
  });
});
