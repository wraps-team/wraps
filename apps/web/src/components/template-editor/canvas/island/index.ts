// The island bundle's entry (`scripts/build-canvas-island.mjs`). It hands its API to the canvas frame script as an
// own, non-writable property of `window`. The frame script reads it only after this script's `onload`, and only
// as an own property: an element id in the template makes a same-named property on `window`'s prototype chain,
// never an own one.
import { ISLAND_GLOBAL } from "./global";
import { createIsland } from "./island";

Object.defineProperty(window, ISLAND_GLOBAL, {
  value: createIsland(),
  configurable: false,
  enumerable: false,
  writable: false,
});
