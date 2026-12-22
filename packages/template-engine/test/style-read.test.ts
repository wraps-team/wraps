// The read side of setStyle: what the next write would change.
import { describe, expect, it } from "vitest";
import { MAX_CLASS_LENGTH } from "../src/props";
import { classTokenOf } from "../src/tailwind-style";

describe("classTokenOf", () => {
  it.each([
    ["padding", "pt-2 p-4", "p-4"],
    ["padding", "p-2 text-sm p-4", "p-4"],
    ["color", "text-lg text-[#fff]", "text-[#fff]"],
  ])("%s of %o is %s, the last of that key's tokens", (key, cls, token) => {
    expect(classTokenOf(key, cls)).toBe(token);
  });

  it.each([
    ["paddingTop", "p-4"],
    ["fontSize", "text-[#fff]"],
    ["padding", "md:p-4"],
    ["marginTop", "-mt-4"],
    ["letterSpacing", "tracking-wide"],
    ["toString", "p-4"],
  ])("%s of %o is null", (key, cls) => {
    expect(classTokenOf(key, cls)).toBeNull();
  });

  it("reads a class list at the cap and not one past it, which setStyle doesn't rewrite", () => {
    const at = "p-4".padStart(MAX_CLASS_LENGTH, " ");
    expect(classTokenOf("padding", at)).toBe("p-4");
    expect(classTokenOf("padding", ` ${at}`)).toBeNull();
  });
});
