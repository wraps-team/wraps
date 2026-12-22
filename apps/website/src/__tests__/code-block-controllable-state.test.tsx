/**
 * The code block's selected-file state: uncontrolled it keeps its own value,
 * controlled it follows the prop, and both report a change to `onChange`.
 *
 * @vitest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useControllableState } from "@/components/ui/shadcn-io/code-block";

describe("useControllableState", () => {
  it("starts on the default and follows set when uncontrolled", () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useControllableState({ defaultProp: "ts", prop: undefined, onChange })
    );
    expect(result.current[0]).toBe("ts");

    act(() => result.current[1]("py"));
    expect(result.current[0]).toBe("py");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("py");
  });

  it("does not report a change to the same value", () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useControllableState({ defaultProp: "ts", prop: undefined, onChange })
    );
    act(() => result.current[1]("ts"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows the prop, and only the parent can move it, when controlled", () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(
      ({ prop }) => useControllableState({ defaultProp: "ts", prop, onChange }),
      { initialProps: { prop: "go" as string | undefined } }
    );
    expect(result.current[0]).toBe("go");

    act(() => result.current[1]("py"));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("py");
    expect(result.current[0]).toBe("go");

    rerender({ prop: "py" });
    expect(result.current[0]).toBe("py");
  });
});
