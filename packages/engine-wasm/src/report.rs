//! Task 1.4 — Docx report generation.
//!
//! Exposes one public Wasm function:
//!   `generate_docx_report(heatmap_img: Vec<u8>, stats_json: &str) → Result<Vec<u8>, String>`

use wasm_bindgen::prelude::*;
use serde::Deserialize;
use docx_rs::*;
use std::io::Cursor;

// ── Constants ─────────────────────────────────────────────────────────────────

/// First four bytes of every valid PNG file.
const PNG_MAGIC: [u8; 4] = [0x89, 0x50, 0x4E, 0x47];

/// Hard limit on the heatmap image size passed into this function.
const MAX_IMAGE_BYTES: usize = 50 * 1024 * 1024; // 50 MB

/// Usable page width in EMU (English Metric Units).
/// A4 / Letter usable width ≈ 6 inches = 6 × 914 400 EMU.
const PAGE_WIDTH_EMU: u64 = 5_486_400;

// Font sizes in *half-points* (the unit docx-rs uses for `Run::size()`).
// 1 pt = 2 half-points.
const FONT_TITLE: usize = 48; // 24 pt — cover heading
const FONT_H2: usize = 28;    // 14 pt — section headings
const FONT_BODY: usize = 22;  // 11 pt — all body / table text

// ── Public data types ─────────────────────────────────────────────────────────

/// Statistics payload accepted by [`generate_docx_report`].
///
/// Produced by the backend (Agent 4) and passed through the dashboard (Agent 3).
#[derive(Debug, Deserialize)]
pub struct HeatmapStats {
    pub store_name: String,
    pub total_clicks: u64,
    pub total_moves: u64,
    /// Highest `weighted_heat` value across all grid cells.
    pub max_heat_value: f32,
    /// Mean `weighted_heat` across all non-zero cells.
    pub average_heat: f32,
    pub session_count: u64,
    /// Average scroll depth expressed as a percentage in `[0, 100]`.
    pub scroll_depth_avg: f32,
    /// ISO-8601 date string or free-text date.  Defaults to `"N/A"` if absent.
    #[serde(default = "default_date")]
    pub date: String,
    /// Hot-spot list; **must be sorted descending by `heat_value`**.
    pub top_regions: Vec<TopRegion>,
}

fn default_date() -> String {
    "N/A".to_string()
}

/// One entry in the hot-spot ranked list.
#[derive(Debug, Deserialize)]
pub struct TopRegion {
    /// Grid column index (0-based).
    pub col: u32,
    /// Grid row index (0-based).
    pub row: u32,
    pub heat_value: f32,
    pub click_count: u32,
    /// Human-readable guess at the page element (e.g. "CTA Button").
    pub estimated_element: String,
}

// ── Public Wasm export ────────────────────────────────────────────────────────

/// Generate a `.docx` report from a heatmap PNG and JSON statistics.
///
/// # Document structure
/// 1. **Title page** — "Heatmap Report", store name, date
/// 2. **Section 1** — Embedded heatmap image (PNG)
/// 3. **Section 2** — Summary statistics table (6 metrics)
/// 4. **Section 3** — Top regions table (up to 10 rows)
///
/// Page breaks separate every section.
///
/// # Errors
/// | Prefix                              | Condition                            |
/// |-------------------------------------|--------------------------------------|
/// | `image exceeds size limit (50 MB)`  | `heatmap_img.len() > 50 MB`          |
/// | `invalid image: PNG header not found` | Missing/wrong PNG magic bytes      |
/// | `failed to parse stats JSON: …`     | `stats_json` is malformed            |
/// | `stats validation failed: …`        | Business-rule invariant violated     |
/// | `failed to generate docx: …`        | docx-rs assembly or I/O error        |
#[wasm_bindgen]
pub fn generate_docx_report(heatmap_img: Vec<u8>, stats_json: &str) -> Result<Vec<u8>, String> {
    // ── 1. Size guard (fast path before any work) ─────────────────────────────
    if heatmap_img.len() > MAX_IMAGE_BYTES {
        return Err(format!(
            "image exceeds size limit (50 MB): received {} bytes",
            heatmap_img.len()
        ));
    }

    // ── 2. PNG header validation ──────────────────────────────────────────────
    if heatmap_img.len() < 4 || heatmap_img[..4] != PNG_MAGIC {
        return Err("invalid image: PNG header not found".to_string());
    }

    // ── 3. JSON deserialisation ───────────────────────────────────────────────
    let stats: HeatmapStats = serde_json::from_str(stats_json)
        .map_err(|e| format!("failed to parse stats JSON: {e}"))?;

    // ── 4. Business-rule validation ───────────────────────────────────────────
    validate_stats(&stats)?;

    // ── 5. Document assembly ──────────────────────────────────────────────────
    build_docx(&heatmap_img, &stats)
        .map_err(|e| format!("failed to generate docx: {e}"))
}

