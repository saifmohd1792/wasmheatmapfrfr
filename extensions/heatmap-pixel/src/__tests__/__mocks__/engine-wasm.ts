/**
 * Jest manual mock for the engine-wasm Wasm package.
 * All exports are jest.fn() so tests can assert calls and simulate failures.
 */

const init = jest.fn().mockResolvedValue(undefined);

const init_engine = jest.fn().mockReturnValue(100);   // 100 cells
const record_click = jest.fn().mockReturnValue(undefined);
const record_move  = jest.fn().mockReturnValue(undefined);
const get_grid_data = jest.fn().mockReturnValue(new Uint8Array([0x48, 0x01, 0x00]));

export default init;
export { init_engine, record_click, record_move, get_grid_data };
