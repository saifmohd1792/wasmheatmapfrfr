use wasm_bindgen::prelude::*;
use std::cell::RefCell;

mod report;
pub use report::generate_docx_report;
pub use report::{HeatmapStats, TopRegion};

// ── Constants ────────────────────────────────────────────────────────────────

/// Pixel width/height of a single grid cell.
const CELL_SIZE: u32 = 16;

/// Maximum allowed viewport dimension (width or height).
const MAX_DIM: u32 = 4096;

/// Byte layout per cell:  click_count (u32, 4 B) + move_count (u32, 4 B) + weighted_heat (f32, 4 B)
const BYTES_PER_CELL: usize = 12;

// Byte offsets within each cell slot.
const OFF_CLICK: usize = 0; // u32  bytes 0..4
const OFF_MOVE: usize = 4;  // u32  bytes 4..8
const OFF_HEAT: usize = 8;  // f32  bytes 8..12

// Heat weights.
const WEIGHT_CLICK: f32 = 1.0;
const WEIGHT_MOVE: f32 = 0.2;

// ── Serialization constants ───────────────────────────────────────────────────

/// Bytes per serialized cell: click_count (u32) + move_count (u32).
/// weighted_heat is intentionally excluded — it is recalculated on reconstruction.
const SERIAL_BYTES_PER_CELL: usize = 8;

// Binary format header (8 bytes total).
const MAGIC: u8 = 0x48;    // 'H'
const VERSION: u8 = 1;
const COMP_RLE: u8 = 0;
const COMP_ZSTD: u8 = 1;
const HEADER_SIZE: usize = 8;

// RLE run record: [count: u16 BE][click: u32 BE][move: u32 BE] = 10 bytes.
const RLE_RUN_SIZE: usize = 10;

/// Minimum compression ratio for RLE to be preferred over Zstd.
/// ratio = raw_bytes / rle_bytes; if ratio < 1.1 the data is not repetitive enough.
const RLE_MIN_RATIO: f32 = 1.1;

const ZSTD_LEVEL: i32 = 3;

/// Maximum compressed payload size (10 MB).
const MAX_PAYLOAD_BYTES: usize = 10 * 1024 * 1024;

// ── Grid state ───────────────────────────────────────────────────────────────

/// In-memory representation of one initialised heatmap grid.
struct GridState {
    /// Flat, row-major byte buffer.  Each 12-byte slice encodes one cell.
    data: Vec<u8>,
    grid_width: u32,
    grid_height: u32,
    /// Original viewport pixel dimensions — used for coordinate bounds checks.
    viewport_width: u32,
    viewport_height: u32,
    /// Running total of all events recorded (clicks + moves).
    total_events: u64,
}

// Wasm is single-threaded; `thread_local` + `RefCell` is the idiomatic approach
// for mutable global state without `unsafe`.
thread_local! {
    static GRID: RefCell<Option<GridState>> = RefCell::new(None);
}

// ── Byte-level cell accessors ─────────────────────────────────────────────────

