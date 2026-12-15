use serde::{Deserialize, Serialize};

const MARKER_PREFIX: &str = "<!-- markpr:v1 ";
const BATCH_MARKER_PREFIX: &str = "<!-- markpr:v1-batch ";
const MARKER_SUFFIX: &str = " -->";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BatchAnnotationItem {
    pub path: String,
    pub line_start: usize,
    pub line_end: usize,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BatchAnnotationPayload {
    pub path: String,
    pub items: Vec<BatchAnnotationItem>,
}

/// Format multiple staged annotations into a single clean Markdown Gitea Issue/PR body
/// with an invisible structured batch marker for UI & Agent CLI parsing.
pub fn encode_batch_body(
    path: &str,
    git_ref: Option<&str>,
    summary: Option<&str>,
    items: &[BatchAnnotationItem],
) -> String {
    let mut sections = Vec::new();
    let ref_note = git_ref
        .filter(|r| !r.trim().is_empty())
        .map(|r| format!(" (`{r}`)"))
        .unwrap_or_default();
    let mut header = format!(
        "Document review for `{path}`{ref_note} — **{} comment{}** submitted via MarkPR.",
        items.len(),
        if items.len() == 1 { "" } else { "s" }
    );
    if let Some(s) = summary.map(str::trim).filter(|s| !s.is_empty()) {
        header.push_str(&format!("\n\n{s}"));
    }
    sections.push(header);

    let mut safe_items = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let ls = item.line_start.max(1);
        let le = item.line_end.max(ls);
        let loc = if le > ls {
            format!("{}:L{ls}-L{le}", item.path)
        } else {
            format!("{}:L{ls}", item.path)
        };
        let mut block = format!("### {}. `{loc}`\n", idx + 1);
        let q = item.quote.trim();
        if !q.is_empty() {
            let quoted = q
                .lines()
                .take(6)
                .map(|l| format!("> {l}"))
                .collect::<Vec<_>>()
                .join("\n");
            block.push_str(&format!("\n{quoted}\n"));
        }
        block.push_str(&format!("\n{}", item.body.trim()));
        sections.push(block);

        safe_items.push(BatchAnnotationItem {
            path: item.path.clone(),
            line_start: ls,
            line_end: le,
            quote: truncate_chars(&item.quote, 400),
            prefix: truncate_chars(&item.prefix, 60),
            suffix: truncate_chars(&item.suffix, 60),
            body: item.body.trim().to_string(),
        });
    }

    let payload = BatchAnnotationPayload {
        path: path.to_string(),
        items: safe_items,
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let escaped = json.replace("-->", "--\\u003e");
        sections.push(format!("{BATCH_MARKER_PREFIX}{escaped}{MARKER_SUFFIX}"));
    }

    sections.join("\n\n---\n\n")
}

/// Extract embedded batch annotations from a merged MarkPR Issue or PR comment if present.
pub fn parse_batch_body(raw: &str) -> Option<BatchAnnotationPayload> {
    let start = raw.rfind(BATCH_MARKER_PREFIX)?;
    let after = &raw[start + BATCH_MARKER_PREFIX.len()..];
    let end_rel = after.find(MARKER_SUFFIX)?;
    let json_str = after[..end_rel].trim();
    serde_json::from_str::<BatchAnnotationPayload>(json_str).ok()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AnnotationAnchor {
    pub path: String,
    pub line_start: usize,
    pub line_end: usize,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default = "default_kind")]
    pub kind: String,
}