// ── Validation ────────────────────────────────────────────────────────────────

fn validate_stats(stats: &HeatmapStats) -> Result<(), String> {
    // max_heat must be an upper bound for the average.
    if stats.max_heat_value < stats.average_heat {
        return Err(format!(
            "stats validation failed: max_heat_value ({:.4}) must be ≥ average_heat ({:.4})",
            stats.max_heat_value, stats.average_heat
        ));
    }

    // Scroll depth is a percentage: [0, 100].
    if !(0.0..=100.0).contains(&stats.scroll_depth_avg) {
        return Err(format!(
            "stats validation failed: scroll_depth_avg ({:.4}) must be in [0, 100]",
            stats.scroll_depth_avg
        ));
    }

    // top_regions must be sorted descending by heat_value.
    let unsorted = stats
        .top_regions
        .windows(2)
        .any(|w| w[0].heat_value < w[1].heat_value);
    if unsorted {
        return Err(
            "stats validation failed: top_regions must be sorted by heat_value descending"
                .to_string(),
        );
    }

    Ok(())
}

// ── DOCX assembly ─────────────────────────────────────────────────────────────

fn build_docx(img: &[u8], stats: &HeatmapStats) -> Result<Vec<u8>, String> {
    let (img_w, img_h) = png_dimensions_emu(img);

    let docx = Docx::new()
        // ── Title page ─────────────────────────────────────────────────────
        .add_paragraph(spacer())
        .add_paragraph(spacer())
        .add_paragraph(spacer())
        .add_paragraph(
            Paragraph::new()
                .align(AlignmentType::Center)
                .add_run(text_run("Heatmap Report", FONT_TITLE, true)),
        )
        .add_paragraph(
            Paragraph::new()
                .align(AlignmentType::Center)
                .add_run(text_run(&stats.store_name, FONT_H2, false)),
        )
        .add_paragraph(
            Paragraph::new()
                .align(AlignmentType::Center)
                .add_run(text_run(&stats.date, FONT_BODY, false)),
        )
        .add_paragraph(page_break())
        // ── Section 1: Heatmap Visualization ─────────────────────────────
        .add_paragraph(section_heading("1. Heatmap Visualization"))
        .add_paragraph(spacer())
        .add_paragraph(
            Paragraph::new()
                .align(AlignmentType::Center)
                .add_run(
                    Run::new().add_image(
                        Pic::new(img).size(img_w as u32, img_h as u32),
                    ),
                ),
        )
        .add_paragraph(page_break())
        // ── Section 2: Summary Statistics ────────────────────────────────
        .add_paragraph(section_heading("2. Summary Statistics"))
        .add_paragraph(spacer())
        .add_table(summary_table(stats))
        .add_paragraph(page_break())
        // ── Section 3: Top Regions ────────────────────────────────────────
        .add_paragraph(section_heading("3. Top Regions"))
        .add_paragraph(spacer())
        .add_table(top_regions_table(&stats.top_regions));

    let mut cursor = Cursor::new(Vec::<u8>::new());
    docx.build()
        .pack(&mut cursor)
        .map_err(|e| format!("{e}"))?;
    Ok(cursor.into_inner())
}

