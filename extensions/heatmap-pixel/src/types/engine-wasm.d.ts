/**
 * Type stub for the engine-wasm wasm-pack output.
 *
 * The real pkg/ directory is generated at build time (gitignored).
 * This declaration lets TypeScript compile without requiring the build artefact,
 * while keeping the import types accurate for authoring and CI lint checks.
 */
declare module '../../../packages/engine-wasm/pkg' {
  /** Initialise the Wasm module. Must be awaited before calling any other export. */
  const init: () => Promise<void>;
  export default init;

  /** Initialise the heatmap grid. Returns the number of cells allocated. */
  export function init_engine(width: number, height: number): number;

  /** Record a click event at the given viewport coordinates. */
  export function record_click(x: number, y: number): void;

  /** Record a mouse-move event at the given viewport coordinates. */
  export function record_move(x: number, y: number): void;

  /**
   * Serialise the current grid to a zstd-compressed binary blob.
   * Returns a Uint8Array ready to POST to the collect endpoint.
   */
  export function get_grid_data(): Uint8Array;
}