fn default_kind() -> String {
    "comment".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedAnnotation {
    pub comment_body: String,
    pub anchor: Option<AnnotationAnchor>,
    pub raw_body: String,
}

/// Format an annotation into clean Markdown for Gitea PR/Issue comments
/// with an invisible HTML metadata marker for exact UI re-anchoring.
pub fn encode_annotated_body(comment: &str, anchor: &AnnotationAnchor) -> String {
    let mut parts = Vec::new();
    let trimmed_quote = anchor.quote.trim();
    if !trimmed_quote.is_empty() {
        let quoted = trimmed_quote
            .lines()
            .take(6)
            .map(|l| format!("> {l}"))
            .collect::<Vec<_>>()
            .join("\n");
        parts.push(quoted);
    }

    let trimmed_comment = comment.trim();
    if !trimmed_comment.is_empty() {
        parts.push(trimmed_comment.to_string());
    }

    let safe_anchor = AnnotationAnchor {
        path: anchor.path.clone(),
        line_start: anchor.line_start,
        line_end: anchor.line_end.max(anchor.line_start),
        quote: truncate_chars(&anchor.quote, 400),
        prefix: truncate_chars(&anchor.prefix, 60),
        suffix: truncate_chars(&anchor.suffix, 60),
        kind: anchor.kind.clone(),
    };

    if let Ok(json) = serde_json::to_string(&safe_anchor) {
        // Avoid accidental closing of HTML comment inside JSON
        let escaped_json = json.replace("-->", "--\\u003e");
        parts.push(format!("{MARKER_PREFIX}{escaped_json}{MARKER_SUFFIX}"));
    }

    parts.join("\n\n")
}

/// Parse a Gitea comment body, extracting any embedded MarkPR anchor and returning
/// the clean human comment body without the raw marker or redundant quoted excerpt.
pub fn parse_annotated_body(raw: &str) -> ParsedAnnotation {
    if let Some(start) = raw.rfind(MARKER_PREFIX) {
        let after = &raw[start + MARKER_PREFIX.len()..];
        if let Some(end_rel) = after.find(MARKER_SUFFIX) {
            let json_str = after[..end_rel].trim();
            if let Ok(anchor) = serde_json::from_str::<AnnotationAnchor>(json_str) {
                let mut visible = raw[..start].trim().to_string();
                // Strip leading quote block if it mirrors anchor.quote
                if !anchor.quote.trim().is_empty() {
                    let quote_block = anchor
                        .quote
                        .trim()
                        .lines()
                        .take(6)
                        .map(|l| format!("> {l}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    if let Some(rest) = visible.strip_prefix(&quote_block) {
                        visible = rest.trim().to_string();
                    }
                }
                return ParsedAnnotation {
                    comment_body: visible,
                    anchor: Some(anchor),
                    raw_body: raw.to_string(),
                };
            }
        }
    }

    ParsedAnnotation {
        comment_body: raw.trim().to_string(),
        anchor: None,
        raw_body: raw.to_string(),
    }
}

/// Attempt to re-locate an annotation's 1-indexed (line_start, line_end) inside updated
/// Markdown source using quote + surrounding context when lines have shifted.
pub fn reanchor_lines(content: &str, anchor: &AnnotationAnchor) -> (usize, usize) {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return (anchor.line_start.max(1), anchor.line_end.max(1));
    }

    let quote = anchor.quote.trim();
    if quote.is_empty() {
        let s = anchor.line_start.clamp(1, lines.len());
        let e = anchor.line_end.clamp(s, lines.len());
        return (s, e);
    }

    // 1. Check original line range first
    if anchor.line_start >= 1 && anchor.line_start <= lines.len() {
        let s_idx = anchor.line_start - 1;
        let e_idx = anchor.line_end.min(lines.len()).max(anchor.line_start) - 1;
        let slice = lines[s_idx..=e_idx].join("\n");
        if normalize_ws(&slice).contains(&normalize_ws(quote)) {
            return (anchor.line_start, anchor.line_end.min(lines.len()).max(anchor.line_start));
        }
    }

    // 2. Exact byte search with context, then quote alone
    let context_needle = format!("{}{}{}", anchor.prefix, quote, anchor.suffix);
    if !anchor.prefix.is_empty() || !anchor.suffix.is_empty() {
        if let Some(pos) = content.find(&context_needle) {
            let quote_pos = pos + anchor.prefix.len();
            return byte_range_to_lines(content, quote_pos, quote_pos + quote.len());
        }
    }

    if let Some(pos) = content.find(quote) {
        return byte_range_to_lines(content, pos, pos + quote.len());
    }

    // 3. Fallback: normalized line-by-line match for first line of quote
    let first_line_norm = normalize_ws(quote.lines().next().unwrap_or(quote));
    if first_line_norm.chars().count() >= 6 {
        let mut best: Option<(usize, usize)> = None;
        for (idx, line) in lines.iter().enumerate() {
            if normalize_ws(line).contains(&first_line_norm) {
                let line_no = idx + 1;
                let dist = line_no.abs_diff(anchor.line_start);
                if best.map(|(_, d)| dist < d).unwrap_or(true) {
                    best = Some((line_no, dist));
                }
            }
        }
        if let Some((line_no, _)) = best {
            let span = anchor.line_end.saturating_sub(anchor.line_start);
            return (line_no, (line_no + span).min(lines.len()));
        }
    }

    let s = anchor.line_start.clamp(1, lines.len());
    let e = anchor.line_end.clamp(s, lines.len());
    (s, e)
}

fn byte_range_to_lines(content: &str, start: usize, end: usize) -> (usize, usize) {
    let start_line = content[..start.min(content.len())]
        .bytes()
        .filter(|&b| b == b'\n')
        .count()
        + 1;
    let end_line = content[..end.min(content.len())]
        .bytes()
        .filter(|&b| b == b'\n')
        .count()
        + 1;
    (start_line, end_line.max(start_line))
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_anchor_and_reanchor() {
        let anchor = AnnotationAnchor {
            path: "plans/vla.md".into(),
            line_start: 2,
            line_end: 2,
            quote: "overlap VLM and flow matching".into(),
            prefix: "We ".into(),
            suffix: " on RTX 4090D.".into(),
            kind: "comment".into(),
        };
        let encoded = encode_annotated_body("Clarify the P95 latency bound here.", &anchor);
        let parsed = parse_annotated_body(&encoded);
        assert_eq!(parsed.comment_body, "Clarify the P95 latency bound here.");
        assert_eq!(parsed.anchor.as_ref().unwrap().path, "plans/vla.md");

        let shifted_doc = "# New Intro\n\nAdded paragraph.\n\nWe overlap VLM and flow matching on RTX 4090D.\n";
        let (s, e) = reanchor_lines(shifted_doc, parsed.anchor.as_ref().unwrap());
        assert_eq!((s, e), (5, 5));

        let batch = encode_batch_body(
            "plans/vla.md",
            Some("main"),
            Some("Round 1 review"),
            &[
                BatchAnnotationItem {
                    path: "plans/vla.md".into(),
                    line_start: 10,
                    line_end: 12,
                    quote: "first quote".into(),
                    prefix: String::new(),
                    suffix: String::new(),
                    body: "Tighten wording".into(),
                },
                BatchAnnotationItem {
                    path: "plans/vla.md".into(),
                    line_start: 30,
                    line_end: 30,
                    quote: "second quote".into(),
                    prefix: String::new(),
                    suffix: String::new(),
                    body: "Add citation".into(),
                },
            ],
        );
        let parsed_batch = parse_batch_body(&batch).expect("batch parsed");
        assert_eq!(parsed_batch.items.len(), 2);
        assert_eq!(parsed_batch.items[0].body, "Tighten wording");
        assert_eq!(parsed_batch.items[1].line_start, 30);
    }
}