// ── Table builders ────────────────────────────────────────────────────────────

/// Two-column summary table: Metric | Value.
fn summary_table(stats: &HeatmapStats) -> Table {
    Table::new(vec![
        header_row(&["Metric", "Value"]),
        data_row(&["Total Clicks",          &stats.total_clicks.to_string()]),
        data_row(&["Total Moves",           &stats.total_moves.to_string()]),
        data_row(&["Max Heat Value",        &format!("{:.2}", stats.max_heat_value)]),
        data_row(&["Average Heat",          &format!("{:.2}", stats.average_heat)]),
        data_row(&["Session Count",         &stats.session_count.to_string()]),
        data_row(&["Scroll Depth Average",  &format!("{:.1}%", stats.scroll_depth_avg)]),
    ])
    .width(9000, WidthType::Dxa)
}

/// Five-column top-regions table (up to 10 data rows + one header row).
fn top_regions_table(regions: &[TopRegion]) -> Table {
    let mut rows = vec![header_row(&[
        "Rank",
        "Grid Position",
        "Heat Value",
        "Click Count",
        "Estimated Element",
    ])];

    for (i, r) in regions.iter().take(10).enumerate() {
        rows.push(data_row(&[
            &(i + 1).to_string(),
            &format!("col {}, row {}", r.col, r.row),
            &format!("{:.2}", r.heat_value),
            &r.click_count.to_string(),
            &r.estimated_element,
        ]));
    }

    if regions.is_empty() {
        rows.push(data_row(&["—", "No hot-spot data available", "—", "—", "—"]));
    }

    Table::new(rows).width(10000, WidthType::Dxa)
}

// ── Row / cell helpers ────────────────────────────────────────────────────────

fn header_row(labels: &[&str]) -> TableRow {
    TableRow::new(labels.iter().map(|l| bold_cell(l)).collect())
}

fn data_row(values: &[&str]) -> TableRow {
    TableRow::new(values.iter().map(|v| plain_cell(v)).collect())
}

fn bold_cell(text: &str) -> TableCell {
    TableCell::new().add_paragraph(
        Paragraph::new().add_run(text_run(text, FONT_BODY, true)),
    )
}

fn plain_cell(text: &str) -> TableCell {
    TableCell::new().add_paragraph(
        Paragraph::new().add_run(text_run(text, FONT_BODY, false)),
    )
}

// ── Run / paragraph helpers ───────────────────────────────────────────────────

/// Create a `Run` with Arial font, given size (half-points), and optional bold.
fn text_run(text: &str, size: usize, bold: bool) -> Run {
    let base = Run::new()
        .add_text(text)
        .size(size)
        .fonts(RunFonts::new().ascii("Arial").hi_ansi("Arial"));
    if bold { base.bold() } else { base }
}

fn section_heading(title: &str) -> Paragraph {
    Paragraph::new().add_run(text_run(title, FONT_H2, true))
}

fn page_break() -> Paragraph {
    Paragraph::new().add_run(Run::new().add_break(BreakType::Page))
}

/// Empty paragraph used as vertical spacing on the title page.
fn spacer() -> Paragraph {
    Paragraph::new().add_run(Run::new().add_text(""))
}

// ── Image helpers ─────────────────────────────────────────────────────────────