#[inline]
fn read_u32(buf: &[u8], base: usize, field: usize) -> u32 {
    let off = base + field;
    u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

#[inline]
fn write_u32(buf: &mut [u8], base: usize, field: usize, val: u32) {
    let off = base + field;
    buf[off..off + 4].copy_from_slice(&val.to_le_bytes());
}

#[inline]
fn write_f32(buf: &mut [u8], base: usize, field: usize, val: f32) {
    let off = base + field;
    buf[off..off + 4].copy_from_slice(&val.to_le_bytes());
}

#[inline]
fn read_f32(buf: &[u8], base: usize, field: usize) -> f32 {
    let off = base + field;
    f32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

// ── Internal helpers ─────────────────────────────────────────────────────────

/// Returns the byte offset of the cell at column `col`, row `row`.
#[inline]
fn cell_offset(col: u32, row: u32, grid_width: u32) -> usize {
    debug_assert!(col < grid_width, "col {col} out of bounds (grid_width={grid_width})");
    (row * grid_width + col) as usize * BYTES_PER_CELL
}

/// Map a pixel coordinate to its grid column/row.
#[inline]
fn pixel_to_cell(x: u32, y: u32) -> (u32, u32) {
    (x / CELL_SIZE, y / CELL_SIZE)
}

// ── RLE codec ─────────────────────────────────────────────────────────────────

/// Run-length encode a raw cell payload.
///
/// `raw` must be a multiple of [`SERIAL_BYTES_PER_CELL`] (8) bytes.
///
/// # Output format
/// One record per run: `[count: u16 BE][click: u32 BE][move: u32 BE]` (10 B each).
/// Consecutive identical 8-byte cells are collapsed into a single record.
/// Maximum run length is `u16::MAX` (65 535); longer repetitions emit multiple records.
fn rle_encode(raw: &[u8]) -> Vec<u8> {
    debug_assert_eq!(raw.len() % SERIAL_BYTES_PER_CELL, 0);
    let cell_count = raw.len() / SERIAL_BYTES_PER_CELL;
    if cell_count == 0 {
        return Vec::new();
    }

    // Upper bound: every cell is distinct → N records × 10 B each.
    let mut out = Vec::with_capacity(cell_count * RLE_RUN_SIZE);
    let mut run_start = 0usize;
    let mut run_len = 1u16;

    for i in 1..cell_count {
        let prev = &raw[(i - 1) * SERIAL_BYTES_PER_CELL..i * SERIAL_BYTES_PER_CELL];
        let curr = &raw[i * SERIAL_BYTES_PER_CELL..(i + 1) * SERIAL_BYTES_PER_CELL];

        if curr == prev && run_len < u16::MAX {
            run_len += 1;
        } else {
            let off = run_start * SERIAL_BYTES_PER_CELL;
            out.extend_from_slice(&run_len.to_be_bytes());
            out.extend_from_slice(&raw[off..off + SERIAL_BYTES_PER_CELL]);
            run_start = i;
            run_len = 1;
        }
    }
    // Flush the final run.
    let off = run_start * SERIAL_BYTES_PER_CELL;
    out.extend_from_slice(&run_len.to_be_bytes());
    out.extend_from_slice(&raw[off..off + SERIAL_BYTES_PER_CELL]);
    out
}

/// Decode an RLE payload back to a flat raw byte sequence.
///
/// Returns `Err` if the record stream is malformed or the decoded length
/// does not match `expected_cells × SERIAL_BYTES_PER_CELL`.
fn rle_decode(rle: &[u8], expected_cells: usize) -> Result<Vec<u8>, String> {
    if rle.len() % RLE_RUN_SIZE != 0 {
        return Err(format!(
            "serialization failed: RLE payload length {} is not a multiple of {RLE_RUN_SIZE}",
            rle.len()
        ));
    }

    let mut out = Vec::with_capacity(expected_cells * SERIAL_BYTES_PER_CELL);
    let mut offset = 0;
    while offset < rle.len() {
        let count =
            u16::from_be_bytes(rle[offset..offset + 2].try_into().unwrap()) as usize;
        if count == 0 {
            return Err("serialization failed: RLE record has count=0".into());
        }
        let cell = &rle[offset + 2..offset + RLE_RUN_SIZE];
        for _ in 0..count {
            out.extend_from_slice(cell);
        }
        offset += RLE_RUN_SIZE;
    }

    let decoded_cells = out.len() / SERIAL_BYTES_PER_CELL;
    if decoded_cells != expected_cells {
        return Err(format!(
            "serialization failed: decoded {decoded_cells} cells, expected {expected_cells}"
        ));
    }
    Ok(out)
}

// ── Public API ───────────────────────────────────────────────────────────────

/// Initialise the heatmap engine for a viewport of `width × height` pixels.
///
/// # Grid layout
/// - Cell size  : 16 × 16 pixels
/// - Grid dims  : `ceil(width / 16) × ceil(height / 16)`
/// - Memory     : linear, row-major, zeroed
/// - Cell format: `[click_count: u32][move_count: u32][weighted_heat: f32]` (12 B)
///
/// # Errors
/// | Tag                      | Condition                              |
/// |--------------------------|----------------------------------------|
/// | `DimensionTooSmall`      | `width == 0` or `height == 0`          |
/// | `DimensionTooLarge`      | `width > 4096` or `height > 4096`      |
/// | `MemoryAllocationFailed` | OS / Wasm allocator cannot satisfy req |
#[wasm_bindgen]
pub fn init_engine(width: u32, height: u32) -> Result<u32, String> {
    if width == 0 || height == 0 {
        return Err(format!(
            "DimensionTooSmall: width ({width}) and height ({height}) must both be > 0"
        ));
    }
    if width > MAX_DIM || height > MAX_DIM {
        return Err(format!(
            "DimensionTooLarge: width ({width}) and height ({height}) must both be ≤ {MAX_DIM}"
        ));
    }

    let grid_width = width.div_ceil(CELL_SIZE);
    let grid_height = height.div_ceil(CELL_SIZE);
    let total_cells: u32 = grid_width * grid_height;
    let total_bytes: usize = total_cells as usize * BYTES_PER_CELL;

    let mut data: Vec<u8> = Vec::new();
    data.try_reserve_exact(total_bytes).map_err(|e| {
        format!("MemoryAllocationFailed: could not allocate {total_bytes} bytes ({e})")
    })?;
    data.resize(total_bytes, 0u8);

    GRID.with(|g| {
        *g.borrow_mut() = Some(GridState {
            data,
            grid_width,
            grid_height,
            viewport_width: width,
            viewport_height: height,
            total_events: 0,
        });
    });

    Ok(total_cells)
}

/// Record a click event at pixel coordinate `(x, y)`.
///
/// - Maps `(x, y)` → grid cell via `col = x / 16`, `row = y / 16`
/// - Increments `click_count` for that cell (saturating; errors if already at `u32::MAX`)
/// - Recalculates `weighted_heat = click_count × 1.0 + move_count × 0.2`
/// - Increments the global `total_events` counter
///
/// # Errors
/// | Message prefix             | Condition                                      |
/// |----------------------------|------------------------------------------------|
/// | `engine not initialized`   | `init_engine` has not been called              |
/// | `coordinate out of bounds` | `x ≥ viewport_width` or `y ≥ viewport_height` |
/// | `cell count overflow`      | `click_count` is already `u32::MAX`            |
#[wasm_bindgen]
pub fn record_click(x: u32, y: u32) -> Result<(), String> {
    GRID.with(|g| {
        let mut borrow = g.borrow_mut();
        let state = borrow.as_mut().ok_or_else(|| {
            "engine not initialized: call init_engine(width, height) first".to_string()
        })?;

        validate_coord(x, y, state)?;

        let (col, row) = pixel_to_cell(x, y);
        let base = cell_offset(col, row, state.grid_width);

        let clicks = read_u32(&state.data, base, OFF_CLICK);
        if clicks == u32::MAX {
            return Err(format!(
                "cell count overflow: click_count at (x={x}, y={y}) has reached u32::MAX ({})",
                u32::MAX
            ));
        }
        let new_clicks = clicks.saturating_add(1);
        let moves = read_u32(&state.data, base, OFF_MOVE);
        let heat = new_clicks as f32 * WEIGHT_CLICK + moves as f32 * WEIGHT_MOVE;

        write_u32(&mut state.data, base, OFF_CLICK, new_clicks);
        write_f32(&mut state.data, base, OFF_HEAT, heat);
        state.total_events += 1;

        Ok(())
    })
}

/// Record a pointer-move event at pixel coordinate `(x, y)`.
///
/// Identical to [`record_click`] except `move_count` is incremented (weight 0.2).
///
/// # Errors
/// Same error conditions as `record_click` but for `move_count`.
#[wasm_bindgen]
pub fn record_move(x: u32, y: u32) -> Result<(), String> {
    GRID.with(|g| {
        let mut borrow = g.borrow_mut();
        let state = borrow.as_mut().ok_or_else(|| {
            "engine not initialized: call init_engine(width, height) first".to_string()
        })?;

        validate_coord(x, y, state)?;

        let (col, row) = pixel_to_cell(x, y);
        let base = cell_offset(col, row, state.grid_width);

        let moves = read_u32(&state.data, base, OFF_MOVE);
        if moves == u32::MAX {
            return Err(format!(
                "cell count overflow: move_count at (x={x}, y={y}) has reached u32::MAX ({})",
                u32::MAX
            ));
        }
        let new_moves = moves.saturating_add(1);
        let clicks = read_u32(&state.data, base, OFF_CLICK);
        let heat = clicks as f32 * WEIGHT_CLICK + new_moves as f32 * WEIGHT_MOVE;

        write_u32(&mut state.data, base, OFF_MOVE, new_moves);
        write_f32(&mut state.data, base, OFF_HEAT, heat);
        state.total_events += 1;

        Ok(())
    })
}

/// Serialize the current heatmap grid to a compressed binary blob.
///
/// # Binary format
/// ```text
/// Offset  Size  Description
/// 0       1     Magic: 0x48 ('H')
/// 1       1     Version: 1
/// 2       1     Compression: 0=RLE, 1=Zstd
/// 3       1     Reserved: 0x00
/// 4       4     Original payload size in bytes (u32, big-endian)
/// 8+      N     Compressed payload
/// ```
///
/// # Serialized cell layout (before compression, row-major)
/// `[click_count: u32 BE][move_count: u32 BE]` — 8 bytes per cell.
/// `weighted_heat` is excluded; receivers recalculate it on load.
///
/// # Compression strategy
/// 1. RLE-encode the raw payload (runs of identical 8-byte cell records).
/// 2. If `raw_size / rle_size < 1.1` (data is not repetitive), Zstd level 3 is used instead.
///
/// # Errors
/// | Prefix                       | Condition                              |
/// |------------------------------|----------------------------------------|
/// | `engine not initialized`     | `init_engine` not yet called           |
/// | `serialization failed: ...`  | internal grid state is inconsistent    |
/// | `compression failed: ...`    | Zstd encoder returned an error         |
/// | `payload exceeds size limit` | compressed output exceeds 10 MB        |
#[wasm_bindgen]
pub fn get_grid_data() -> Result<Vec<u8>, String> {
    GRID.with(|g| {
        let borrow = g.borrow();
        let state = borrow.as_ref().ok_or_else(|| {
            "engine not initialized: call init_engine(width, height) first".to_string()
        })?;

        let total_cells = (state.grid_width * state.grid_height) as usize;

        // Sanity-check internal state before we trust it for serialization.
        let expected_buf = total_cells * BYTES_PER_CELL;
        if state.data.len() != expected_buf {
            return Err(format!(
                "serialization failed: internal buffer is {} bytes, expected {expected_buf}",
                state.data.len()
            ));
        }

        // ── Build raw payload (click + move only, big-endian) ─────────────────
        let raw_size = total_cells * SERIAL_BYTES_PER_CELL;
        let mut raw = Vec::with_capacity(raw_size);
        for i in 0..total_cells {
            let base = i * BYTES_PER_CELL;
            raw.extend_from_slice(&read_u32(&state.data, base, OFF_CLICK).to_be_bytes());
            raw.extend_from_slice(&read_u32(&state.data, base, OFF_MOVE).to_be_bytes());
        }
        debug_assert_eq!(raw.len(), raw_size);

        // ── Compression pass ──────────────────────────────────────────────────
        let rle = rle_encode(&raw);
        let ratio = raw_size as f32 / rle.len().max(1) as f32;

        let (comp_flag, payload) = if ratio >= RLE_MIN_RATIO {
            (COMP_RLE, rle)
        } else {
            let zstd_out = zstd::encode_all(raw.as_slice(), ZSTD_LEVEL)
                .map_err(|e| format!("compression failed: {e}"))?;
            (COMP_ZSTD, zstd_out)
        };

        // ── Size guard ────────────────────────────────────────────────────────
        if payload.len() > MAX_PAYLOAD_BYTES {
            return Err(format!(
                "payload exceeds size limit: {} bytes (limit {MAX_PAYLOAD_BYTES})",
                payload.len()
            ));
        }

        // ── Assemble output ───────────────────────────────────────────────────
        let mut out = Vec::with_capacity(HEADER_SIZE + payload.len());
        out.push(MAGIC);
        out.push(VERSION);
        out.push(comp_flag);
        out.push(0x00); // reserved
        out.extend_from_slice(&(raw_size as u32).to_be_bytes());
        out.extend_from_slice(&payload);
        Ok(out)
    })
}

// ── Private validation helper ─────────────────────────────────────────────────

#[inline]
fn validate_coord(x: u32, y: u32, state: &GridState) -> Result<(), String> {
    if x >= state.viewport_width || y >= state.viewport_height {
        return Err(format!(
            "coordinate out of bounds: (x={x}, y={y}) exceeds viewport {}×{}",
            state.viewport_width, state.viewport_height
        ));
    }
    Ok(())
}

// ── Unit tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ── Helpers ───────────────────────────────────────────────────────────────

    fn expected_cells(w: u32, h: u32) -> u32 {
        w.div_ceil(CELL_SIZE) * h.div_ceil(CELL_SIZE)
    }

    /// Read click_count, move_count, weighted_heat for the cell under pixel (x, y).
    fn read_cell_at(x: u32, y: u32) -> (u32, u32, f32) {
        GRID.with(|g| {
            let borrow = g.borrow();
            let s = borrow.as_ref().expect("grid not initialised");
            let (col, row) = pixel_to_cell(x, y);
            let base = cell_offset(col, row, s.grid_width);
            (
                read_u32(&s.data, base, OFF_CLICK),
                read_u32(&s.data, base, OFF_MOVE),
                read_f32(&s.data, base, OFF_HEAT),
            )
        })
    }

    /// Force-write click_count for the cell under pixel (x, y) — used for overflow tests.
    fn force_click_count(x: u32, y: u32, val: u32) {
        GRID.with(|g| {
            let mut borrow = g.borrow_mut();
            let s = borrow.as_mut().expect("grid not initialised");
            let (col, row) = pixel_to_cell(x, y);
            let base = cell_offset(col, row, s.grid_width);
            write_u32(&mut s.data, base, OFF_CLICK, val);
        });
    }

    /// Force-write move_count for the cell under pixel (x, y).
    fn force_move_count(x: u32, y: u32, val: u32) {
        GRID.with(|g| {
            let mut borrow = g.borrow_mut();
            let s = borrow.as_mut().expect("grid not initialised");
            let (col, row) = pixel_to_cell(x, y);
            let base = cell_offset(col, row, s.grid_width);
            write_u32(&mut s.data, base, OFF_MOVE, val);
        });
    }

    fn total_events() -> u64 {
        GRID.with(|g| g.borrow().as_ref().expect("grid not initialised").total_events)
    }

    // ── init_engine tests (unchanged from Task 1.1) ───────────────────────────

    #[test]
    fn init_1x1_returns_one_cell() {
        assert_eq!(init_engine(1, 1), Ok(1));
    }

    #[test]
    fn init_1920x1080_correct_cell_count() {
        assert_eq!(init_engine(1920, 1080), Ok(8_160));
    }

    #[test]
    fn init_320x568_correct_cell_count() {
        assert_eq!(init_engine(320, 568), Ok(720));
    }

    #[test]
    fn init_4096x4096_maximum_dimensions() {
        assert_eq!(init_engine(4096, 4096), Ok(65_536));
    }

    #[test]
    fn grid_state_is_replaced_on_reinit() {
        init_engine(320, 568).unwrap();
        assert_eq!(init_engine(1920, 1080), Ok(8_160));
        GRID.with(|g| {
            let s = g.borrow();
            let s = s.as_ref().unwrap();
            assert_eq!(s.grid_width, 120);
            assert_eq!(s.grid_height, 68);
        });
    }

    #[test]
    fn grid_memory_is_zeroed_after_init() {
        init_engine(64, 64).unwrap();
        GRID.with(|g| {
            assert!(g.borrow().as_ref().unwrap().data.iter().all(|&b| b == 0));
        });
    }

    #[test]
    fn grid_byte_length_matches_cell_count() {
        let cells = init_engine(1920, 1080).unwrap();
        GRID.with(|g| {
            assert_eq!(
                g.borrow().as_ref().unwrap().data.len(),
                cells as usize * BYTES_PER_CELL
            );
        });
    }

    #[test]
    fn partial_cell_width_rounds_up() {
        assert_eq!(init_engine(17, 16), Ok(2));
    }

    #[test]
    fn partial_cell_height_rounds_up() {
        assert_eq!(init_engine(16, 33), Ok(3));
    }

    #[test]
    fn exact_multiple_of_cell_size_no_extra_cell() {
        assert_eq!(init_engine(32, 32), Ok(4));
    }

    #[test]
    fn error_zero_width() {
        let e = init_engine(0, 1080).unwrap_err();
        assert!(e.contains("DimensionTooSmall") && e.contains('0'));
    }

    #[test]
    fn error_zero_height() {
        let e = init_engine(1920, 0).unwrap_err();
        assert!(e.contains("DimensionTooSmall") && e.contains('0'));
    }

    #[test]
    fn error_both_zero() {
        assert!(init_engine(0, 0).unwrap_err().contains("DimensionTooSmall"));
    }

    #[test]
    fn error_width_too_large() {
        let e = init_engine(5000, 1080).unwrap_err();
        assert!(e.contains("DimensionTooLarge") && e.contains("5000"));
    }

    #[test]
    fn error_height_too_large() {
        let e = init_engine(1920, 5000).unwrap_err();
        assert!(e.contains("DimensionTooLarge") && e.contains("5000"));
    }

    #[test]
    fn boundary_4096_is_valid() {
        assert!(init_engine(4096, 1).is_ok());
        assert!(init_engine(1, 4096).is_ok());
        assert!(init_engine(4096, 4096).is_ok());
    }

    #[test]
    fn boundary_4097_is_invalid() {
        assert!(init_engine(4097, 1080).unwrap_err().contains("DimensionTooLarge"));
    }

    #[test]
    fn cell_offset_origin_is_zero() {
        assert_eq!(cell_offset(0, 0, 10), 0);
    }

    #[test]
    fn cell_offset_row_major_stride() {
        assert_eq!(cell_offset(1, 0, 10), BYTES_PER_CELL);
        assert_eq!(cell_offset(0, 1, 10), 10 * BYTES_PER_CELL);
    }

    // ── record_click: happy path ──────────────────────────────────────────────

    #[test]
    fn click_origin_increments_click_count() {
        init_engine(320, 240).unwrap();
        record_click(0, 0).unwrap();
        let (clicks, moves, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 1);
        assert_eq!(moves, 0);
        assert!((heat - 1.0).abs() < f32::EPSILON, "heat should be 1.0, got {heat}");
    }

    #[test]
    fn click_bottom_right_corner_succeeds() {
        init_engine(320, 240).unwrap();
        // (width-1, height-1) is the last valid pixel
        record_click(319, 239).unwrap();
        let (clicks, _, _) = read_cell_at(319, 239);
        assert_eq!(clicks, 1);
    }

    #[test]
    fn click_accumulates_correctly() {
        init_engine(160, 160).unwrap();
        record_click(0, 0).unwrap();
        record_click(0, 0).unwrap();
        record_click(0, 0).unwrap();
        let (clicks, _, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 3);
        assert!((heat - 3.0).abs() < f32::EPSILON, "heat={heat}");
    }

    #[test]
    fn click_different_pixels_same_cell_accumulate() {
        // Pixels (0,0), (15,15), (7,3) all map to cell (0,0)
        init_engine(160, 160).unwrap();
        record_click(0, 0).unwrap();
        record_click(15, 15).unwrap();
        record_click(7, 3).unwrap();
        let (clicks, _, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 3);
        assert!((heat - 3.0).abs() < f32::EPSILON);
    }

    #[test]
    fn click_different_cells_do_not_bleed() {
        init_engine(160, 160).unwrap();
        record_click(0, 0).unwrap();   // cell (0,0)
        record_click(16, 0).unwrap();  // cell (1,0)
        let (c00, _, _) = read_cell_at(0, 0);
        let (c10, _, _) = read_cell_at(16, 0);
        assert_eq!(c00, 1);
        assert_eq!(c10, 1);
    }

    // ── record_move: happy path ───────────────────────────────────────────────

    #[test]
    fn move_origin_increments_move_count() {
        init_engine(320, 240).unwrap();
        record_move(0, 0).unwrap();
        let (clicks, moves, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 0);
        assert_eq!(moves, 1);
        let expected_heat = 0.0_f32 * WEIGHT_CLICK + 1.0_f32 * WEIGHT_MOVE;
        assert!((heat - expected_heat).abs() < f32::EPSILON, "heat={heat}");
    }

    #[test]
    fn move_accumulates_correctly() {
        init_engine(160, 160).unwrap();
        for _ in 0..5 {
            record_move(8, 8).unwrap();
        }
        let (_, moves, heat) = read_cell_at(8, 8);
        assert_eq!(moves, 5);
        let expected = 5.0_f32 * WEIGHT_MOVE;
        assert!((heat - expected).abs() < 1e-5, "heat={heat}, expected={expected}");
    }

    // ── Mixed click + move heat formula ──────────────────────────────────────

    #[test]
    fn mixed_events_heat_formula() {
        // 3 clicks + 4 moves → heat = 3×1.0 + 4×0.2 = 3.8
        init_engine(160, 160).unwrap();
        for _ in 0..3 {
            record_click(0, 0).unwrap();
        }
        for _ in 0..4 {
            record_move(0, 0).unwrap();
        }
        let (clicks, moves, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 3);
        assert_eq!(moves, 4);
        let expected = clicks as f32 * WEIGHT_CLICK + moves as f32 * WEIGHT_MOVE;
        assert!((heat - expected).abs() < 1e-5, "heat={heat}, expected={expected}");
    }

    #[test]
    fn heat_recalculated_after_every_event() {
        init_engine(160, 160).unwrap();
        record_click(0, 0).unwrap();
        let (_, _, h1) = read_cell_at(0, 0);
        assert!((h1 - 1.0).abs() < f32::EPSILON);

        record_move(0, 0).unwrap();
        let (_, _, h2) = read_cell_at(0, 0);
        assert!((h2 - 1.2).abs() < 1e-5, "h2={h2}");

        record_click(0, 0).unwrap();
        let (_, _, h3) = read_cell_at(0, 0);
        assert!((h3 - 2.2).abs() < 1e-5, "h3={h3}");
    }

    // ── total_events counter ──────────────────────────────────────────────────

    #[test]
    fn total_events_increments_per_event() {
        init_engine(160, 160).unwrap();
        assert_eq!(total_events(), 0);
        record_click(0, 0).unwrap();
        assert_eq!(total_events(), 1);
        record_move(8, 8).unwrap();
        assert_eq!(total_events(), 2);
        record_click(32, 32).unwrap();
        assert_eq!(total_events(), 3);
    }

    #[test]
    fn total_events_resets_on_reinit() {
        init_engine(160, 160).unwrap();
        record_click(0, 0).unwrap();
        record_click(0, 0).unwrap();
        init_engine(320, 240).unwrap(); // re-init clears state
        assert_eq!(total_events(), 0);
    }

    // ── Error: engine not initialized ────────────────────────────────────────

    #[test]
    fn click_before_init_returns_error() {
        // Ensure no grid is present by clearing it.
        GRID.with(|g| *g.borrow_mut() = None);
        let e = record_click(0, 0).unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    #[test]
    fn move_before_init_returns_error() {
        GRID.with(|g| *g.borrow_mut() = None);
        let e = record_move(0, 0).unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    // ── Error: coordinate out of bounds ──────────────────────────────────────

    #[test]
    fn click_at_exact_width_is_out_of_bounds() {
        init_engine(320, 240).unwrap();
        let e = record_click(320, 0).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
        assert!(e.contains("320"), "{e}");
    }

    #[test]
    fn click_at_exact_height_is_out_of_bounds() {
        init_engine(320, 240).unwrap();
        let e = record_click(0, 240).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
        assert!(e.contains("240"), "{e}");
    }

    #[test]
    fn click_at_width_and_height_is_out_of_bounds() {
        init_engine(320, 240).unwrap();
        let e = record_click(320, 240).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
    }

    #[test]
    fn move_out_of_bounds_returns_error() {
        init_engine(320, 240).unwrap();
        let e = record_move(5000, 0).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
        assert!(e.contains("5000"), "{e}");
    }

    #[test]
    fn click_last_valid_pixel_succeeds() {
        init_engine(320, 240).unwrap();
        assert!(record_click(319, 239).is_ok());
    }

    #[test]
    fn move_last_valid_pixel_succeeds() {
        init_engine(320, 240).unwrap();
        assert!(record_move(319, 239).is_ok());
    }

    // ── Error: cell count overflow ────────────────────────────────────────────

    #[test]
    fn click_overflow_at_u32_max() {
        init_engine(160, 160).unwrap();
        force_click_count(0, 0, u32::MAX);
        let e = record_click(0, 0).unwrap_err();
        assert!(e.contains("cell count overflow"), "{e}");
        assert!(e.contains("click_count"), "{e}");
    }

    #[test]
    fn move_overflow_at_u32_max() {
        init_engine(160, 160).unwrap();
        force_move_count(0, 0, u32::MAX);
        let e = record_move(0, 0).unwrap_err();
        assert!(e.contains("cell count overflow"), "{e}");
        assert!(e.contains("move_count"), "{e}");
    }

    #[test]
    fn click_at_u32_max_minus_one_succeeds() {
        // u32::MAX - 1 is still incrementable
        init_engine(160, 160).unwrap();
        force_click_count(0, 0, u32::MAX - 1);
        assert!(record_click(0, 0).is_ok());
        let (clicks, _, _) = read_cell_at(0, 0);
        assert_eq!(clicks, u32::MAX);
    }

    #[test]
    fn click_overflow_error_includes_coordinates() {
        init_engine(160, 160).unwrap();
        force_click_count(32, 48, u32::MAX);
        let e = record_click(32, 48).unwrap_err();
        assert!(e.contains("32"), "{e}");
        assert!(e.contains("48"), "{e}");
    }

    // ── Property: coordinate-to-cell mapping is floor division ───────────────

    #[test]
    fn prop_pixel_to_cell_is_floor_division() {
        // Every pixel in [0, cell_size) maps to col/row 0.
        // Every pixel in [cell_size, 2*cell_size) maps to col/row 1.
        for px in 0u32..64 {
            let (col, row) = pixel_to_cell(px, px);
            assert_eq!(col, px / CELL_SIZE, "col mismatch at px={px}");
            assert_eq!(row, px / CELL_SIZE, "row mismatch at px={px}");
        }
    }

    #[test]
    fn prop_all_valid_coords_in_small_viewport_succeed() {
        // For a 32×32 viewport (2×2 grid), every valid pixel must succeed.
        init_engine(32, 32).unwrap();
        for y in 0..32u32 {
            for x in 0..32u32 {
                assert!(
                    record_click(x, y).is_ok(),
                    "record_click({x},{y}) failed unexpectedly"
                );
            }
        }
    }

    #[test]
    fn prop_heat_always_non_negative() {
        // After any sequence of clicks and moves, heat must be ≥ 0.
        init_engine(64, 64).unwrap();
        for i in 0..8u32 {
            for j in 0..8u32 {
                let px = i * CELL_SIZE;
                let py = j * CELL_SIZE;
                record_click(px, py).unwrap();
                record_move(px, py).unwrap();
                let (_, _, heat) = read_cell_at(px, py);
                assert!(heat >= 0.0, "negative heat at cell ({i},{j}): {heat}");
            }
        }
    }

    #[test]
    fn prop_heat_formula_invariant_across_cells() {
        // For every cell, heat == clicks * 1.0 + moves * 0.2
        init_engine(64, 64).unwrap();
        let coords = [(0, 0), (15, 0), (0, 15), (15, 15), (16, 16), (63, 63)];
        for &(x, y) in &coords {
            record_click(x, y).unwrap();
            record_click(x, y).unwrap();
            record_move(x, y).unwrap();
        }
        for &(x, y) in &coords {
            let (clicks, moves, heat) = read_cell_at(x, y);
            let expected = clicks as f32 * WEIGHT_CLICK + moves as f32 * WEIGHT_MOVE;
            assert!(
                (heat - expected).abs() < 1e-5,
                "heat invariant broken at ({x},{y}): heat={heat}, expected={expected}"
            );
        }
    }

    #[test]
    fn prop_events_in_one_cell_do_not_affect_neighbours() {
        // Repeatedly record into (0,0); adjacent cells must stay zeroed.
        init_engine(64, 64).unwrap();
        for _ in 0..10 {
            record_click(0, 0).unwrap();
            record_move(0, 0).unwrap();
        }
        // Cell (1,0) — pixel (16, 0)
        let (c, m, h) = read_cell_at(16, 0);
        assert_eq!((c, m), (0, 0), "neighbour cell (1,0) should be untouched");
        assert_eq!(h, 0.0);
        // Cell (0,1) — pixel (0, 16)
        let (c, m, h) = read_cell_at(0, 16);
        assert_eq!((c, m), (0, 0));
        assert_eq!(h, 0.0);
    }

    #[test]
    fn prop_move_weight_is_lower_than_click_weight() {
        // One click always produces higher heat than one move.
        init_engine(64, 64).unwrap();
        record_click(0, 0).unwrap();
        let (_, _, heat_click) = read_cell_at(0, 0);

        init_engine(64, 64).unwrap(); // reset
        record_move(0, 0).unwrap();
        let (_, _, heat_move) = read_cell_at(0, 0);

        assert!(
            heat_click > heat_move,
            "click heat ({heat_click}) should exceed move heat ({heat_move})"
        );
    }

    // ══════════════════════════════════════════════════════════════════════════
    // Task 1.3 — get_grid_data serialization tests
    // ══════════════════════════════════════════════════════════════════════════

    // ── Test helper: decode a blob produced by get_grid_data ─────────────────

    /// Parse a blob back into a vector of (click_count, move_count) pairs.
    /// Panics if the header is invalid; returns Err on malformed payloads.
    fn decode_grid_data(blob: &[u8]) -> Result<Vec<(u32, u32)>, String> {
        assert!(blob.len() >= HEADER_SIZE, "blob shorter than header");
        assert_eq!(blob[0], MAGIC,   "bad magic byte");
        assert_eq!(blob[1], VERSION, "bad version");
        assert_eq!(blob[3], 0x00,   "reserved byte must be 0");

        let comp_flag = blob[2];
        let orig_size =
            u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(
            orig_size % SERIAL_BYTES_PER_CELL, 0,
            "orig_size is not a multiple of {SERIAL_BYTES_PER_CELL}"
        );
        let expected_cells = orig_size / SERIAL_BYTES_PER_CELL;
        let payload = &blob[HEADER_SIZE..];

        let raw: Vec<u8> = match comp_flag {
            COMP_RLE => rle_decode(payload, expected_cells)?,
            COMP_ZSTD => zstd::decode_all(payload)
                .map_err(|e| format!("zstd decode failed: {e}"))?,
            other => return Err(format!("unknown compression flag: {other}")),
        };

        if raw.len() != orig_size {
            return Err(format!(
                "decompressed to {} bytes, header says {orig_size}",
                raw.len()
            ));
        }

        Ok(raw
            .chunks_exact(SERIAL_BYTES_PER_CELL)
            .map(|c| {
                let click = u32::from_be_bytes(c[0..4].try_into().unwrap());
                let mv    = u32::from_be_bytes(c[4..8].try_into().unwrap());
                (click, mv)
            })
            .collect())
    }

    // ── Header structure ──────────────────────────────────────────────────────

    #[test]
    fn header_fields_are_correct() {
        init_engine(320, 240).unwrap();
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[0], MAGIC,   "magic");
        assert_eq!(blob[1], VERSION, "version");
        // comp flag is 0 (RLE) or 1 (Zstd) — both valid
        assert!(blob[2] == COMP_RLE || blob[2] == COMP_ZSTD, "comp flag");
        assert_eq!(blob[3], 0x00, "reserved");
    }

    #[test]
    fn header_original_size_matches_cell_count() {
        // 320×240 → 20×15 = 300 cells → orig_size = 300 × 8 = 2400
        init_engine(320, 240).unwrap();
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap());
        assert_eq!(orig_size as usize, 300 * SERIAL_BYTES_PER_CELL);
    }

    #[test]
    fn header_original_size_matches_1920x1080() {
        // 1920×1080 → 120×68 = 8160 cells → orig_size = 65280
        init_engine(1920, 1080).unwrap();
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap());
        assert_eq!(orig_size as usize, 8160 * SERIAL_BYTES_PER_CELL);
    }

    // ── Compression selection ─────────────────────────────────────────────────

    #[test]
    fn empty_grid_uses_rle() {
        // A zeroed grid is all identical 8-byte cells → RLE ratio is enormous.
        init_engine(320, 240).unwrap();
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[2], COMP_RLE, "all-zero grid must use RLE");
    }

    #[test]
    fn dense_unique_cells_use_zstd() {
        // Give every cell a unique click count so no two adjacent cells are
        // identical.  RLE would expand the data → ratio < 1.1 → Zstd chosen.
        // 80×80 viewport → 5×5 = 25 cells.
        init_engine(80, 80).unwrap();
        for row in 0u32..5 {
            for col in 0u32..5 {
                let px = col * CELL_SIZE + 4;
                let py = row * CELL_SIZE + 4;
                let n_clicks = row * 5 + col + 1; // 1..=25, all distinct
                for _ in 0..n_clicks {
                    record_click(px, py).unwrap();
                }
            }
        }
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[2], COMP_ZSTD, "unique-per-cell data should fall back to Zstd");
    }

    // ── Size benchmark ────────────────────────────────────────────────────────

    #[test]
    fn empty_1920x1080_compresses_well_under_100kb() {
        init_engine(1920, 1080).unwrap();
        let blob = get_grid_data().unwrap();
        assert!(
            blob.len() < 100_000,
            "1920×1080 empty grid blob is {} bytes (expected < 100 KB)",
            blob.len()
        );
    }

    #[test]
    fn empty_grid_rle_blob_is_tiny() {
        // All zeros → 1 RLE run = 10 B + 8 B header = 18 B.
        init_engine(1920, 1080).unwrap();
        let blob = get_grid_data().unwrap();
        // One run per unique cell value; empty grid has only one unique value.
        assert_eq!(blob.len(), HEADER_SIZE + RLE_RUN_SIZE,
            "empty 1920×1080 grid should produce a single RLE run");
    }

    // ── Roundtrip: empty grid ─────────────────────────────────────────────────

    #[test]
    fn roundtrip_empty_grid_all_zeros() {
        init_engine(320, 240).unwrap();
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        assert_eq!(cells.len(), 300); // 20×15
        assert!(
            cells.iter().all(|&(c, m)| c == 0 && m == 0),
            "all cells must be (0, 0) for a fresh grid"
        );
    }

    #[test]
    fn roundtrip_1x1_grid() {
        init_engine(1, 1).unwrap();
        record_click(0, 0).unwrap();
        record_move(0, 0).unwrap();
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        assert_eq!(cells.len(), 1);
        assert_eq!(cells[0], (1, 1));
    }

    // ── Roundtrip: populated grid ─────────────────────────────────────────────

    #[test]
    fn roundtrip_single_cell_click_and_move() {
        init_engine(160, 160).unwrap();
        for _ in 0..5 { record_click(8, 8).unwrap(); }
        for _ in 0..3 { record_move(8, 8).unwrap(); }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        // Cell (0,0) in a 10×10 grid (160/16 = 10 cols, 10 rows).
        assert_eq!(cells[0], (5, 3), "cell (0,0) must have 5 clicks and 3 moves");
        // All other cells must be zero.
        assert!(cells[1..].iter().all(|&(c, m)| c == 0 && m == 0));
    }

    #[test]
    fn roundtrip_cluster_of_cells() {
        // Populate a 3×3 cluster of cells in a 160×160 grid.
        // cluster_cell(col, row) gets (col+1)*10 clicks and (row+1)*5 moves.
        init_engine(160, 160).unwrap();
        for row in 0u32..3 {
            for col in 0u32..3 {
                let px = col * CELL_SIZE + 4;
                let py = row * CELL_SIZE + 4;
                let n_clicks = (col + 1) * 10;
                let n_moves  = (row + 1) * 5;
                for _ in 0..n_clicks { record_click(px, py).unwrap(); }
                for _ in 0..n_moves  { record_move(px, py).unwrap(); }
            }
        }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        let grid_w = 10usize; // 160/16
        for row in 0u32..3 {
            for col in 0u32..3 {
                let idx = (row as usize) * grid_w + col as usize;
                let expected_clicks = (col + 1) * 10;
                let expected_moves  = (row + 1) * 5;
                assert_eq!(
                    cells[idx],
                    (expected_clicks, expected_moves),
                    "mismatch at cell ({col},{row})"
                );
            }
        }
        // Cells outside the cluster must be zero.
        for row in 0..10usize {
            for col in 0..10usize {
                if row >= 3 || col >= 3 {
                    assert_eq!(cells[row * grid_w + col], (0, 0),
                        "non-cluster cell ({col},{row}) should be zero");
                }
            }
        }
    }

    #[test]
    fn roundtrip_preserves_row_major_order() {
        // Place a unique click count in each of the first four cells and verify
        // the serialized order matches row-major (left-right, top-bottom).
        init_engine(64, 32).unwrap(); // 4 cols × 2 rows = 8 cells
        let expected: [(u32, u32); 4] = [(10, 0), (20, 0), (30, 0), (40, 0)];
        for (col, &(clicks, _)) in expected.iter().enumerate() {
            let px = col as u32 * CELL_SIZE + 4;
            for _ in 0..clicks { record_click(px, 4).unwrap(); }
        }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        // First row (cells 0-3) must match expected counts.
        for (col, &exp) in expected.iter().enumerate() {
            assert_eq!(cells[col], exp, "cell (col={col}, row=0)");
        }
        // Second row (cells 4-7) must all be zero.
        assert!(cells[4..].iter().all(|&c| c == (0, 0)));
    }

    // ── Roundtrip: weighted_heat excluded from payload ────────────────────────

    #[test]
    fn serialized_payload_does_not_include_heat() {
        // The raw payload is exactly total_cells × 8 bytes (click+move only).
        init_engine(320, 240).unwrap();
        record_click(0, 0).unwrap();
        let blob = get_grid_data().unwrap();
        let orig_size =
            u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        let expected_size = 300 * SERIAL_BYTES_PER_CELL; // 300 × 8, NOT 300 × 12
        assert_eq!(
            orig_size, expected_size,
            "orig_size implies heat is included; it must not be"
        );
    }

    // ── RLE codec unit tests ──────────────────────────────────────────────────

    #[test]
    fn rle_encode_empty_input() {
        assert_eq!(rle_encode(&[]), Vec::<u8>::new());
    }

    #[test]
    fn rle_single_cell_becomes_one_run() {
        let raw = [0u8; SERIAL_BYTES_PER_CELL]; // (click=0, move=0)
        let encoded = rle_encode(&raw);
        assert_eq!(encoded.len(), RLE_RUN_SIZE);
        // count field = 1 (big-endian u16)
        assert_eq!(u16::from_be_bytes(encoded[0..2].try_into().unwrap()), 1);
    }

    #[test]
    fn rle_identical_cells_collapse_to_single_run() {
        let cell = [0x00, 0x00, 0x00, 0x01, // click = 1 BE
                    0x00, 0x00, 0x00, 0x02]; // move  = 2 BE
        let n = 100usize;
        let raw: Vec<u8> = cell.iter().copied().cycle().take(n * 8).collect();
        let encoded = rle_encode(&raw);
        assert_eq!(encoded.len(), RLE_RUN_SIZE, "100 identical cells → 1 run");
        let count = u16::from_be_bytes(encoded[0..2].try_into().unwrap());
        assert_eq!(count, 100);
    }

    #[test]
    fn rle_all_distinct_cells_produce_n_runs() {
        // 5 cells each with a different click count.
        let mut raw = Vec::new();
        for i in 0u32..5 {
            raw.extend_from_slice(&i.to_be_bytes());     // click
            raw.extend_from_slice(&0u32.to_be_bytes());  // move
        }
        let encoded = rle_encode(&raw);
        assert_eq!(encoded.len(), 5 * RLE_RUN_SIZE);
    }

    #[test]
    fn rle_roundtrip_all_zeros() {
        let raw = vec![0u8; 20 * SERIAL_BYTES_PER_CELL];
        let encoded = rle_encode(&raw);
        let decoded = rle_decode(&encoded, 20).unwrap();
        assert_eq!(decoded, raw);
    }

    #[test]
    fn rle_roundtrip_mixed_data() {
        let mut raw = Vec::new();
        // 5 zero cells, then 1 hot cell, then 5 more zero cells.
        for _ in 0..5  { raw.extend_from_slice(&[0u8; 8]); }
        raw.extend_from_slice(&42u32.to_be_bytes());
        raw.extend_from_slice(&7u32.to_be_bytes());
        for _ in 0..5  { raw.extend_from_slice(&[0u8; 8]); }

        let encoded = rle_encode(&raw);
        // Should produce 3 runs: zeros / hot / zeros
        assert_eq!(encoded.len(), 3 * RLE_RUN_SIZE);

        let decoded = rle_decode(&encoded, 11).unwrap();
        assert_eq!(decoded, raw);
    }

    #[test]
    fn rle_decode_wrong_expected_cells_returns_err() {
        let raw = vec![0u8; 5 * SERIAL_BYTES_PER_CELL];
        let encoded = rle_encode(&raw); // 1 run of 5 cells
        let result = rle_decode(&encoded, 10); // lie about cell count
        assert!(result.is_err(), "should fail when expected_cells mismatches");
    }

    #[test]
    fn rle_decode_malformed_length_returns_err() {
        let bad = vec![0u8; 7]; // not a multiple of RLE_RUN_SIZE (10)
        assert!(rle_decode(&bad, 1).is_err());
    }

    // ── Error: engine not initialized ────────────────────────────────────────

    #[test]
    fn get_grid_data_before_init_returns_error() {
        GRID.with(|g| *g.borrow_mut() = None);
        let e = get_grid_data().unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    // ── Additional coverage ───────────────────────────────────────────────────

    #[test]
    fn get_grid_data_after_reinit_reflects_new_dimensions() {
        init_engine(160, 160).unwrap(); // 10×10 = 100 cells
        record_click(0, 0).unwrap();
        init_engine(320, 240).unwrap(); // 20×15 = 300 cells (fresh, zeroed)
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(orig_size, 300 * SERIAL_BYTES_PER_CELL);
        let cells = decode_grid_data(&blob).unwrap();
        assert_eq!(cells.len(), 300);
        assert!(cells.iter().all(|&(c, m)| c == 0 && m == 0),
            "grid after reinit must be zero");
    }

    #[test]
    fn get_grid_data_multiple_calls_are_idempotent() {
        init_engine(160, 160).unwrap();
        record_click(8, 8).unwrap();
        let blob1 = get_grid_data().unwrap();
        let blob2 = get_grid_data().unwrap();
        assert_eq!(blob1, blob2, "repeated calls must produce identical output");
    }

    // ══════════════════════════════════════════════════════════════════════════
    // Required named test suite (54 tests)
    // ══════════════════════════════════════════════════════════════════════════

    // ── Fixtures shared by generate_docx_report tests ─────────────────────────

    /// Minimal structurally-valid PNG (8-byte sig + IHDR reporting 100×100 px).
    fn fixture_png() -> Vec<u8> {
        let mut v = vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, // PNG signature
            0x00, 0x00, 0x00, 0x0D,                           // IHDR length = 13
            0x49, 0x48, 0x44, 0x52,                           // "IHDR"
            0x00, 0x00, 0x00, 0x64,                           // width  = 100
            0x00, 0x00, 0x00, 0x64,                           // height = 100
            0x08, 0x02, 0x00, 0x00, 0x00,                     // bit depth / color / etc.
            0x00, 0x00, 0x00, 0x00,                           // CRC placeholder
        ];
        v.resize(256, 0u8);
        v
    }

    /// Complete, valid JSON stats payload.
    fn fixture_json() -> &'static str {
        r#"{
            "store_name":       "Test Store",
            "total_clicks":     1500,
            "total_moves":      8000,
            "max_heat_value":   10.5,
            "average_heat":     3.2,
            "session_count":    120,
            "scroll_depth_avg": 72.5,
            "date":             "2026-03-28",
            "top_regions": [
                { "col": 5, "row": 3, "heat_value": 10.5, "click_count": 150,
                  "estimated_element": "CTA Button" },
                { "col": 2, "row": 1, "heat_value": 8.0,  "click_count": 100,
                  "estimated_element": "Navigation Link" }
            ]
        }"#
    }

    // ── Helper: setup_engine ──────────────────────────────────────────────────

    /// Initialize the engine with the given viewport and return the cell count.
    fn setup_engine(w: u32, h: u32) -> u32 {
        init_engine(w, h).expect("setup_engine: init_engine failed")
    }

    /// Record click events at each (x, y) coordinate in the slice.
    fn record_clicks(coords: &[(u32, u32)]) {
        for &(x, y) in coords {
            record_click(x, y).expect("record_clicks: record_click failed");
        }
    }

    // ── init_engine (8 tests) ─────────────────────────────────────────────────

    #[test]
    fn test_init_minimal_viewport() {
        assert_eq!(init_engine(1, 1), Ok(1));
    }

    #[test]
    fn test_init_standard_viewport() {
        // 1920×1080: ceil(1920/16)=120 cols, ceil(1080/16)=68 rows → 8 160 cells.
        assert_eq!(init_engine(1920, 1080), Ok(8_160));
    }

    #[test]
    fn test_init_zero_width() {
        let e = init_engine(0, 1080).unwrap_err();
        assert!(e.contains("DimensionTooSmall"), "unexpected error: {e}");
    }

    #[test]
    fn test_init_zero_height() {
        let e = init_engine(1920, 0).unwrap_err();
        assert!(e.contains("DimensionTooSmall"), "unexpected error: {e}");
    }

    #[test]
    fn test_init_exceeds_max_width() {
        let e = init_engine(5000, 1080).unwrap_err();
        assert!(e.contains("DimensionTooLarge"), "unexpected error: {e}");
        assert!(e.contains("5000"), "{e}");
    }

    #[test]
    fn test_init_exceeds_max_height() {
        let e = init_engine(1920, 5000).unwrap_err();
        assert!(e.contains("DimensionTooLarge"), "unexpected error: {e}");
        assert!(e.contains("5000"), "{e}");
    }

    #[test]
    fn test_init_grid_overflow() {
        // Both 65535 and 65536 exceed MAX_DIM (4096) → DimensionTooLarge.
        let e = init_engine(65535, 65536).unwrap_err();
        assert!(e.contains("DimensionTooLarge"), "unexpected error: {e}");
    }

    #[test]
    fn test_init_boundary_max() {
        // 4096×4096 is the largest valid viewport: ceil(4096/16)² = 256² = 65 536 cells.
        assert_eq!(init_engine(4096, 4096), Ok(65_536));
    }

    // ── record_click (9 tests) ────────────────────────────────────────────────

    #[test]
    fn test_record_click_single() {
        setup_engine(320, 240);
        record_click(10, 10).unwrap();
        let (clicks, _, _) = read_cell_at(10, 10);
        assert_eq!(clicks, 1);
    }

    #[test]
    fn test_record_click_multiple_same_cell() {
        setup_engine(320, 240);
        for _ in 0..100 {
            record_click(0, 0).unwrap();
        }
        let (clicks, _, heat) = read_cell_at(0, 0);
        assert_eq!(clicks, 100);
        assert!(
            (heat - 100.0_f32).abs() < 1e-4,
            "expected heat=100.0, got {heat}"
        );
    }

    #[test]
    fn test_record_click_not_initialized() {
        GRID.with(|g| *g.borrow_mut() = None);
        let e = record_click(0, 0).unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    #[test]
    fn test_record_click_x_out_of_bounds() {
        // x == viewport_width is out of bounds.
        setup_engine(1920, 1080);
        let e = record_click(1920, 540).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
    }

    #[test]
    fn test_record_click_y_out_of_bounds() {
        // y == viewport_height is out of bounds.
        setup_engine(1920, 1080);
        let e = record_click(960, 1080).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
    }

    #[test]
    fn test_record_click_boundary_max_x() {
        // x = viewport_width - 1 is the last valid column.
        setup_engine(1920, 1080);
        assert!(record_click(1919, 540).is_ok());
    }

    #[test]
    fn test_record_click_boundary_max_y() {
        // y = viewport_height - 1 is the last valid row.
        setup_engine(1920, 1080);
        assert!(record_click(960, 1079).is_ok());
    }

    #[test]
    fn test_record_click_origin() {
        setup_engine(1920, 1080);
        record_clicks(&[(0, 0)]);
        let (clicks, _, _) = read_cell_at(0, 0);
        assert_eq!(clicks, 1);
    }

    #[test]
    fn test_record_click_overflow_protection() {
        // Attempting to click a cell whose click_count is already u32::MAX must
        // return a graceful error — no panic, no undefined behaviour.
        setup_engine(160, 160);
        force_click_count(0, 0, u32::MAX);
        let result = record_click(0, 0);
        assert!(result.is_err(), "must return an error, not panic");
        let e = result.unwrap_err();
        assert!(e.contains("cell count overflow"), "{e}");
    }

    // ── record_move (9 tests) ─────────────────────────────────────────────────

    #[test]
    fn test_record_move_single() {
        setup_engine(320, 240);
        record_move(10, 10).unwrap();
        let (_, moves, _) = read_cell_at(10, 10);
        assert_eq!(moves, 1);
    }

    #[test]
    fn test_record_move_multiple_same_cell() {
        setup_engine(320, 240);
        for _ in 0..100 {
            record_move(0, 0).unwrap();
        }
        let (_, moves, heat) = read_cell_at(0, 0);
        assert_eq!(moves, 100);
        let expected_heat = 100.0_f32 * WEIGHT_MOVE; // 100 × 0.2 = 20.0
        assert!(
            (heat - expected_heat).abs() < 1e-4,
            "expected heat={expected_heat}, got {heat}"
        );
    }

    #[test]
    fn test_record_move_not_initialized() {
        GRID.with(|g| *g.borrow_mut() = None);
        let e = record_move(0, 0).unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    #[test]
    fn test_record_move_x_out_of_bounds() {
        setup_engine(1920, 1080);
        let e = record_move(1920, 540).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
    }

    #[test]
    fn test_record_move_y_out_of_bounds() {
        setup_engine(1920, 1080);
        let e = record_move(960, 1080).unwrap_err();
        assert!(e.contains("coordinate out of bounds"), "{e}");
    }

    #[test]
    fn test_record_move_boundary_max_x() {
        setup_engine(1920, 1080);
        assert!(record_move(1919, 540).is_ok());
    }

    #[test]
    fn test_record_move_boundary_max_y() {
        setup_engine(1920, 1080);
        assert!(record_move(960, 1079).is_ok());
    }

    #[test]
    fn test_record_move_origin() {
        setup_engine(1920, 1080);
        assert!(record_move(0, 0).is_ok());
        let (_, moves, _) = read_cell_at(0, 0);
        assert_eq!(moves, 1);
    }

    #[test]
    fn test_record_move_overflow_protection() {
        setup_engine(160, 160);
        force_move_count(0, 0, u32::MAX);
        let result = record_move(0, 0);
        assert!(result.is_err(), "must return an error, not panic");
        let e = result.unwrap_err();
        assert!(e.contains("cell count overflow"), "{e}");
    }

    // ── get_grid_data (14 tests) ──────────────────────────────────────────────

    #[test]
    fn test_get_grid_data_not_initialized() {
        GRID.with(|g| *g.borrow_mut() = None);
        let e = get_grid_data().unwrap_err();
        assert!(e.contains("engine not initialized"), "{e}");
    }

    #[test]
    fn test_get_grid_data_empty_returns_blob() {
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        assert!(!blob.is_empty());
        assert!(blob.len() >= HEADER_SIZE);
    }

    #[test]
    fn test_get_grid_data_magic_byte() {
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[0], MAGIC, "first byte must be MAGIC (0x48)");
    }

    #[test]
    fn test_get_grid_data_version_byte() {
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[1], VERSION, "second byte must be VERSION (1)");
    }

    #[test]
    fn test_get_grid_data_reserved_byte() {
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[3], 0x00, "reserved byte must be 0x00");
    }

    #[test]
    fn test_get_grid_data_orig_size_correct() {
        // 320×240 → 20×15 = 300 cells → orig_size = 300 × 8 = 2400
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(orig_size, 300 * SERIAL_BYTES_PER_CELL);
    }

    #[test]
    fn test_get_grid_data_rle_for_empty_grid() {
        // An all-zero grid has maximum repetition → RLE is always chosen.
        setup_engine(320, 240);
        let blob = get_grid_data().unwrap();
        assert_eq!(blob[2], COMP_RLE, "empty grid must use RLE compression");
    }

    #[test]
    fn test_get_grid_data_click_preserved_roundtrip() {
        setup_engine(160, 160);
        for _ in 0..7 {
            record_click(8, 8).unwrap();
        }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        assert_eq!(cells[0].0, 7, "click count must survive serialization");
    }

    #[test]
    fn test_get_grid_data_move_preserved_roundtrip() {
        setup_engine(160, 160);
        for _ in 0..4 {
            record_move(8, 8).unwrap();
        }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        assert_eq!(cells[0].1, 4, "move count must survive serialization");
    }

    #[test]
    fn test_get_grid_data_multiple_cells_preserved() {
        // Cell (0,0): 3 clicks; cell (1,0): 5 moves.
        setup_engine(160, 160);
        for _ in 0..3 { record_click(0, 0).unwrap(); }
        for _ in 0..5 { record_move(16, 0).unwrap(); }
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        let grid_w = 10usize; // 160/16
        assert_eq!(cells[0], (3, 0), "cell (0,0)");
        assert_eq!(cells[1], (0, 5), "cell (1,0) at index {}", grid_w * 0 + 1);
    }

    #[test]
    fn test_get_grid_data_heat_excluded_from_payload() {
        // orig_size = cells × 8 (not cells × 12); heat is never serialised.
        setup_engine(320, 240);
        record_click(0, 0).unwrap();
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(
            orig_size,
            300 * SERIAL_BYTES_PER_CELL,
            "orig_size must reflect click+move only (8 B/cell), not heat (12 B/cell)"
        );
    }

    #[test]
    fn test_get_grid_data_idempotent() {
        setup_engine(160, 160);
        record_click(8, 8).unwrap();
        let b1 = get_grid_data().unwrap();
        let b2 = get_grid_data().unwrap();
        assert_eq!(b1, b2, "get_grid_data must be read-only and deterministic");
    }

    #[test]
    fn test_get_grid_data_after_reinit_fresh() {
        setup_engine(160, 160);
        record_click(0, 0).unwrap();
        setup_engine(320, 240); // fresh init clears all state
        let blob = get_grid_data().unwrap();
        let cells = decode_grid_data(&blob).unwrap();
        assert!(
            cells.iter().all(|&(c, m)| c == 0 && m == 0),
            "grid after reinit must be all-zero"
        );
    }

    #[test]
    fn test_get_grid_data_large_viewport() {
        // 4096×4096 → 256×256 = 65 536 cells → orig_size = 524 288 bytes.
        setup_engine(4096, 4096);
        let blob = get_grid_data().unwrap();
        let orig_size = u32::from_be_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(orig_size, 65_536 * SERIAL_BYTES_PER_CELL);
    }

    // ── generate_docx_report (14 tests) ──────────────────────────────────────

    #[test]
    fn test_generate_docx_report_happy_path() {
        let out = generate_docx_report(fixture_png(), fixture_json()).unwrap();
        assert!(!out.is_empty());
    }

    #[test]
    fn test_generate_docx_report_valid_zip_magic() {
        // Every DOCX is a ZIP archive beginning with the PK signature (0x50 0x4B).
        let out = generate_docx_report(fixture_png(), fixture_json()).unwrap();
        assert!(out.len() >= 2);
        assert_eq!(out[0], 0x50, "first byte of DOCX must be 'P'");
        assert_eq!(out[1], 0x4B, "second byte of DOCX must be 'K'");
    }

    #[test]
    fn test_generate_docx_report_empty_image() {
        let e = generate_docx_report(vec![], fixture_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_jpeg_rejected() {
        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        let e = generate_docx_report(jpeg, fixture_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_oversized_image() {
        // Image larger than 50 MB must be rejected before any processing.
        let limit = 50 * 1024 * 1024;
        let mut big = vec![0x89, 0x50, 0x4E, 0x47];
        big.resize(limit + 1, 0u8);
        let e = generate_docx_report(big, fixture_json()).unwrap_err();
        assert!(e.contains("image exceeds size limit"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_invalid_json() {
        let e = generate_docx_report(fixture_png(), "{broken}").unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_missing_field() {
        // "total_clicks" is required but absent.
        let json = r#"{"store_name":"S","total_moves":0,"max_heat_value":0.0,
                       "average_heat":0.0,"session_count":0,"scroll_depth_avg":0.0,
                       "top_regions":[]}"#;
        let e = generate_docx_report(fixture_png(), json).unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_max_lt_avg_heat() {
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":1.0,"average_heat":5.0,
                       "session_count":0,"scroll_depth_avg":50.0,"top_regions":[]}"#;
        let e = generate_docx_report(fixture_png(), json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("max_heat_value"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_scroll_below_zero() {
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":5.0,"average_heat":1.0,
                       "session_count":0,"scroll_depth_avg":-1.0,"top_regions":[]}"#;
        let e = generate_docx_report(fixture_png(), json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_scroll_above_100() {
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":5.0,"average_heat":1.0,
                       "session_count":0,"scroll_depth_avg":101.0,"top_regions":[]}"#;
        let e = generate_docx_report(fixture_png(), json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_unsorted_regions() {
        // Ascending order violates the descending-sort requirement.
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":9.0,"average_heat":1.0,
                       "session_count":0,"scroll_depth_avg":50.0,
                       "top_regions":[
                         {"col":0,"row":0,"heat_value":2.0,"click_count":10,"estimated_element":"A"},
                         {"col":1,"row":0,"heat_value":8.0,"click_count":20,"estimated_element":"B"}
                       ]}"#;
        let e = generate_docx_report(fixture_png(), json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("top_regions"), "{e}");
    }

    #[test]
    fn test_generate_docx_report_empty_regions() {
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":0.0,"average_heat":0.0,
                       "session_count":0,"scroll_depth_avg":0.0,"top_regions":[]}"#;
        assert!(generate_docx_report(fixture_png(), json).is_ok());
    }

    #[test]
    fn test_generate_docx_report_default_date() {
        // Omitting the optional "date" field should default to "N/A" and succeed.
        let json = r#"{"store_name":"S","total_clicks":0,"total_moves":0,
                       "max_heat_value":0.0,"average_heat":0.0,
                       "session_count":0,"scroll_depth_avg":0.0,"top_regions":[]}"#;
        assert!(generate_docx_report(fixture_png(), json).is_ok());
    }

    #[test]
    fn test_generate_docx_report_max_equals_avg() {
        // max_heat == average_heat is valid (single hot cell edge case).
        let json = r#"{"store_name":"S","total_clicks":100,"total_moves":0,
                       "max_heat_value":5.0,"average_heat":5.0,
                       "session_count":1,"scroll_depth_avg":50.0,"top_regions":[]}"#;
        assert!(generate_docx_report(fixture_png(), json).is_ok());
    }
}
