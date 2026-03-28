/**
 * Type stub for the engine-wasm wasm-pack output (packages/engine-wasm/pkg/).
 *
 * The real pkg/ directory is generated at build time by:
 *   cargo build --release && npm run build:wasm
 *
 * This file lets TypeScript compile the pixel source without requiring the
 * Wasm build artefact to exist locally or in CI before the build step runs.
 * wasm-pack overwrites this file when it generates the real bindings.
 */

/** Initialise the Wasm module. Must be awaited before calling any other export. */
declare const init: () => Promise<void>;
export default init;

/** Initialise the heatmap grid. Returns the number of cells allocated. */
export declare function init_engine(width: number, height: number): number;

/** Record a click event at the given viewport coordinates. */
export declare function record_click(x: number, y: number): void;

/** Record a mouse-move event at the given viewport coordinates. */
export declare function record_move(x: number, y: number): void;

/**
 * Serialise the current grid to a zstd-compressed binary blob.
 * Returns a Uint8Array ready to POST to the collect endpoint.
 */
export declare function get_grid_data(): Uint8Array;