/// Read pixel dimensions from the PNG IHDR chunk and convert to EMU.
///
/// PNG IHDR layout (relative to file start):
/// - Bytes  8–11: chunk length (always 13 for IHDR)
/// - Bytes 12–15: chunk type (`IHDR`)
/// - Bytes 16–19: image width  (u32 big-endian)
/// - Bytes 20–23: image height (u32 big-endian)
///
/// At 96 DPI: 1 pixel = 914 400 / 96 = 9 525 EMU.
/// Output is capped at [`PAGE_WIDTH_EMU`] with proportional height scaling.
fn png_dimensions_emu(data: &[u8]) -> (u64, u64) {
    if data.len() >= 24 {
        let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
        let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);

        if w > 0 && h > 0 {
            // 1 px @ 96 DPI = 914_400 / 96 = 9_525 EMU
            let w_emu = w as u64 * 9_525;
            let h_emu = h as u64 * 9_525;

            if w_emu <= PAGE_WIDTH_EMU {
                return (w_emu, h_emu);
            }
            // Scale down proportionally to fit the usable page width.
            let scale = PAGE_WIDTH_EMU as f64 / w_emu as f64;
            return (PAGE_WIDTH_EMU, (h_emu as f64 * scale) as u64);
        }
    }
    // Fallback: fill page width at 4∶3 aspect ratio.
    (PAGE_WIDTH_EMU, PAGE_WIDTH_EMU * 3 / 4)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ── Test fixtures ─────────────────────────────────────────────────────────

    /// Minimal syntactically-valid PNG: 8-byte signature + IHDR chunk (100×100 px).
    /// docx-rs stores the raw bytes verbatim; it does not re-encode or validate PNG.
    fn valid_png() -> Vec<u8> {
        let mut v = vec![
            // PNG signature
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            // IHDR chunk length (13 bytes)
            0x00, 0x00, 0x00, 0x0D,
            // Chunk type: IHDR
            0x49, 0x48, 0x44, 0x52,
            // Width = 100 (u32 BE)
            0x00, 0x00, 0x00, 0x64,
            // Height = 100 (u32 BE)
            0x00, 0x00, 0x00, 0x64,
            // Bit depth (8), color type (2 = RGB), compression (0), filter (0), interlace (0)
            0x08, 0x02, 0x00, 0x00, 0x00,
            // CRC-32 placeholder (not validated by docx-rs)
            0x00, 0x00, 0x00, 0x00,
        ];
        // Pad to a plausible size so the library doesn't trip on a 35-byte "PNG".
        v.resize(256, 0u8);
        v
    }

    /// A complete, valid JSON payload with two top regions sorted descending.
    fn valid_json() -> &'static str {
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
                  "estimated_element": "Navigation Link" },
                { "col": 8, "row": 5, "heat_value": 6.5,  "click_count":  80,
                  "estimated_element": "Product Image" }
            ]
        }"#
    }

    // ── Happy-path ────────────────────────────────────────────────────────────

    #[test]
    fn generates_non_empty_output() {
        let out = generate_docx_report(valid_png(), valid_json()).unwrap();
        assert!(!out.is_empty(), "output must not be empty");
    }

    #[test]
    fn output_is_valid_docx_zip_magic() {
        // Every DOCX is a ZIP archive; ZIP files begin with the PK signature.
        let out = generate_docx_report(valid_png(), valid_json()).unwrap();
        assert!(out.len() >= 2);
        assert_eq!(out[0], 0x50, "first byte must be 0x50 ('P')");
        assert_eq!(out[1], 0x4B, "second byte must be 0x4B ('K')");
    }

    #[test]
    fn output_exceeds_minimum_reasonable_size() {
        // Even a trivial DOCX ZIP is several KB (XML overhead + content).
        let out = generate_docx_report(valid_png(), valid_json()).unwrap();
        assert!(
            out.len() > 2_000,
            "output is suspiciously small: {} bytes",
            out.len()
        );
    }

    #[test]
    fn repeated_calls_produce_same_output() {
        let a = generate_docx_report(valid_png(), valid_json()).unwrap();
        let b = generate_docx_report(valid_png(), valid_json()).unwrap();
        assert_eq!(a, b, "deterministic inputs must produce identical output");
    }

    #[test]
    fn accepts_empty_top_regions() {
        let json = r#"{
            "store_name": "Empty Store", "total_clicks": 0, "total_moves": 0,
            "max_heat_value": 0.0, "average_heat": 0.0,
            "session_count": 0, "scroll_depth_avg": 0.0,
            "top_regions": []
        }"#;
        let out = generate_docx_report(valid_png(), json).unwrap();
        assert_eq!(out[0], 0x50);
    }

    #[test]
    fn accepts_exactly_ten_top_regions() {
        let regions: String = (1u32..=10)
            .rev()
            .map(|i| {
                format!(
                    r#"{{"col":{i},"row":0,"heat_value":{:.1},"click_count":{i},"estimated_element":"el{i}"}}"#,
                    i as f32
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let json = format!(
            r#"{{"store_name":"S","total_clicks":10,"total_moves":10,
               "max_heat_value":10.0,"average_heat":1.0,"session_count":1,
               "scroll_depth_avg":50.0,"top_regions":[{regions}]}}"#
        );
        assert!(generate_docx_report(valid_png(), &json).is_ok());
    }

    #[test]
    fn date_field_defaults_to_na_when_absent() {
        let json = r#"{
            "store_name":"S","total_clicks":0,"total_moves":0,
            "max_heat_value":0.0,"average_heat":0.0,
            "session_count":0,"scroll_depth_avg":0.0,"top_regions":[]
        }"#;
        // Must succeed — default date "N/A" is applied.
        assert!(generate_docx_report(valid_png(), json).is_ok());
    }

    // ── Error: image too large ────────────────────────────────────────────────

    #[test]
    fn error_image_exceeds_50mb() {
        // Build a fake PNG prefix attached to a huge zero-filled buffer.
        let mut big = vec![0x89, 0x50, 0x4E, 0x47];
        big.resize(MAX_IMAGE_BYTES + 1, 0u8);
        let e = generate_docx_report(big, valid_json()).unwrap_err();
        assert!(
            e.contains("image exceeds size limit (50 MB)"),
            "unexpected error: {e}"
        );
    }

    #[test]
    fn size_check_fires_before_png_check() {
        // An oversized non-PNG must report the size error, not the PNG error.
        let big = vec![0xFFu8; MAX_IMAGE_BYTES + 1];
        let e = generate_docx_report(big, valid_json()).unwrap_err();
        assert!(e.contains("image exceeds size limit"), "{e}");
    }

    // ── Error: invalid PNG ────────────────────────────────────────────────────

    #[test]
    fn error_empty_image() {
        let e = generate_docx_report(vec![], valid_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn error_jpeg_file_rejected() {
        // JPEG magic: FF D8 FF
        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        let e = generate_docx_report(jpeg, valid_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn error_truncated_to_three_bytes() {
        let short = vec![0x89, 0x50, 0x4E]; // one byte short of PNG magic
        let e = generate_docx_report(short, valid_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn error_wrong_first_byte_only() {
        let bad = vec![0x00, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        let e = generate_docx_report(bad, valid_json()).unwrap_err();
        assert!(e.contains("invalid image: PNG header not found"), "{e}");
    }

    #[test]
    fn valid_png_magic_accepted() {
        // Minimal PNG magic prefix → should not trigger the PNG error.
        // (May fail later with a docx error if image data is invalid,
        //  but must not return the "PNG header not found" message.)
        let png = valid_png();
        let result = generate_docx_report(png, valid_json());
        if let Err(e) = &result {
            assert!(
                !e.contains("PNG header not found"),
                "valid PNG magic must not be rejected: {e}"
            );
        }
    }

    // ── Error: malformed JSON ─────────────────────────────────────────────────

    #[test]
    fn error_empty_json() {
        let e = generate_docx_report(valid_png(), "").unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    #[test]
    fn error_json_syntax_error() {
        let e = generate_docx_report(valid_png(), "{broken json}").unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    #[test]
    fn error_json_missing_required_field() {
        // "total_clicks" is missing
        let json = r#"{"store_name":"S","total_moves":0,"max_heat_value":0.0,
                       "average_heat":0.0,"session_count":0,"scroll_depth_avg":0.0,
                       "top_regions":[]}"#;
        let e = generate_docx_report(valid_png(), json).unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    #[test]
    fn error_json_wrong_type_for_numeric_field() {
        let json = r#"{"store_name":"S","total_clicks":"not_a_number","total_moves":0,
                       "max_heat_value":0.0,"average_heat":0.0,"session_count":0,
                       "scroll_depth_avg":0.0,"top_regions":[]}"#;
        let e = generate_docx_report(valid_png(), json).unwrap_err();
        assert!(e.contains("failed to parse stats JSON"), "{e}");
    }

    // ── Error: stats validation ───────────────────────────────────────────────

    fn base_json(
        max_heat: f32,
        avg_heat: f32,
        scroll: f32,
        regions: &str,
    ) -> String {
        format!(
            r#"{{"store_name":"S","total_clicks":100,"total_moves":500,
               "max_heat_value":{max_heat},"average_heat":{avg_heat},
               "session_count":10,"scroll_depth_avg":{scroll},
               "top_regions":[{regions}]}}"#
        )
    }

    #[test]
    fn error_max_heat_less_than_average() {
        let json = base_json(2.0, 5.0, 50.0, ""); // max 2.0 < avg 5.0
        let e = generate_docx_report(valid_png(), &json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("max_heat_value"), "{e}");
    }

    #[test]
    fn valid_when_max_equals_average() {
        // Edge case: max == avg (only one hot cell) is allowed.
        let json = base_json(5.0, 5.0, 50.0, "");
        assert!(generate_docx_report(valid_png(), &json).is_ok());
    }

    #[test]
    fn error_scroll_depth_below_zero() {
        let json = base_json(10.0, 5.0, -1.0, "");
        let e = generate_docx_report(valid_png(), &json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn error_scroll_depth_above_100() {
        let json = base_json(10.0, 5.0, 101.0, "");
        let e = generate_docx_report(valid_png(), &json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn valid_scroll_depth_boundary_values() {
        for &depth in &[0.0f32, 50.0, 100.0] {
            let json = base_json(5.0, 5.0, depth, "");
            assert!(
                generate_docx_report(valid_png(), &json).is_ok(),
                "scroll_depth_avg={depth} should be valid"
            );
        }
    }

    #[test]
    fn error_top_regions_not_sorted_descending() {
        // Second region has higher heat than first → unsorted.
        let regions = r#"
            {"col":1,"row":0,"heat_value":3.0,"click_count":30,"estimated_element":"A"},
            {"col":2,"row":0,"heat_value":7.0,"click_count":70,"estimated_element":"B"}
        "#;
        let json = base_json(7.0, 2.0, 50.0, regions);
        let e = generate_docx_report(valid_png(), &json).unwrap_err();
        assert!(e.contains("stats validation failed"), "{e}");
        assert!(e.contains("top_regions"), "{e}");
    }

    #[test]
    fn valid_top_regions_equal_heat_values() {
        // Equal heat values satisfy the descending (non-strict) requirement.
        let regions = r#"
            {"col":1,"row":0,"heat_value":5.0,"click_count":50,"estimated_element":"A"},
            {"col":2,"row":0,"heat_value":5.0,"click_count":50,"estimated_element":"B"}
        "#;
        let json = base_json(5.0, 5.0, 50.0, regions);
        assert!(generate_docx_report(valid_png(), &json).is_ok());
    }

    // ── PNG dimension parsing ─────────────────────────────────────────────────

    #[test]
    fn png_emu_100x100_at_96dpi() {
        // 100 px × 9525 EMU/px = 952 500 EMU — within PAGE_WIDTH_EMU, no scaling.
        let png = valid_png(); // 100×100
        let (w, h) = png_dimensions_emu(&png);
        assert_eq!(w, 100 * 9_525);
        assert_eq!(h, 100 * 9_525);
    }

    #[test]
    fn png_emu_wide_image_capped_at_page_width() {
        // Synthesise an IHDR reporting a 2000 × 1000 px image.
        let mut png = valid_png();
        // Overwrite width bytes (offsets 16–19) with 2000 (0x000007D0)
        png[16..20].copy_from_slice(&2000u32.to_be_bytes());
        // Overwrite height bytes (offsets 20–23) with 1000 (0x000003E8)
        png[20..24].copy_from_slice(&1000u32.to_be_bytes());

        let (w, h) = png_dimensions_emu(&png);
        assert_eq!(w, PAGE_WIDTH_EMU, "width must be capped at page width");
        // Height must scale proportionally.
        let expected_h = {
            let w_raw = 2000u64 * 9_525;
            let h_raw = 1000u64 * 9_525;
            let scale = PAGE_WIDTH_EMU as f64 / w_raw as f64;
            (h_raw as f64 * scale) as u64
        };
        assert_eq!(h, expected_h, "height must scale with width");
    }

    #[test]
    fn png_emu_truncated_data_uses_fallback() {
        // Data shorter than 24 bytes → fallback dimensions.
        let (w, h) = png_dimensions_emu(&[0x89, 0x50, 0x4E, 0x47]);
        assert_eq!(w, PAGE_WIDTH_EMU);
        assert_eq!(h, PAGE_WIDTH_EMU * 3 / 4);
    }

    #[test]
    fn png_emu_zero_dimensions_uses_fallback() {
        // IHDR reports 0×0 → fallback to page dimensions.
        let mut png = valid_png();
        png[16..24].fill(0u8); // zero out width and height
        let (w, h) = png_dimensions_emu(&png);
        assert_eq!(w, PAGE_WIDTH_EMU);
        assert_eq!(h, PAGE_WIDTH_EMU * 3 / 4);
    }

    // ── validate_stats unit tests ─────────────────────────────────────────────

    fn make_stats(
        max_heat: f32,
        avg_heat: f32,
        scroll: f32,
        regions: Vec<TopRegion>,
    ) -> HeatmapStats {
        HeatmapStats {
            store_name: "S".into(),
            total_clicks: 0,
            total_moves: 0,
            max_heat_value: max_heat,
            average_heat: avg_heat,
            session_count: 0,
            scroll_depth_avg: scroll,
            date: "2026-03-28".into(),
            top_regions: regions,
        }
    }

    fn region(heat: f32) -> TopRegion {
        TopRegion { col: 0, row: 0, heat_value: heat, click_count: 1, estimated_element: "el".into() }
    }

    #[test]
    fn validate_stats_passes_for_valid_input() {
        let s = make_stats(10.0, 2.0, 55.0, vec![region(9.0), region(5.0)]);
        assert!(validate_stats(&s).is_ok());
    }

    #[test]
    fn validate_stats_rejects_max_lt_avg() {
        let s = make_stats(1.0, 5.0, 50.0, vec![]);
        let e = validate_stats(&s).unwrap_err();
        assert!(e.contains("max_heat_value"), "{e}");
    }

    #[test]
    fn validate_stats_rejects_scroll_below_zero() {
        let e = validate_stats(&make_stats(5.0, 5.0, -0.001, vec![])).unwrap_err();
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn validate_stats_rejects_scroll_above_100() {
        let e = validate_stats(&make_stats(5.0, 5.0, 100.001, vec![])).unwrap_err();
        assert!(e.contains("scroll_depth_avg"), "{e}");
    }

    #[test]
    fn validate_stats_rejects_unsorted_regions() {
        let e = validate_stats(
            &make_stats(10.0, 1.0, 50.0, vec![region(3.0), region(8.0)])
        ).unwrap_err();
        assert!(e.contains("top_regions"), "{e}");
    }

    #[test]
    fn validate_stats_single_region_is_valid() {
        assert!(validate_stats(&make_stats(7.0, 3.0, 60.0, vec![region(7.0)])).is_ok());
    }
}
