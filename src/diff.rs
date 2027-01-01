use std::collections::{HashMap, HashSet};

use serde::Serialize;
use similar::{ChangeTag, TextDiff};

use crate::markdown::{escape_attr, escape_html, render_markdown_with_base, sanitize_html, ImageBase};

#[derive(Debug, Clone, Serialize)]
pub struct DiffStats {
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct InlineSpan {
    pub text: String,
    pub emphasized: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceDiffLine {
    pub kind: String, // "equal" | "delete" | "insert"
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub spans: Vec<InlineSpan>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceDiffHunk {
    pub header: String,
    pub old_start: usize,
    pub new_start: usize,
    pub lines: Vec<SourceDiffLine>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RichDiffBlock {
    pub id: usize,
    pub status: String, // "unchanged" | "added" | "removed" | "modified"
    pub old_line_start: Option<usize>,
    pub old_line_end: Option<usize>,
    pub new_line_start: Option<usize>,
    pub new_line_end: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    pub html: String,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewHighlight {
    pub id: usize,
    pub kind: String, // "added" | "modified"
    pub new_line_start: usize,
    pub new_line_end: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    pub text: String,
    pub anchors: Vec<String>,
    pub starts_with_dynamic: bool,
    pub ends_with_dynamic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_after: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_figure: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffResult {
    pub stats: DiffStats,
    pub hunks: Vec<SourceDiffHunk>,
    pub rich_blocks: Vec<RichDiffBlock>,
    pub preview_highlights: Vec<PreviewHighlight>,
}

#[allow(dead_code)]
pub fn compute_diff(old: &str, new: &str) -> DiffResult {
    compute_diff_with_options(old, new, None, false)
}

#[allow(dead_code)]
pub fn compute_diff_with_base(
    old: &str,
    new: &str,
    image_base: Option<&ImageBase>,
) -> DiffResult {
    compute_diff_with_options(old, new, image_base, false)
}

pub fn compute_diff_with_options(
    old: &str,
    new: &str,
    image_base: Option<&ImageBase>,
    is_latex: bool,
) -> DiffResult {
    let (stats, hunks) = compute_source_diff(old, new);
    let (rich_blocks, preview_highlights) = compute_rich_diff_and_highlights(old, new, image_base, is_latex);
    DiffResult {
        stats,
        hunks,
        rich_blocks,
        preview_highlights,
    }
}

pub fn compute_source_only_diff(old: &str, new: &str) -> DiffResult {
    let (stats, hunks) = compute_source_diff(old, new);
    DiffResult {
        stats,
        hunks,
        rich_blocks: Vec::new(),
        preview_highlights: Vec::new(),
    }
}

fn compute_source_diff(old: &str, new: &str) -> (DiffStats, Vec<SourceDiffHunk>) {
    let diff = TextDiff::from_lines(old, new);
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut hunks = Vec::new();

    for group in diff.grouped_ops(3) {
        let first = &group[0];
        let last = &group[group.len() - 1];
        let old_start = first.old_range().start + 1;
        let old_len = last.old_range().end - first.old_range().start;
        let new_start = first.new_range().start + 1;
        let new_len = last.new_range().end - first.new_range().start;
        let header = format!("@@ -{old_start},{old_len} +{new_start},{new_len} @@");

        let mut lines = Vec::new();
        for op in group {
            for change in diff.iter_inline_changes(&op) {
                let kind = match change.tag() {
                    ChangeTag::Equal => "equal",
                    ChangeTag::Delete => {
                        deletions += 1;
                        "delete"
                    }
                    ChangeTag::Insert => {
                        additions += 1;
                        "insert"
                    }
                };
                let mut spans = Vec::new();
                for (emphasized, value) in change.iter_strings_lossy() {
                    let clean = value.trim_end_matches(['\r', '\n']);
                    if !clean.is_empty() || spans.is_empty() {
                        spans.push(InlineSpan {
                            text: clean.to_string(),
                            emphasized,
                        });
                    }
                }
                lines.push(SourceDiffLine {
                    kind: kind.to_string(),
                    old_line: change.old_index().map(|i| i + 1),
                    new_line: change.new_index().map(|i| i + 1),
                    spans,
                });
            }
        }

        hunks.push(SourceDiffHunk {
            header,
            old_start,
            new_start,
            lines,
        });
    }

    (
        DiffStats {
            additions,
            deletions,
        },
        hunks,
    )
}

#[derive(Debug, Clone)]
struct DocBlock {
    text: String,
    line_start: usize,
    line_end: usize,
    is_opaque: bool, // fenced code, display math, or table
    section: Option<String>,
}

fn split_document_blocks(src: &str, is_latex: bool) -> Vec<DocBlock> {
    if is_latex {
        split_latex_blocks(src)
    } else {
        split_markdown_blocks(src)
    }
}

fn extract_latex_brace_arg(line: &str, cmd: &str) -> Option<String> {
    let idx = line.find(cmd)?;
    let rest = &line[idx + cmd.len()..];
    let mut depth = 0usize;
    let mut start = None;
    for (i, ch) in rest.char_indices() {
        match ch {
            '{' => {
                if depth == 0 {
                    start = Some(i + 1);
                }
                depth += 1;
            }
            '}' => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
                if depth == 0 {
                    if let Some(s) = start {
                        return Some(rest[s..i].trim().to_string());
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn is_latex_structural_line(trimmed: &str) -> bool {
    trimmed.starts_with('%')
        || trimmed.starts_with("\\documentclass")
        || trimmed.starts_with("\\usepackage")
        || trimmed.starts_with("\\newcommand")
        || trimmed.starts_with("\\renewcommand")
        || trimmed.starts_with("\\providecommand")
        || trimmed.starts_with("\\definecolor")
        || trimmed.starts_with("\\title")
        || trimmed.starts_with("\\author")
        || trimmed.starts_with("\\date")
        || trimmed.starts_with("\\maketitle")
        || trimmed.starts_with("\\input")
        || trimmed.starts_with("\\include")
        || trimmed.starts_with("\\setcounter")
        || trimmed.starts_with("\\raggedbottom")
        || trimmed.starts_with("\\bibliographystyle")
        || trimmed.starts_with("\\begin{")
        || trimmed.starts_with("\\end{")
        || trimmed.starts_with("\\section")
        || trimmed.starts_with("\\subsection")
        || trimmed.starts_with("\\subsubsection")
        || trimmed.starts_with("\\caption")
        || trimmed.starts_with("\\label{")
        || trimmed.starts_with("\\centering")
        || trimmed.starts_with("\\includegraphics")
        || trimmed.starts_with("\\bibliography")
        || trimmed.starts_with("\\clearpage")
        || trimmed.starts_with("\\newpage")
        || trimmed.starts_with("\\appendix")
        || trimmed.starts_with("\\icml")
        || trimmed.starts_with("\\printAffiliations")
        || trimmed.starts_with("\\vskip")
        || trimmed.starts_with("\\twocolumn")
        || trimmed == "]"
}

fn detect_latex_math_env_end(trimmed: &str) -> Option<&'static str> {
    for (begin, end) in [
        ("\\begin{equation*}", "\\end{equation*}"),
        ("\\begin{equation}", "\\end{equation}"),
        ("\\begin{align*}", "\\end{align*}"),
        ("\\begin{align}", "\\end{align}"),
        ("\\begin{gather*}", "\\end{gather*}"),
        ("\\begin{gather}", "\\end{gather}"),
        ("\\begin{multline*}", "\\end{multline*}"),
        ("\\begin{multline}", "\\end{multline}"),
        ("\\begin{eqnarray*}", "\\end{eqnarray*}"),
        ("\\begin{eqnarray}", "\\end{eqnarray}"),
        ("\\begin{displaymath}", "\\end{displaymath}"),
    ] {
        if trimmed.starts_with(begin) {
            return Some(end);
        }
    }
    if trimmed.starts_with("\\[") {
        return Some("\\]");
    }
    None
}

fn split_latex_blocks(src: &str) -> Vec<DocBlock> {
    let lines: Vec<&str> = src.lines().collect();
    let mut blocks = Vec::new();
    let mut current_section: Option<String> = None;
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Update section tracker on LaTeX structural headings / environments
        if trimmed.starts_with("\\begin{abstract}") {
            current_section = Some("Abstract".to_string());
            blocks.push(DocBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
                section: current_section.clone(),
            });
            i += 1;
            continue;
        }
        if trimmed.starts_with("\\end{abstract}") {
            blocks.push(DocBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
                section: current_section.clone(),
            });
            current_section = None;
            i += 1;
            continue;
        }
        if let Some(title) = extract_latex_brace_arg(trimmed, "\\section*")
            .or_else(|| extract_latex_brace_arg(trimmed, "\\section"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection*"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsubsection"))
        {
            current_section = Some(clean_latex_inline_text(&title));
            blocks.push(DocBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
                section: current_section.clone(),
            });
            i += 1;
            continue;
        }

        if trimmed.starts_with("\\item") {
            let start = i;
            i += 1;
            while i < lines.len() {
                let nt = lines[i].trim();
                if nt.is_empty() || nt.starts_with("\\item") || is_latex_structural_line(nt) {
                    break;
                }
                i += 1;
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: false,
                section: current_section.clone(),
            });
            continue;
        }

        if let Some(end_marker) = detect_latex_math_env_end(trimmed) {
            let start = i;
            if trimmed.contains(end_marker) {
                i += 1;
            } else {
                i += 1;
                while i < lines.len() {
                    if lines[i].trim().contains(end_marker) {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
                section: current_section.clone(),
            });
            continue;
        }

        if is_latex_structural_line(trimmed) {
            blocks.push(DocBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
                section: current_section.clone(),
            });
            i += 1;
            continue;
        }

        // Regular prose paragraph in LaTeX
        let start = i;
        i += 1;
        while i < lines.len() {
            let nt = lines[i].trim();
            if nt.is_empty() || nt.starts_with("\\item") || is_latex_structural_line(nt) {
                break;
            }
            i += 1;
        }
        blocks.push(DocBlock {
            text: lines[start..i].join("\n"),
            line_start: start + 1,
            line_end: i,
            is_opaque: false,
            section: current_section.clone(),
        });
    }

    blocks
}

fn split_markdown_blocks(src: &str) -> Vec<DocBlock> {
    let lines: Vec<&str> = src.lines().collect();
    let mut blocks = Vec::new();
    let mut current_section: Option<String> = None;
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Fenced code block
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let fence = if trimmed.starts_with("```") {
                "```"
            } else {
                "~~~"
            };
            let start = i;
            i += 1;
            while i < lines.len() {
                if lines[i].trim().starts_with(fence) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
                section: current_section.clone(),
            });
            continue;
        }

        // Display math block $$ ... $$
        if trimmed.starts_with("$$") {
            let start = i;
            if trimmed.len() > 2 && trimmed.ends_with("$$") {
                i += 1;
            } else {
                i += 1;
                while i < lines.len() {
                    if lines[i].trim().ends_with("$$") {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
                section: current_section.clone(),
            });
            continue;
        }

        // Heading as standalone block
        if trimmed.starts_with('#') {
            current_section = Some(trimmed.trim_start_matches('#').trim().to_string());
            blocks.push(DocBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
                section: current_section.clone(),
            });
            i += 1;
            continue;
        }

        // Table block
        if trimmed.starts_with('|') && i + 1 < lines.len() && lines[i + 1].trim().contains("---") {
            let start = i;
            while i < lines.len() && !lines[i].trim().is_empty() && lines[i].contains('|') {
                i += 1;
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
                section: current_section.clone(),
            });
            continue;
        }

        // List item block (keep individual list items separate for fine-grained rich diffs)
        if is_list_item(trimmed) {
            let start = i;
            i += 1;
            while i < lines.len() {
                let next_t = lines[i].trim();
                if next_t.is_empty()
                    || is_list_item(next_t)
                    || next_t.starts_with('#')
                    || next_t.starts_with("```")
                    || next_t.starts_with("$$")
                {
                    break;
                }
                i += 1;
            }
            blocks.push(DocBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: false,
                section: current_section.clone(),
            });
            continue;
        }

        // Regular paragraph or blockquote
        let start = i;
        i += 1;
        while i < lines.len() {
            let next_t = lines[i].trim();
            if next_t.is_empty()
                || next_t.starts_with('#')
                || next_t.starts_with("```")
                || next_t.starts_with("~~~")
                || next_t.starts_with("$$")
                || is_list_item(next_t)
            {
                break;
            }
            i += 1;
        }
        blocks.push(DocBlock {
            text: lines[start..i].join("\n"),
            line_start: start + 1,
            line_end: i,
            is_opaque: false,
            section: current_section.clone(),
        });
    }

    blocks
}

fn is_list_item(trimmed: &str) -> bool {
    if trimmed.starts_with("- ") || trimmed.starts_with("* ") || trimmed.starts_with("+ ") {
        return true;
    }
    let bytes = trimmed.as_bytes();
    let mut j = 0;
    while j < bytes.len() && bytes[j].is_ascii_digit() {
        j += 1;
    }
    j > 0 && j + 1 < bytes.len() && bytes[j] == b'.' && bytes[j + 1] == b' '
}

fn render_single_block_html(text: &str, image_base: Option<&ImageBase>, is_latex: bool) -> String {
    if is_latex {
        let cleaned = clean_latex_inline_text(text);
        let formatted = format_latex_inline_html(&escape_html(&cleaned));
        sanitize_html(&format!("<p>{formatted}</p>"))
    } else {
        render_markdown_with_base(text, image_base).html
    }
}

fn compute_rich_diff_and_highlights(
    old: &str,
    new: &str,
    image_base: Option<&ImageBase>,
    is_latex: bool,
) -> (Vec<RichDiffBlock>, Vec<PreviewHighlight>) {
    let old_blocks = split_document_blocks(old, is_latex);
    let new_blocks = split_document_blocks(new, is_latex);
    let old_texts: Vec<&str> = old_blocks.iter().map(|b| b.text.as_str()).collect();
    let new_texts: Vec<&str> = new_blocks.iter().map(|b| b.text.as_str()).collect();

    let diff = TextDiff::from_slices(&old_texts, &new_texts);
    let mut out = Vec::new();
    let mut highlights = Vec::new();
    let mut next_id = 1usize;
    let mut next_hl_id = 1usize;

    for op in diff.ops() {
        match op {
            similar::DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                for offset in 0..*len {
                    let ob = &old_blocks[*old_index + offset];
                    let nb = &new_blocks[*new_index + offset];
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "unchanged".into(),
                        old_line_start: Some(ob.line_start),
                        old_line_end: Some(ob.line_end),
                        new_line_start: Some(nb.line_start),
                        new_line_end: Some(nb.line_end),
                        section: nb.section.clone().or_else(|| ob.section.clone()),
                        html: render_single_block_html(&nb.text, image_base, is_latex),
                    });
                    next_id += 1;
                }
            }
            similar::DiffOp::Delete {
                old_index, old_len, ..
            } => {
                for offset in 0..*old_len {
                    let ob = &old_blocks[*old_index + offset];
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "removed".into(),
                        old_line_start: Some(ob.line_start),
                        old_line_end: Some(ob.line_end),
                        new_line_start: None,
                        new_line_end: None,
                        section: ob.section.clone(),
                        html: render_single_block_html(&ob.text, image_base, is_latex),
                    });
                    next_id += 1;
                }
            }
            similar::DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for offset in 0..*new_len {
                    let nb = &new_blocks[*new_index + offset];
                    collect_added_block_highlights(nb, is_latex, &mut highlights, &mut next_hl_id);
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "added".into(),
                        old_line_start: None,
                        old_line_end: None,
                        new_line_start: Some(nb.line_start),
                        new_line_end: Some(nb.line_end),
                        section: nb.section.clone(),
                        html: render_single_block_html(&nb.text, image_base, is_latex),
                    });
                    next_id += 1;
                }
            }
            similar::DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let paired = (*old_len).min(*new_len);
                for offset in 0..paired {
                    let ob = &old_blocks[*old_index + offset];
                    let nb = &new_blocks[*new_index + offset];
                    if ob.is_opaque || nb.is_opaque {
                        out.push(RichDiffBlock {
                            id: next_id,
                            status: "removed".into(),
                            old_line_start: Some(ob.line_start),
                            old_line_end: Some(ob.line_end),
                            new_line_start: None,
                            new_line_end: None,
                            section: ob.section.clone(),
                            html: render_single_block_html(&ob.text, image_base, is_latex),
                        });
                        next_id += 1;
                        collect_added_block_highlights(nb, is_latex, &mut highlights, &mut next_hl_id);
                        out.push(RichDiffBlock {
                            id: next_id,
                            status: "added".into(),
                            old_line_start: None,
                            old_line_end: None,
                            new_line_start: Some(nb.line_start),
                            new_line_end: Some(nb.line_end),
                            section: nb.section.clone(),
                            html: render_single_block_html(&nb.text, image_base, is_latex),
                        });
                        next_id += 1;
                    } else {
                        collect_modified_block_highlights(
                            ob,
                            nb,
                            is_latex,
                            &mut highlights,
                            &mut next_hl_id,
                        );
                        let merged_html = render_word_diff_block(&ob.text, &nb.text, is_latex);
                        out.push(RichDiffBlock {
                            id: next_id,
                            status: "modified".into(),
                            old_line_start: Some(ob.line_start),
                            old_line_end: Some(ob.line_end),
                            new_line_start: Some(nb.line_start),
                            new_line_end: Some(nb.line_end),
                            section: nb.section.clone().or_else(|| ob.section.clone()),
                            html: merged_html,
                        });
                        next_id += 1;
                    }
                }
                for offset in paired..*old_len {
                    let ob = &old_blocks[*old_index + offset];
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "removed".into(),
                        old_line_start: Some(ob.line_start),
                        old_line_end: Some(ob.line_end),
                        new_line_start: None,
                        new_line_end: None,
                        section: ob.section.clone(),
                        html: render_single_block_html(&ob.text, image_base, is_latex),
                    });
                    next_id += 1;
                }
                for offset in paired..*new_len {
                    let nb = &new_blocks[*new_index + offset];
                    collect_added_block_highlights(nb, is_latex, &mut highlights, &mut next_hl_id);
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "added".into(),
                        old_line_start: None,
                        old_line_end: None,
                        new_line_start: Some(nb.line_start),
                        new_line_end: Some(nb.line_end),
                        section: nb.section.clone(),
                        html: render_single_block_html(&nb.text, image_base, is_latex),
                    });
                    next_id += 1;
                }
            }
        }
    }

    (out, highlights)
}

fn replace_latex_cmd_balanced(s: &str, cmd: &str, open: &str, close: &str) -> String {
    let mut out = s.to_string();
    let mut search_from = 0;
    while let Some(rel) = out[search_from..].find(cmd) {
        let pos = search_from + rel;
        let content_start = pos + cmd.len();
        let mut depth = 1usize;
        let mut end_pos = None;
        for (i, ch) in out[content_start..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end_pos = Some(content_start + i);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end_pos else {
            break;
        };
        let inner = out[content_start..end].to_string();
        let replacement = format!("{open}{inner}{close}");
        out.replace_range(pos..=end, &replacement);
        search_from = pos + open.len();
    }
    out
}

fn clean_latex_inline_text(s: &str) -> String {
    let mut out = s
        .replace("\\\\", " ")
        .replace("\\%", "%")
        .replace("\\&", "&")
        .replace("\\_", "_")
        .replace("---", "—")
        .replace("--", "–")
        .replace('~', " ")
        .replace("\\S", "§");

    for cmd in ["\\citealt{", "\\citet{", "\\citep{", "\\cite{"] {
        out = replace_latex_cmd_balanced(&out, cmd, "[", "]");
    }
    out = replace_latex_cmd_balanced(&out, "\\eqref{", "(", ")");
    out = replace_latex_cmd_balanced(&out, "\\ref{", "[", "]");
    out
}

/// Convert balanced LaTeX inline markup & `$...$` math into clean HTML after escaping.
fn format_latex_inline_html(escaped_html: &str) -> String {
    let mut s = escaped_html.to_string();
    for (cmd, open, close) in [
        ("\\textbf{", "<strong>", "</strong>"),
        ("\\emph{", "<em>", "</em>"),
        ("\\textit{", "<em>", "</em>"),
        ("\\texttt{", "<code>", "</code>"),
    ] {
        s = replace_latex_cmd_balanced(&s, cmd, open, close);
    }

    // Convert simple inline `$...$` math (not containing HTML tags) into KaTeX spans
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$'
            && (i == 0 || bytes[i - 1] != b'\\')
            && i + 1 < bytes.len()
            && bytes[i + 1] != b'$'
        {
            if let Some(rel_end) = s[i + 1..].find('$') {
                let expr = &s[i + 1..i + 1 + rel_end];
                if !expr.is_empty() && !expr.contains('<') && !expr.contains('\n') {
                    out.push_str(&format!(
                        "<span class=\"math-inline\" data-math=\"{}\"></span>",
                        expr.replace('"', "&quot;")
                    ));
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Coalesce choppy edits separated only by whitespace or non-sentence punctuation
/// so phrase rewrites render as a single `old phrase → new phrase` instead of word-by-word noise.
fn coalesce_semantic_changes<'a>(raw: Vec<(ChangeTag, &'a str)>) -> Vec<(ChangeTag, String)> {
    // Step 1: merge consecutive entries with identical ChangeTag
    let mut ops: Vec<(ChangeTag, String)> = Vec::new();
    for (tag, val) in raw {
        if let Some(last) = ops.last_mut() {
            if last.0 == tag {
                last.1.push_str(val);
                continue;
            }
        }
        ops.push((tag, val.to_string()));
    }

    // Step 2: repeatedly absorb glue-only Equal runs sitting between two edits
    let is_glue_equal = |text: &str| -> bool {
        if text.is_empty() {
            return true;
        }
        // Never merge across sentence boundaries
        if text.contains('.') || text.contains('?') || text.contains('!')
            || text.contains('。') || text.contains('？') || text.contains('！')
        {
            return false;
        }
        // Absorb whitespace-only or short punctuation-only glue (e.g. " ", ", ", "/")
        text.chars()
            .all(|c| c.is_whitespace() || matches!(c, ',' | ';' | ':' | '/' | '-' | '–'))
            && text.chars().count() <= 4
    };

    let mut changed = true;
    while changed {
        changed = false;
        let mut next: Vec<(ChangeTag, String)> = Vec::with_capacity(ops.len());
        let mut i = 0;
        while i < ops.len() {
            if i + 2 < ops.len()
                && ops[i].0 != ChangeTag::Equal
                && ops[i + 1].0 == ChangeTag::Equal
                && ops[i + 2].0 != ChangeTag::Equal
                && is_glue_equal(&ops[i + 1].1)
            {
                // Push ops[i], then duplicate glue into both Delete & Insert so both phrases stay whole
                let glue = ops[i + 1].1.clone();
                next.push(ops[i].clone());
                next.push((ChangeTag::Delete, glue.clone()));
                next.push((ChangeTag::Insert, glue));
                next.push(ops[i + 2].clone());
                i += 3;
                changed = true;
            } else {
                next.push(ops[i].clone());
                i += 1;
            }
        }
        // Re-group adjacent deletes and inserts cleanly
        let mut compacted: Vec<(ChangeTag, String)> = Vec::new();
        let mut del_acc = String::new();
        let mut ins_acc = String::new();
        let flush_pair = |out: &mut Vec<(ChangeTag, String)>, d: &mut String, n: &mut String| {
            if !d.is_empty() {
                out.push((ChangeTag::Delete, std::mem::take(d)));
            }
            if !n.is_empty() {
                out.push((ChangeTag::Insert, std::mem::take(n)));
            }
        };
        for (t, v) in next {
            match t {
                ChangeTag::Equal => {
                    flush_pair(&mut compacted, &mut del_acc, &mut ins_acc);
                    if let Some(last) = compacted.last_mut() {
                        if last.0 == ChangeTag::Equal {
                            last.1.push_str(&v);
                            continue;
                        }
                    }
                    compacted.push((ChangeTag::Equal, v));
                }
                ChangeTag::Delete => del_acc.push_str(&v),
                ChangeTag::Insert => ins_acc.push_str(&v),
            }
        }
        flush_pair(&mut compacted, &mut del_acc, &mut ins_acc);
        ops = compacted;
    }

    ops
}

/// Produce a clean inline Track-Changes HTML diff (`old → new` right inside each sentence)
/// for modified prose, headings, or list items.
fn render_word_diff_block(old: &str, new: &str, is_latex: bool) -> String {
    let (prefix_tag, close_tag, old_raw, new_raw) = if is_latex {
        detect_latex_block_wrapper(old, new)
    } else {
        detect_block_wrapper(old, new)
    };

    let old_owned;
    let new_owned;
    let (old_body, new_body) = if is_latex {
        old_owned = clean_latex_inline_text(old_raw);
        new_owned = clean_latex_inline_text(new_raw);
        (old_owned.as_str(), new_owned.as_str())
    } else {
        (old_raw, new_raw)
    };

    let old_tokens = tokenize_for_diff(old_body);
    let new_tokens = tokenize_for_diff(new_body);
    let diff = TextDiff::from_slices(&old_tokens, &new_tokens);

    let mut inner = String::new();
    let mut del_buf = String::new();
    let mut ins_buf = String::new();

    let flush = |out: &mut String, del: &mut String, ins: &mut String| {
        if del.is_empty() && ins.is_empty() {
            return;
        }
        let del_has_lead = del.starts_with(char::is_whitespace);
        let ins_has_lead = ins.starts_with(char::is_whitespace);
        let del_has_trail = del.ends_with(char::is_whitespace);
        let ins_has_trail = ins.ends_with(char::is_whitespace);
        let del_trim = del.trim();
        let ins_trim = ins.trim();

        if del_trim.is_empty() && ins_trim.is_empty() {
            if !out.ends_with(' ') && (ins_has_lead || ins_has_trail) {
                out.push(' ');
            }
            del.clear();
            ins.clear();
            return;
        }

        if (del_has_lead || ins_has_lead) && !out.is_empty() && !out.ends_with(' ') {
            out.push(' ');
        }
        if !del_trim.is_empty() {
            out.push_str(&format!(
                "<del class=\"md-del\">{}</del>",
                escape_html(del_trim)
            ));
        }
        if !del_trim.is_empty() && !ins_trim.is_empty() {
            out.push_str("<span class=\"diff-arrow\">→</span>");
        }
        if !ins_trim.is_empty() {
            out.push_str(&format!(
                "<ins class=\"md-ins\">{}</ins>",
                escape_html(ins_trim)
            ));
        }
        if del_has_trail || ins_has_trail {
            out.push(' ');
        }
        del.clear();
        ins.clear();
    };

    let raw_changes: Vec<(ChangeTag, &str)> = diff
        .iter_all_changes()
        .map(|c| (c.tag(), c.value()))
        .collect();
    let coalesced = coalesce_semantic_changes(raw_changes);

    for (tag, value) in coalesced {
        match tag {
            ChangeTag::Equal => {
                flush(&mut inner, &mut del_buf, &mut ins_buf);
                if value == " " && inner.ends_with(' ') {
                    continue;
                }
                inner.push_str(&escape_html(&value));
            }
            ChangeTag::Delete => del_buf.push_str(&value),
            ChangeTag::Insert => ins_buf.push_str(&value),
        }
    }
    flush(&mut inner, &mut del_buf, &mut ins_buf);

    let formatted = if is_latex {
        format_latex_inline_html(&inner)
    } else {
        inner
    };
    let with_sentences = wrap_sentences_in_diff_html(&formatted);

    sanitize_html(&format!("{prefix_tag}{with_sentences}{close_tag}"))
}

/// Wrap each sentence inside a modified block in `<span class="diff-sent is-changed|is-unchanged">`
/// so users can visually focus on modified sentences or toggle "changed sentences only".
fn wrap_sentences_in_diff_html(html: &str) -> String {
    let mut sentences: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_tag = false;
    let mut tag_depth_del_ins = 0usize;
    let bytes = html.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let ch = html[i..].chars().next().unwrap();
        let next_i = i + ch.len_utf8();

        if ch == '<' {
            in_tag = true;
            if html[i..].starts_with("<del") || html[i..].starts_with("<ins") {
                tag_depth_del_ins += 1;
            } else if html[i..].starts_with("</del") || html[i..].starts_with("</ins") {
                tag_depth_del_ins = tag_depth_del_ins.saturating_sub(1);
            }
            cur.push(ch);
            i = next_i;
            continue;
        }
        if ch == '>' {
            in_tag = false;
            cur.push(ch);
            i = next_i;
            continue;
        }

        cur.push(ch);

        if !in_tag && tag_depth_del_ins == 0 {
            let is_cjk_end = matches!(ch, '。' | '？' | '！');
            let is_latin_end = matches!(ch, '.' | '?' | '!')
                && next_i < bytes.len()
                && bytes[next_i].is_ascii_whitespace()
                && !is_non_sentence_period(&cur);

            if is_cjk_end || is_latin_end {
                // Consume trailing space(s) cleanly into this sentence chunk
                let mut j = next_i;
                while j < bytes.len() && bytes[j] == b' ' {
                    cur.push(' ');
                    j += 1;
                }
                sentences.push(std::mem::take(&mut cur));
                i = j;
                continue;
            }
        }
        i = next_i;
    }

    if !cur.trim().is_empty() {
        sentences.push(cur);
    }

    // Only apply sentence wrappers when there are at least 2 sentences in the block
    if sentences.len() <= 1 {
        return html.to_string();
    }

    let mut out = String::with_capacity(html.len() + sentences.len() * 44);
    for sent in sentences {
        let changed = sent.contains("<del ") || sent.contains("<ins ");
        let cls = if changed {
            "diff-sent is-changed"
        } else {
            "diff-sent is-unchanged"
        };
        out.push_str(&format!("<span class=\"{cls}\">{sent}</span>"));
    }
    out
}

fn is_non_sentence_period(prefix: &str) -> bool {
    let trimmed = prefix.trim_end();
    for abbr in [
        "e.g.", "i.e.", "et al.", "vs.", "Fig.", "Figs.", "Sec.", "Eq.", "Tab.", "No.", "Dr.",
        "Prof.", "etc.",
    ] {
        if trimmed.ends_with(abbr) {
            return true;
        }
    }
    // Single uppercase initial or number like `1.` / `2.1.`
    let without_dot = trimmed.strip_suffix('.').unwrap_or(trimmed);
    if let Some(last_word) = without_dot.split_whitespace().last() {
        if last_word.len() == 1 && last_word.chars().all(|c| c.is_ascii_alphabetic()) {
            return true;
        }
        if last_word.chars().all(|c| c.is_ascii_digit() || c == '.') {
            return true;
        }
    }
    false
}

fn detect_latex_block_wrapper<'a>(
    old: &'a str,
    new: &'a str,
) -> (&'static str, &'static str, &'a str, &'a str) {
    let nt = new.trim();
    let ot = old.trim();
    if nt.starts_with("\\caption{") && nt.ends_with('}') && ot.starts_with("\\caption{") && ot.ends_with('}') {
        return (
            "<p class=\"diff-caption\"><span class=\"pill diff-caption-badge\">图注</span> ",
            "</p>",
            &ot["\\caption{".len()..ot.len() - 1],
            &nt["\\caption{".len()..nt.len() - 1],
        );
    }
    if nt.starts_with("\\item") {
        return (
            "<ul class=\"diff-list\"><li>",
            "</li></ul>",
            ot.strip_prefix("\\item").unwrap_or(ot).trim_start(),
            nt.strip_prefix("\\item").unwrap_or(nt).trim_start(),
        );
    }
    ("<p>", "</p>", old, new)
}

fn detect_block_wrapper<'a>(
    old: &'a str,
    new: &'a str,
) -> (&'static str, &'static str, &'a str, &'a str) {
    let nt = new.trim_start();
    let ot = old.trim_start();
    if nt.starts_with("### ") {
        return (
            "<h3>",
            "</h3>",
            ot.trim_start_matches('#').trim_start(),
            nt.trim_start_matches('#').trim_start(),
        );
    }
    if nt.starts_with("## ") {
        return (
            "<h2>",
            "</h2>",
            ot.trim_start_matches('#').trim_start(),
            nt.trim_start_matches('#').trim_start(),
        );
    }
    if nt.starts_with("# ") {
        return (
            "<h1>",
            "</h1>",
            ot.trim_start_matches('#').trim_start(),
            nt.trim_start_matches('#').trim_start(),
        );
    }
    if nt.starts_with("> ") {
        return (
            "<blockquote><p>",
            "</p></blockquote>",
            ot.trim_start_matches('>').trim_start(),
            nt.trim_start_matches('>').trim_start(),
        );
    }
    if is_list_item(nt) {
        return (
            "<ul class=\"diff-list\"><li>",
            "</li></ul>",
            strip_list_marker(ot),
            strip_list_marker(nt),
        );
    }
    ("<p>", "</p>", old, new)
}

fn strip_list_marker(s: &str) -> &str {
    if let Some(rest) = s
        .strip_prefix("- ")
        .or_else(|| s.strip_prefix("* "))
        .or_else(|| s.strip_prefix("+ "))
    {
        return rest;
    }
    if let Some(dot) = s.find(". ") {
        if s[..dot].bytes().all(|b| b.is_ascii_digit()) {
            return &s[dot + 2..];
        }
    }
    s
}

/// Tokenize text so inline `$...$` math stays atomic, Latin words stay grouped,
/// and CJK characters diff individually.
fn tokenize_for_diff(s: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut start: Option<usize> = None;
    let mut in_word = false;
    let bytes = s.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        // Keep simple inline `$...$` math expressions as a single atomic token
        if bytes[i] == b'$'
            && (i == 0 || bytes[i - 1] != b'\\')
            && i + 1 < bytes.len()
            && bytes[i + 1] != b'$'
        {
            if let Some(rel_end) = s[i + 1..].find('$') {
                let expr = &s[i + 1..i + 1 + rel_end];
                if !expr.is_empty() && !expr.contains('\n') && rel_end <= 64 {
                    if let Some(st) = start.take() {
                        tokens.push(&s[st..i]);
                    }
                    in_word = false;
                    let end = i + rel_end + 2;
                    tokens.push(&s[i..end]);
                    i = end;
                    continue;
                }
            }
        }

        let ch = s[i..].chars().next().unwrap();
        let next_i = i + ch.len_utf8();
        let is_cjk = ('\u{4e00}'..='\u{9fff}').contains(&ch)
            || ('\u{3000}'..='\u{303f}').contains(&ch)
            || ('\u{ff00}'..='\u{ffef}').contains(&ch);
        let is_ascii_word = ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '\'';

        if is_cjk {
            if let Some(st) = start.take() {
                tokens.push(&s[st..i]);
            }
            in_word = false;
            tokens.push(&s[i..next_i]);
        } else if is_ascii_word {
            if !in_word {
                if let Some(st) = start.take() {
                    tokens.push(&s[st..i]);
                }
                start = Some(i);
                in_word = true;
            }
        } else {
            if let Some(st) = start.take() {
                tokens.push(&s[st..i]);
            }
            in_word = false;
            tokens.push(&s[i..next_i]);
        }
        i = next_i;
    }
    if let Some(st) = start {
        tokens.push(&s[st..]);
    }
    tokens
}

const DYNAMIC_MARK: char = '\u{001F}';

#[derive(Debug, Clone)]
struct PreparedSentence {
    compare_key: String,
    sentinel_text: String,
    display_text: String,
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_latex_line_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for (idx, line) in s.lines().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let bytes = line.as_bytes();
        let mut cut = line.len();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && (i == 0 || bytes[i - 1] != b'\\') {
                cut = i;
                break;
            }
            i += 1;
        }
        out.push_str(&line[..cut]);
    }
    out
}

fn extract_prose_from_block(block: &DocBlock, is_latex: bool) -> Option<String> {
    if block.is_opaque {
        return None;
    }
    let trimmed = block.text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_latex {
        let no_comments = strip_latex_line_comments(trimmed);
        let t = no_comments.trim();
        if t.is_empty() {
            return None;
        }
        if t.starts_with("\\caption") {
            return extract_latex_brace_arg(t, "\\caption");
        }
        if t.starts_with("\\title") {
            return extract_latex_brace_arg(t, "\\title").map(|s| s.replace("\\\\", " "));
        }
        for cmd in [
            "\\section*",
            "\\section",
            "\\subsection*",
            "\\subsection",
            "\\subsubsection*",
            "\\subsubsection",
            "\\paragraph*",
            "\\paragraph",
        ] {
            if t.starts_with(cmd) {
                return extract_latex_brace_arg(t, cmd);
            }
        }
        if t.starts_with("\\item") {
            let rest = t.strip_prefix("\\item").unwrap_or(t).trim_start();
            return (!rest.is_empty()).then(|| rest.to_string());
        }
        if is_latex_structural_line(t)
            || t.starts_with("\\vspace")
            || t.starts_with("\\hspace")
            || t.starts_with("\\setlength")
            || t.starts_with("\\newcommand")
            || t.starts_with("\\renewcommand")
        {
            return None;
        }
        Some(t.to_string())
    } else {
        let t = trimmed;
        if t.starts_with("![") && t.ends_with(')') && !t.contains('\n') {
            return None;
        }
        let body = if t.starts_with('#') {
            t.trim_start_matches('#').trim_start()
        } else if t.starts_with("> ") {
            t.trim_start_matches('>').trim_start()
        } else if is_list_item(t) {
            strip_list_marker(t)
        } else {
            t
        };
        let cleaned = body.trim();
        (!cleaned.is_empty()).then(|| cleaned.to_string())
    }
}

/// Replace `\cmd[opt1][opt2]{...}` with `replacement` (balanced braces).
fn replace_latex_cmd_with_opt_args(s: &str, cmd_name: &str, replacement: &str) -> String {
    let mut out = s.to_string();
    let needle = format!("\\{cmd_name}");
    let mut search_from = 0;

    while let Some(rel) = out[search_from..].find(&needle) {
        let pos = search_from + rel;
        let mut cursor = pos + needle.len();
        let bytes = out.as_bytes();
        // Ensure exact command name boundary (not a prefix of a longer command like \ref vs \refstepcounter)
        if cursor < bytes.len() && bytes[cursor].is_ascii_alphabetic() {
            search_from = cursor;
            continue;
        }
        // Skip optional `*`
        if cursor < bytes.len() && bytes[cursor] == b'*' {
            cursor += 1;
        }
        // Skip zero or more optional `[...]` arguments
        loop {
            while cursor < out.len() && out.as_bytes()[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            if cursor < out.len() && out.as_bytes()[cursor] == b'[' {
                let mut depth = 1usize;
                cursor += 1;
                while cursor < out.len() && depth > 0 {
                    let b = out.as_bytes()[cursor];
                    if b == b'[' {
                        depth += 1;
                    } else if b == b']' {
                        depth -= 1;
                    }
                    cursor += 1;
                }
            } else {
                break;
            }
        }
        while cursor < out.len() && out.as_bytes()[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= out.len() || out.as_bytes()[cursor] != b'{' {
            search_from = pos + needle.len();
            continue;
        }
        let mut depth = 1usize;
        cursor += 1;
        let mut end_pos = None;
        for (i, ch) in out[cursor..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end_pos = Some(cursor + i);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end_pos else {
            break;
        };
        out.replace_range(pos..=end, replacement);
        search_from = pos + replacement.len();
    }
    out
}

fn replace_inline_math_with_sentinel(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$'
            && (i == 0 || bytes[i - 1] != b'\\')
            && i + 1 < bytes.len()
            && bytes[i + 1] != b'$'
        {
            if let Some(rel_end) = s[i + 1..].find('$') {
                let expr = &s[i + 1..i + 1 + rel_end];
                if !expr.is_empty() && !expr.contains('\n') {
                    out.push(DYNAMIC_MARK);
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            if let Some(rel_end) = s[i + 2..].find("\\)") {
                out.push(DYNAMIC_MARK);
                i += rel_end + 4;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn unwrap_markdown_links(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            if let Some(close_br) = s[i + 1..].find(']') {
                let after_br = i + 1 + close_br + 1;
                if after_br < bytes.len() && bytes[after_br] == b'(' {
                    if let Some(close_par) = s[after_br + 1..].find(')') {
                        out.push_str(&s[i + 1..i + 1 + close_br]);
                        i = after_br + 1 + close_par + 1;
                        continue;
                    }
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn unwrap_formatting_for_split(s: &str, is_latex: bool) -> String {
    if is_latex {
        let mut out = s.to_string();
        for cmd in [
            "\\textbf{",
            "\\emph{",
            "\\textit{",
            "\\texttt{",
            "\\textsc{",
            "\\underline{",
            "\\textrm{",
            "\\textsf{",
            "\\mbox{",
        ] {
            out = replace_latex_cmd_balanced(&out, cmd, "", "");
        }
        collapse_ws(&out)
    } else {
        let unlinked = unwrap_markdown_links(s);
        let stripped = unlinked
            .replace("**", "")
            .replace("__", "")
            .replace("~~", "")
            .replace('`', "");
        collapse_ws(&stripped)
    }
}

/// Replace remaining custom LaTeX macros (e.g. `\model{}`, `\allfull{}`) with `DYNAMIC_MARK`
/// so anchor matching bridges their expanded PDF text cleanly, while unwrapping single-argument
/// inline styling macros (e.g. `\code{B15}` -> `B15`).
fn replace_unknown_latex_macros_with_sentinel(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_alphabetic() {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'*' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'{' {
                let mut depth = 1usize;
                let mut k = j + 1;
                let mut end_pos = None;
                while k < bytes.len() {
                    match bytes[k] {
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                end_pos = Some(k);
                                break;
                            }
                        }
                        _ => {}
                    }
                    k += 1;
                }
                if let Some(end) = end_pos {
                    let inner = s[j + 1..end].trim();
                    if inner.is_empty() {
                        // Zero-argument custom macro like `\model{}` or `\allfull{}`
                        out.push(DYNAMIC_MARK);
                    } else {
                        // Custom inline wrapper macro like `\code{B15}` -> keep inner text
                        out.push_str(&replace_unknown_latex_macros_with_sentinel(inner));
                    }
                    i = end + 1;
                    continue;
                }
            }
            // Bare zero-argument macro like `\model ` or `\eg`
            out.push(DYNAMIC_MARK);
            i = j;
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn to_sentinel_text(sentence: &str, is_latex: bool) -> String {
    if is_latex {
        let mut s = sentence.to_string();
        for cmd in [
            "citealt",
            "citealp",
            "citeauthor",
            "citeyear",
            "citep",
            "citet",
            "cite",
            "autoref",
            "pageref",
            "eqref",
            "Cref",
            "cref",
            "ref",
            "footnote",
        ] {
            s = replace_latex_cmd_with_opt_args(&s, cmd, &DYNAMIC_MARK.to_string());
        }
        s = replace_inline_math_with_sentinel(&s);
        s = s
            .replace("\\\\", " ")
            .replace("\\%", "%")
            .replace("\\&", "&")
            .replace("\\_", "_")
            .replace("\\#", "#")
            .replace("\\$", "$")
            .replace("\\,", " ")
            .replace("\\;", " ")
            .replace("\\!", "")
            .replace("\\xspace", "")
            .replace("\\LaTeX", "LaTeX")
            .replace("\\TeX", "TeX")
            .replace("\\S", "§")
            .replace("---", "—")
            .replace("--", "–")
            .replace("``", "\"")
            .replace("''", "\"")
            .replace('~', " ");
        s = replace_unknown_latex_macros_with_sentinel(&s);
        collapse_ws(&s)
    } else {
        let mut s = replace_inline_math_with_sentinel(sentence);
        s = s.replace('*', "");
        collapse_ws(&s)
    }
}

fn split_raw_sentences(unwrapped: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let bytes = unwrapped.as_bytes();
    let mut i = 0;
    let mut brace_depth = 0usize;
    let mut in_math = false;

    while i < bytes.len() {
        let ch = unwrapped[i..].chars().next().unwrap();
        let next_i = i + ch.len_utf8();

        if ch == '$' && (i == 0 || bytes[i - 1] != b'\\') {
            in_math = !in_math;
            cur.push(ch);
            i = next_i;
            continue;
        }
        if !in_math {
            if ch == '{' && (i == 0 || bytes[i - 1] != b'\\') {
                brace_depth += 1;
            } else if ch == '}' && (i == 0 || bytes[i - 1] != b'\\') {
                brace_depth = brace_depth.saturating_sub(1);
            }
        }

        cur.push(ch);

        if !in_math && brace_depth == 0 {
            let is_cjk_end = matches!(ch, '。' | '？' | '！');
            let is_latin_end = matches!(ch, '.' | '?' | '!')
                && (next_i >= bytes.len() || bytes[next_i].is_ascii_whitespace())
                && !is_non_sentence_period(&cur);

            if is_cjk_end || is_latin_end {
                let trimmed = cur.trim().to_string();
                if !trimmed.is_empty() {
                    out.push(trimmed);
                }
                cur.clear();
                let mut j = next_i;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        i = next_i;
    }

    let tail = cur.trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

fn prepare_block_sentences(block: &DocBlock, is_latex: bool) -> Vec<PreparedSentence> {
    let Some(prose) = extract_prose_from_block(block, is_latex) else {
        return Vec::new();
    };
    let unwrapped = unwrap_formatting_for_split(&prose, is_latex);
    split_raw_sentences(&unwrapped)
        .into_iter()
        .map(|raw_sent| {
            let sentinel = to_sentinel_text(&raw_sent, is_latex);
            let display = if is_latex {
                collapse_ws(&clean_latex_inline_text(&raw_sent))
            } else {
                collapse_ws(&raw_sent)
            };
            PreparedSentence {
                compare_key: collapse_ws(&raw_sent),
                sentinel_text: sentinel,
                display_text: display,
            }
        })
        .collect()
}

fn sentence_word_set(s: &str) -> std::collections::HashSet<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
        .map(|w| w.to_lowercase())
        .collect()
}

fn sentence_similarity(a: &str, b: &str) -> f64 {
    let sa = sentence_word_set(a);
    let sb = sentence_word_set(b);
    if sa.is_empty() || sb.is_empty() {
        return 0.0;
    }
    let inter = sa.intersection(&sb).count() as f64;
    let denom = sa.len().min(sb.len()) as f64;
    inter / denom
}

fn build_preview_highlight(
    id: usize,
    kind: &str,
    block: &DocBlock,
    sentences: &[PreparedSentence],
    idx: usize,
) -> Option<PreviewHighlight> {
    let sent = &sentences[idx];
    let sentinel = sent.sentinel_text.trim();
    if sentinel.is_empty() {
        return None;
    }

    let raw_parts: Vec<&str> = sentinel.split(DYNAMIC_MARK).collect();
    let has_dynamic = raw_parts.len() > 1;
    let first_alnum_count = raw_parts
        .first()
        .map(|p| p.chars().filter(|c| c.is_alphanumeric()).count())
        .unwrap_or(0);
    let last_alnum_count = raw_parts
        .last()
        .map(|p| p.chars().filter(|c| c.is_alphanumeric()).count())
        .unwrap_or(0);

    let starts_with_dynamic = has_dynamic && first_alnum_count < 2;
    let ends_with_dynamic = has_dynamic && last_alnum_count < 2;

    let anchors: Vec<String> = raw_parts
        .into_iter()
        .map(|p| p.trim())
        .filter(|p| p.chars().filter(|c| c.is_alphanumeric()).count() >= 2)
        .map(|p| p.to_string())
        .collect();

    if anchors.is_empty() {
        return None;
    }

    let strip_sentinels = |s: &str| collapse_ws(&s.replace(DYNAMIC_MARK, " "));
    let context_before = if idx > 0 {
        let prev = strip_sentinels(&sentences[idx - 1].sentinel_text);
        let chars: Vec<char> = prev.chars().collect();
        let take = chars.len().min(42);
        let slice: String = chars[chars.len() - take..].iter().collect();
        (!slice.trim().is_empty()).then(|| slice.trim().to_string())
    } else {
        None
    };
    let context_after = if idx + 1 < sentences.len() {
        let next = strip_sentinels(&sentences[idx + 1].sentinel_text);
        let slice: String = next.chars().take(42).collect();
        (!slice.trim().is_empty()).then(|| slice.trim().to_string())
    } else {
        None
    };

    Some(PreviewHighlight {
        id,
        kind: kind.to_string(),
        new_line_start: block.line_start,
        new_line_end: block.line_end,
        section: block.section.clone(),
        text: sent.display_text.clone(),
        anchors,
        starts_with_dynamic,
        ends_with_dynamic,
        context_before,
        context_after,
        is_figure: false,
        asset_path: None,
    })
}

fn collect_added_block_highlights(
    nb: &DocBlock,
    is_latex: bool,
    out: &mut Vec<PreviewHighlight>,
    next_id: &mut usize,
) {
    let sents = prepare_block_sentences(nb, is_latex);
    for idx in 0..sents.len() {
        if let Some(hl) = build_preview_highlight(*next_id, "added", nb, &sents, idx) {
            out.push(hl);
            *next_id += 1;
        }
    }
}

fn collect_modified_block_highlights(
    ob: &DocBlock,
    nb: &DocBlock,
    is_latex: bool,
    out: &mut Vec<PreviewHighlight>,
    next_id: &mut usize,
) {
    let old_sents = prepare_block_sentences(ob, is_latex);
    let new_sents = prepare_block_sentences(nb, is_latex);
    if new_sents.is_empty() {
        return;
    }
    let old_keys: Vec<&str> = old_sents.iter().map(|s| s.compare_key.as_str()).collect();
    let new_keys: Vec<&str> = new_sents.iter().map(|s| s.compare_key.as_str()).collect();
    let diff = TextDiff::from_slices(&old_keys, &new_keys);

    for op in diff.ops() {
        match op {
            similar::DiffOp::Equal { .. } | similar::DiffOp::Delete { .. } => {}
            similar::DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for offset in 0..*new_len {
                    let idx = *new_index + offset;
                    if let Some(hl) = build_preview_highlight(*next_id, "added", nb, &new_sents, idx)
                    {
                        out.push(hl);
                        *next_id += 1;
                    }
                }
            }
            similar::DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                for offset in 0..*new_len {
                    let idx = *new_index + offset;
                    let new_key = &new_sents[idx].compare_key;
                    let max_sim = (0..*old_len)
                        .map(|oi| sentence_similarity(&old_sents[*old_index + oi].compare_key, new_key))
                        .fold(0.0_f64, f64::max);
                    // When replacing 1-to-1 (e.g. concise rewrite of a single sentence), treat as "modified";
                    // when extra new sentences are inserted with low lexical overlap, mark as "added".
                    let kind = if (*old_len == 1 && *new_len == 1) || max_sim >= 0.22 {
                        "modified"
                    } else {
                        "added"
                    };
                    if let Some(hl) = build_preview_highlight(*next_id, kind, nb, &new_sents, idx) {
                        out.push(hl);
                        *next_id += 1;
                    }
                }
            }
        }
    }
}

pub struct ChangedAssetContext<'a> {
    pub doc_path: &'a str,
    pub changed_assets: &'a HashMap<String, String>, // repo path -> "added" | "modified"
    pub owner: &'a str,
    pub repo: &'a str,
    pub base_ref: &'a str,
    pub head_ref: &'a str,
}

fn is_previewable_image_asset(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn build_raw_asset_url(owner: &str, repo: &str, asset_path: &str, git_ref: &str) -> String {
    let encoded_path = asset_path
        .trim_start_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| urlencoding::encode(s).into_owned())
        .collect::<Vec<_>>()
        .join("/");
    format!(
        "/api/repos/{}/{}/raw/{}?ref={}",
        urlencoding::encode(owner),
        urlencoding::encode(repo),
        encoded_path,
        urlencoding::encode(git_ref)
    )
}

fn normalize_relative_repo_path(doc_path: &str, raw_target: &str) -> Option<String> {
    let trimmed = raw_target
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '<' | '>'));
    if trimmed.is_empty()
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("data:")
        || trimmed.starts_with('#')
    {
        return None;
    }
    // Strip optional query / fragment
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let clean = without_frag.split('?').next().unwrap_or(without_frag).trim();
    if clean.is_empty() {
        return None;
    }
    let mut parts: Vec<&str> = if clean.starts_with('/') {
        Vec::new()
    } else {
        let dir = doc_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        if dir.is_empty() {
            Vec::new()
        } else {
            dir.split('/').filter(|s| !s.is_empty()).collect()
        }
    };
    for seg in clean.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn parse_balanced_latex_arg(s: &str, start_after_cmd: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    let mut cursor = start_after_cmd;
    if cursor < bytes.len() && bytes[cursor] == b'*' {
        cursor += 1;
    }
    // Skip zero or more optional `[...]` arguments
    loop {
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor < bytes.len() && bytes[cursor] == b'[' {
            let mut depth = 1usize;
            cursor += 1;
            while cursor < bytes.len() && depth > 0 {
                if bytes[cursor] == b'\\' && cursor + 1 < bytes.len() {
                    cursor += 2;
                    continue;
                }
                if bytes[cursor] == b'[' {
                    depth += 1;
                } else if bytes[cursor] == b']' {
                    depth -= 1;
                }
                cursor += 1;
            }
        } else {
            break;
        }
    }
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    if cursor >= bytes.len() || bytes[cursor] != b'{' {
        return None;
    }
    let content_start = cursor + 1;
    let mut depth = 1usize;
    cursor += 1;
    while cursor < bytes.len() {
        if bytes[cursor] == b'\\' && cursor + 1 < bytes.len() {
            cursor += 2;
            continue;
        }
        if bytes[cursor] == b'{' {
            depth += 1;
        } else if bytes[cursor] == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some((s[content_start..cursor].to_string(), cursor + 1));
            }
        }
        cursor += 1;
    }
    None
}

fn extract_latex_graphics_paths(src: &str) -> Vec<String> {
    let mut dirs = Vec::new();
    let stripped = strip_latex_line_comments(src);
    let mut search = 0usize;
    while let Some(rel) = stripped[search..].find("\\graphicspath") {
        let pos = search + rel + "\\graphicspath".len();
        if let Some((outer, next_off)) = parse_balanced_latex_arg(&stripped, pos) {
            let mut inner_cur = 0usize;
            while inner_cur < outer.len() {
                if let Some(open) = outer[inner_cur..].find('{') {
                    let abs = inner_cur + open;
                    if let Some((dir, end)) = parse_balanced_latex_arg(&outer, abs) {
                        let d = dir.trim().to_string();
                        if !d.is_empty() && !dirs.contains(&d) {
                            dirs.push(d);
                        }
                        inner_cur = end;
                        continue;
                    }
                }
                break;
            }
            search = next_off;
        } else {
            break;
        }
    }
    dirs
}

fn resolve_changed_asset(
    doc_path: &str,
    raw_target: &str,
    graphics_paths: &[String],
    changed_assets: &HashMap<String, String>,
) -> Option<(String, String)> {
    let mut prefixes: Vec<&str> = vec![""];
    for gp in graphics_paths {
        prefixes.push(gp.as_str());
    }
    for prefix in prefixes {
        let combined = if prefix.is_empty() {
            raw_target.trim().to_string()
        } else if prefix.ends_with('/') {
            format!("{prefix}{}", raw_target.trim().trim_start_matches('/'))
        } else {
            format!("{prefix}/{}", raw_target.trim().trim_start_matches('/'))
        };
        let Some(norm) = normalize_relative_repo_path(doc_path, &combined) else {
            continue;
        };
        if let Some(status) = changed_assets.get(&norm) {
            return Some((norm, status.clone()));
        }
        // Handle extensionless \includegraphics{../figures/fig1}
        let has_known_ext = [
            ".png", ".pdf", ".jpg", ".jpeg", ".svg", ".eps", ".webp", ".gif", ".bmp",
        ]
        .iter()
        .any(|ext| norm.to_ascii_lowercase().ends_with(ext));
        if !has_known_ext {
            for ext in [".png", ".pdf", ".jpg", ".jpeg", ".svg", ".eps", ".webp", ".gif"] {
                let cand = format!("{norm}{ext}");
                if let Some(status) = changed_assets.get(&cand) {
                    return Some((cand, status.clone()));
                }
            }
        }
    }
    None
}

fn resolve_any_asset_path(
    doc_path: &str,
    raw_target: &str,
    graphics_paths: &[String],
) -> Option<String> {
    if let Some(norm) = normalize_relative_repo_path(doc_path, raw_target) {
        if graphics_paths.is_empty() || raw_target.contains('/') {
            return Some(norm);
        }
    }
    for gp in graphics_paths {
        let combined = if gp.ends_with('/') {
            format!("{gp}{}", raw_target.trim().trim_start_matches('/'))
        } else {
            format!("{gp}/{}", raw_target.trim().trim_start_matches('/'))
        };
        if let Some(norm) = normalize_relative_repo_path(doc_path, &combined) {
            return Some(norm);
        }
    }
    normalize_relative_repo_path(doc_path, raw_target)
}

fn collect_inserted_new_lines(diff: &DiffResult) -> HashSet<usize> {
    let mut set = HashSet::new();
    for hunk in &diff.hunks {
        for line in &hunk.lines {
            if line.kind == "insert" {
                if let Some(ln) = line.new_line {
                    set.insert(ln);
                }
            }
        }
    }
    set
}

fn build_figure_rich_diff_html(
    assets: &[(String, String)],
    caption_display: Option<&str>,
    ctx: &ChangedAssetContext<'_>,
) -> String {
    let mut html = String::new();
    html.push_str("<div class=\"figure-diff-block\">");

    if let Some(cap) = caption_display {
        let clean = cap.trim();
        if !clean.is_empty() {
            html.push_str(&format!(
                "<p class=\"figure-diff-caption\"><span class=\"pill pill-figure\">图表更新</span> {}</p>",
                escape_html(clean)
            ));
        }
    }

    for (asset_path, status) in assets {
        let filename = asset_path.rsplit('/').next().unwrap_or(asset_path.as_str());
        let is_added = status == "added";
        html.push_str("<div class=\"figure-diff-item\">");
        html.push_str(&format!(
            "<div class=\"figure-diff-file\"><span class=\"pill {}\">{}</span> <code>{}</code></div>",
            if is_added { "pill-add" } else { "pill-figure" },
            if is_added { "新增图片" } else { "图片已更新" },
            escape_html(filename)
        ));

        if is_previewable_image_asset(asset_path) {
            let new_url = build_raw_asset_url(ctx.owner, ctx.repo, asset_path, ctx.head_ref);
            if is_added {
                html.push_str("<div class=\"figure-diff-grid is-single\">");
                html.push_str(&format!(
                    "<div class=\"figure-diff-card is-new\"><div class=\"figure-diff-card-hd\"><span class=\"pill pill-add\">修改后 (PR HEAD)</span></div><div class=\"figure-diff-stage\"><img src=\"{}\" alt=\"{}\" /></div></div>",
                    escape_attr(&new_url),
                    escape_attr(filename)
                ));
                html.push_str("</div>");
            } else {
                let old_url = build_raw_asset_url(ctx.owner, ctx.repo, asset_path, ctx.base_ref);
                html.push_str("<div class=\"figure-diff-grid\">");
                html.push_str(&format!(
                    "<div class=\"figure-diff-card is-old\"><div class=\"figure-diff-card-hd\"><span class=\"pill pill-del\">修改前 (Base)</span></div><div class=\"figure-diff-stage\"><img src=\"{}\" alt=\"{} (before)\" /></div></div>",
                    escape_attr(&old_url),
                    escape_attr(filename)
                ));
                html.push_str(&format!(
                    "<div class=\"figure-diff-card is-new\"><div class=\"figure-diff-card-hd\"><span class=\"pill pill-add\">修改后 (PR HEAD)</span></div><div class=\"figure-diff-stage\"><img src=\"{}\" alt=\"{} (after)\" /></div></div>",
                    escape_attr(&new_url),
                    escape_attr(filename)
                ));
                html.push_str("</div>");
            }
        }
        html.push_str("</div>");
    }

    html.push_str("</div>");
    sanitize_html(&html)
}

fn find_latex_figure_env_end(trimmed: &str) -> Option<&'static str> {
    for (begin, end) in [
        ("\\begin{figure*}", "\\end{figure*}"),
        ("\\begin{figure}", "\\end{figure}"),
        ("\\begin{wrapfigure}", "\\end{wrapfigure}"),
        ("\\begin{SCfigure*}", "\\end{SCfigure*}"),
        ("\\begin{SCfigure}", "\\end{SCfigure}"),
    ] {
        if trimmed.starts_with(begin) {
            return Some(end);
        }
    }
    None
}

fn extract_includegraphics_in_slice(chunk: &str, start_line: usize) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    let stripped = strip_latex_line_comments(chunk);
    let mut search = 0usize;
    while let Some(rel) = stripped[search..].find("\\includegraphics") {
        let pos = search + rel;
        let after = pos + "\\includegraphics".len();
        if stripped
            .as_bytes()
            .get(after)
            .map(|b| b.is_ascii_alphabetic())
            .unwrap_or(false)
        {
            search = after;
            continue;
        }
        if let Some((target, next_off)) = parse_balanced_latex_arg(&stripped, after) {
            let line_offset = stripped[..pos].bytes().filter(|&b| b == b'\n').count();
            let clean = target.trim().to_string();
            if !clean.is_empty() {
                found.push((start_line + line_offset, clean));
            }
            search = next_off;
        } else {
            search = after;
        }
    }
    found
}

fn extract_caption_in_slice(chunk: &str, start_line: usize) -> Option<(usize, usize, String)> {
    let stripped = strip_latex_line_comments(chunk);
    let mut search = 0usize;
    while let Some(rel) = stripped[search..].find("\\caption") {
        let pos = search + rel;
        let after = pos + "\\caption".len();
        if stripped
            .as_bytes()
            .get(after)
            .map(|b| b.is_ascii_alphabetic())
            .unwrap_or(false)
        {
            search = after;
            continue;
        }
        if let Some((body, end_off)) = parse_balanced_latex_arg(&stripped, after) {
            let ls = start_line + stripped[..pos].bytes().filter(|&b| b == b'\n').count();
            let le = start_line + stripped[..end_off].bytes().filter(|&b| b == b'\n').count();
            return Some((ls, le, body));
        }
        search = after;
    }
    None
}

fn insert_rich_block_sorted(blocks: &mut Vec<RichDiffBlock>, new_block: RichDiffBlock) {
    let target_line = new_block.new_line_start.unwrap_or(usize::MAX);
    let pos = blocks
        .iter()
        .position(|b| b.new_line_start.map(|l| l >= target_line).unwrap_or(false))
        .unwrap_or(blocks.len());
    blocks.insert(pos, new_block);
}

fn renumber_ids(diff: &mut DiffResult) {
    for (idx, b) in diff.rich_blocks.iter_mut().enumerate() {
        b.id = idx + 1;
    }
    for (idx, h) in diff.preview_highlights.iter_mut().enumerate() {
        h.id = idx + 1;
    }
}

/// Augment a document diff (LaTeX or Markdown) with changed/added referenced figure assets
/// so PR Preview (`preview_highlights`, "only changed pages") and Rich Diff (`rich_blocks`)
/// surface updated figures even when the document's own text lines did not change.
pub fn augment_diff_with_changed_figures(
    diff: &mut DiffResult,
    _old: &str,
    new: &str,
    is_latex: bool,
    ctx: &ChangedAssetContext<'_>,
) {
    if is_latex {
        augment_latex_figures(diff, new, ctx);
    } else {
        augment_markdown_figures(diff, new, ctx);
    }
}

fn augment_latex_figures(diff: &mut DiffResult, new: &str, ctx: &ChangedAssetContext<'_>) {
    let lines: Vec<&str> = new.lines().collect();
    let graphics_paths = extract_latex_graphics_paths(new);
    let inserted_lines = collect_inserted_new_lines(diff);

    let mut current_section: Option<String> = None;
    let mut handled_lines: HashSet<usize> = HashSet::new();
    let mut new_rich_blocks: Vec<RichDiffBlock> = Vec::new();
    let mut next_hl_id = diff.preview_highlights.len() + 1;

    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.starts_with("\\begin{abstract}") {
            current_section = Some("Abstract".to_string());
        } else if trimmed.starts_with("\\end{abstract}") {
            current_section = None;
        } else if let Some(title) = extract_latex_brace_arg(trimmed, "\\section*")
            .or_else(|| extract_latex_brace_arg(trimmed, "\\section"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection*"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsubsection"))
        {
            current_section = Some(clean_latex_inline_text(&title));
        }

        if let Some(end_marker) = find_latex_figure_env_end(trimmed) {
            let env_start_idx = i;
            let mut j = i;
            while j < lines.len() {
                if lines[j].trim().contains(end_marker) {
                    j += 1;
                    break;
                }
                j += 1;
            }
            let env_start = env_start_idx + 1;
            let env_end = j.max(env_start);
            for ln in env_start..=env_end {
                handled_lines.insert(ln);
            }

            let chunk = lines[env_start_idx..j.min(lines.len())].join("\n");
            let includes = extract_includegraphics_in_slice(&chunk, env_start);
            let mut matched_assets: Vec<(String, String)> = Vec::new();
            let mut seen_paths: HashSet<String> = HashSet::new();

            for (inc_line, raw_target) in includes {
                if let Some((repo_path, status)) = resolve_changed_asset(
                    ctx.doc_path,
                    &raw_target,
                    &graphics_paths,
                    ctx.changed_assets,
                ) {
                    if seen_paths.insert(repo_path.clone()) {
                        matched_assets.push((repo_path, status));
                    }
                } else if inserted_lines.contains(&inc_line) {
                    if let Some(repo_path) =
                        resolve_any_asset_path(ctx.doc_path, &raw_target, &graphics_paths)
                    {
                        if seen_paths.insert(repo_path.clone()) {
                            matched_assets.push((repo_path, "modified".to_string()));
                        }
                    }
                }
            }

            if !matched_assets.is_empty() {
                let primary_asset = matched_assets[0].0.clone();
                let all_added = matched_assets.iter().all(|(_, st)| st == "added");
                let primary_status = if all_added { "added" } else { "modified" };
                let caption_info = extract_caption_in_slice(&chunk, env_start);

                let caption_display = caption_info.as_ref().map(|(_, _, body)| {
                    let clean = collapse_ws(&clean_latex_inline_text(&unwrap_formatting_for_split(
                        body, true,
                    )));
                    let mut chars = clean.chars();
                    let head: String = chars.by_ref().take(160).collect();
                    if chars.next().is_some() {
                        format!("{head}…")
                    } else {
                        head
                    }
                });

                // Emit / upgrade PreviewHighlight anchored on the figure caption title
                if let Some((cap_ls, cap_le, cap_body)) = caption_info {
                    let cap_block = DocBlock {
                        text: format!("\\caption{{{cap_body}}}"),
                        line_start: env_start,
                        line_end: env_end,
                        is_opaque: false,
                        section: current_section.clone(),
                    };
                    let sents = prepare_block_sentences(&cap_block, true);
                    let mut anchored_existing = false;

                    if let Some(first_sent) = sents.first() {
                        for existing in &mut diff.preview_highlights {
                            if existing.new_line_start <= cap_le
                                && existing.new_line_end >= cap_ls
                                && existing.text == first_sent.display_text
                            {
                                existing.is_figure = true;
                                existing.asset_path = Some(primary_asset.clone());
                                existing.new_line_start = existing.new_line_start.min(env_start);
                                existing.new_line_end = existing.new_line_end.max(env_end);
                                anchored_existing = true;
                                break;
                            }
                        }
                    }

                    if !anchored_existing {
                        for idx in 0..sents.len() {
                            if let Some(mut hl) = build_preview_highlight(
                                next_hl_id,
                                primary_status,
                                &cap_block,
                                &sents,
                                idx,
                            ) {
                                hl.is_figure = true;
                                hl.asset_path = Some(primary_asset.clone());
                                diff.preview_highlights.push(hl);
                                next_hl_id += 1;
                                break;
                            }
                        }
                    }
                }

                // Emit visual before/after RichDiffBlock for this figure
                let html = build_figure_rich_diff_html(
                    &matched_assets,
                    caption_display.as_deref(),
                    ctx,
                );
                new_rich_blocks.push(RichDiffBlock {
                    id: 0,
                    status: primary_status.to_string(),
                    old_line_start: if all_added { None } else { Some(env_start) },
                    old_line_end: if all_added { None } else { Some(env_end) },
                    new_line_start: Some(env_start),
                    new_line_end: Some(env_end),
                    section: current_section.clone(),
                    html,
                });
            }

            i = j;
            continue;
        }

        i += 1;
    }

    // Second pass: catch standalone \includegraphics outside figure environments
    let mut section_scan: Option<String> = None;
    for (idx, line) in lines.iter().enumerate() {
        let ln = idx + 1;
        let trimmed = line.trim();
        if let Some(title) = extract_latex_brace_arg(trimmed, "\\section*")
            .or_else(|| extract_latex_brace_arg(trimmed, "\\section"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection*"))
            .or_else(|| extract_latex_brace_arg(trimmed, "\\subsection"))
        {
            section_scan = Some(clean_latex_inline_text(&title));
        }
        if handled_lines.contains(&ln) || !trimmed.contains("\\includegraphics") {
            continue;
        }
        let includes = extract_includegraphics_in_slice(line, ln);
        let mut matched_assets = Vec::new();
        for (inc_line, raw_target) in includes {
            if let Some(m) = resolve_changed_asset(
                ctx.doc_path,
                &raw_target,
                &graphics_paths,
                ctx.changed_assets,
            ) {
                matched_assets.push(m);
            } else if inserted_lines.contains(&inc_line) {
                if let Some(p) = resolve_any_asset_path(ctx.doc_path, &raw_target, &graphics_paths)
                {
                    matched_assets.push((p, "modified".to_string()));
                }
            }
        }
        if !matched_assets.is_empty() {
            let all_added = matched_assets.iter().all(|(_, st)| st == "added");
            let primary_status = if all_added { "added" } else { "modified" };
            let html = build_figure_rich_diff_html(&matched_assets, None, ctx);
            new_rich_blocks.push(RichDiffBlock {
                id: 0,
                status: primary_status.to_string(),
                old_line_start: if all_added { None } else { Some(ln) },
                old_line_end: if all_added { None } else { Some(ln) },
                new_line_start: Some(ln),
                new_line_end: Some(ln),
                section: section_scan.clone(),
                html,
            });
        }
    }

    if !new_rich_blocks.is_empty() {
        for blk in new_rich_blocks {
            insert_rich_block_sorted(&mut diff.rich_blocks, blk);
        }
    }
    diff.preview_highlights
        .sort_by_key(|h| (h.new_line_start, h.new_line_end, h.id));
    renumber_ids(diff);
}

fn extract_markdown_images_in_line(line: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'!' && bytes[i + 1] == b'[' {
            if let Some(close_br) = line[i + 2..].find(']') {
                let alt_start = i + 2;
                let alt_end = alt_start + close_br;
                let after_br = alt_end + 1;
                if after_br < bytes.len() && bytes[after_br] == b'(' {
                    if let Some(close_par) = line[after_br + 1..].find(')') {
                        let raw_dest = line[after_br + 1..after_br + 1 + close_par].trim();
                        // Strip optional title after whitespace: `img.png "title"`
                        let target = raw_dest.split_whitespace().next().unwrap_or("").trim();
                        if !target.is_empty() {
                            found.push((line[alt_start..alt_end].trim().to_string(), target.to_string()));
                        }
                        i = after_br + 1 + close_par + 1;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    found
}

fn augment_markdown_figures(diff: &mut DiffResult, new: &str, ctx: &ChangedAssetContext<'_>) {
    if ctx.changed_assets.is_empty() {
        return;
    }
    let lines: Vec<&str> = new.lines().collect();
    let mut current_section: Option<String> = None;
    let mut in_fence = false;
    let mut new_rich_blocks: Vec<RichDiffBlock> = Vec::new();
    let mut next_hl_id = diff.preview_highlights.len() + 1;

    for (idx, line) in lines.iter().enumerate() {
        let ln = idx + 1;
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if trimmed.starts_with('#') {
            current_section = Some(trimmed.trim_start_matches('#').trim().to_string());
            continue;
        }
        if !trimmed.contains("![") {
            continue;
        }
        let imgs = extract_markdown_images_in_line(line);
        let mut matched_assets = Vec::new();
        let mut primary_alt = String::new();
        for (alt, target) in imgs {
            if let Some((repo_path, status)) =
                resolve_changed_asset(ctx.doc_path, &target, &[], ctx.changed_assets)
            {
                if primary_alt.is_empty() {
                    primary_alt = alt;
                }
                matched_assets.push((repo_path, status));
            }
        }
        if matched_assets.is_empty() {
            continue;
        }

        let primary_asset = matched_assets[0].0.clone();
        let all_added = matched_assets.iter().all(|(_, st)| st == "added");
        let primary_status = if all_added { "added" } else { "modified" };
        let anchors = if primary_alt.chars().filter(|c| c.is_alphanumeric()).count() >= 2 {
            vec![primary_alt.clone()]
        } else {
            Vec::new()
        };
        let label = if primary_alt.is_empty() {
            primary_asset
                .rsplit('/')
                .next()
                .unwrap_or(&primary_asset)
                .to_string()
        } else {
            primary_alt.clone()
        };

        diff.preview_highlights.push(PreviewHighlight {
            id: next_hl_id,
            kind: primary_status.to_string(),
            new_line_start: ln,
            new_line_end: ln,
            section: current_section.clone(),
            text: label,
            anchors,
            starts_with_dynamic: false,
            ends_with_dynamic: false,
            context_before: None,
            context_after: None,
            is_figure: true,
            asset_path: Some(primary_asset),
        });
        next_hl_id += 1;

        let html = build_figure_rich_diff_html(
            &matched_assets,
            (!primary_alt.is_empty()).then_some(primary_alt.as_str()),
            ctx,
        );
        new_rich_blocks.push(RichDiffBlock {
            id: 0,
            status: primary_status.to_string(),
            old_line_start: if all_added { None } else { Some(ln) },
            old_line_end: if all_added { None } else { Some(ln) },
            new_line_start: Some(ln),
            new_line_end: Some(ln),
            section: current_section.clone(),
            html,
        });
    }

    if !new_rich_blocks.is_empty() {
        for blk in new_rich_blocks {
            insert_rich_block_sorted(&mut diff.rich_blocks, blk);
        }
        diff.preview_highlights
            .sort_by_key(|h| (h.new_line_start, h.new_line_end, h.id));
        renumber_ids(diff);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_word_level_cjk_and_latin_rich_diff() {
        let old = "# 计划\n\n我们将延迟降到 20ms 左右。\n";
        let new = "# 计划\n\n我们将P95延迟降到 18ms 以内。\n";
        let res = compute_diff(old, new);
        assert_eq!(res.stats.additions, 1);
        assert_eq!(res.stats.deletions, 1);
        assert_eq!(res.rich_blocks.len(), 2);
        assert_eq!(res.rich_blocks[0].status, "unchanged");
        assert_eq!(res.rich_blocks[1].status, "modified");
        assert_eq!(res.rich_blocks[1].section.as_deref(), Some("计划"));
        assert!(res.rich_blocks[1].html.contains("<del class=\"md-del\">"));
        assert!(res.rich_blocks[1].html.contains("<ins class=\"md-ins\">"));
    }

    #[test]
    fn isolates_latex_abstract_prose_and_marks_changed_sentences() {
        let old = "\\begin{abstract}\nVLA models have emerged as foundational models for robotics. Second sentence stays unchanged. We present \\textbf{TwinVLA} at 21.6\\%--50.7\\%.\n\\end{abstract}\n";
        let new = "\\begin{abstract}\nVLA models require high throughput for robotics. Second sentence stays unchanged. We present \\textbf{TwinVLA} at 21.6\\%--50.7\\%.\n\\end{abstract}\n";
        let res = compute_diff_with_options(old, new, None, true);
        let mods: Vec<_> = res
            .rich_blocks
            .iter()
            .filter(|b| b.status == "modified")
            .collect();
        assert_eq!(mods.len(), 1);
        assert_eq!(mods[0].section.as_deref(), Some("Abstract"));
        assert_eq!(mods[0].new_line_start, Some(2));
        assert!(mods[0].html.contains("diff-arrow"));
        assert!(mods[0].html.contains("diff-sent is-changed"));
        assert!(mods[0].html.contains("diff-sent is-unchanged"));
        assert!(mods[0].html.contains("<strong>TwinVLA</strong>"));
        assert!(mods[0].html.contains("21.6%–50.7%"));
    }

    #[test]
    fn coalesces_multi_word_rewrites_and_unwraps_latex_caption_and_nested_bold() {
        let old = "\\caption{\\textbf{Serial GPU underutilization.} (b) TwinVLA shifts serving to a lower-latency frontier than sequential engines.}\n";
        let new = "\\caption{\\textbf{Serial GPU underutilization.} (b) Mean reaction latency versus sustained refresh rate.}\n";
        let res = compute_diff_with_options(old, new, None, true);
        let html = &res.rich_blocks[0].html;
        assert!(!html.contains("\\caption{"));
        assert!(!html.contains("\\textbf{"));
        assert!(html.contains("<strong>Serial GPU underutilization.</strong>"));
        // Should coalesce into a single replacement arrow, not 6 choppy arrows
        assert_eq!(html.matches("diff-arrow").count(), 1);
    }

    #[test]
    fn extracts_preview_highlights_for_added_and_modified_latex_sentences_only() {
        let old = concat!(
            "\\section{Introduction}\n\n",
            "Sentence A stays. Sentence B stays. Sentence C will be deleted.\n\n",
            "We present \\textbf{TwinVLA}, a serving engine. TwinVLA exploits an observation: GPUs saturate early. Old tail sentence adapts overlap depth.\n\n",
            "  \\item \\textbf{End-to-End Validation (\\S\\ref{sec:eval}).} On an RTX 4090 D serving $\\pi_{0.5}$ (Figure~\\ref{fig:1}b), TwinVLA cuts latency.\n",
        );
        let new = concat!(
            "\\section{Introduction}\n\n",
            "Sentence A stays. Sentence B stays.\n\n",
            "We present \\textbf{TwinVLA}, a serving engine. Building on the simple fact that GPUs saturate early, TwinVLA budgets three layers (\\S\\ref{sec:design}). Specifically, it adds a brand new sentence about streaming hints and register pacing. Combined with carry graphs, the new tail sentence adapts overlap depth.\n\n",
            "  \\item \\textbf{End-to-End Evaluation (\\S\\ref{sec:eval}).} On an NVIDIA RTX 4090 D serving $\\pi_{0.5}$ (Figure~\\ref{fig:1}b), TwinVLA lowers latency.\n",
        );

        let res = compute_diff_with_options(old, new, None, true);
        let hls = &res.preview_highlights;

        // Pure-deletion paragraph (line 3) must produce ZERO highlights!
        assert!(
            !hls.iter().any(|h| h.new_line_start == 3),
            "deleted-only paragraph must not highlight unchanged sentences: {hls:?}"
        );
        // Unchanged first sentence of line 5 ("We present TwinVLA...") must NOT be highlighted!
        assert!(
            !hls.iter().any(|h| h.text.contains("We present TwinVLA")),
            "unchanged sentence must not be highlighted: {hls:?}"
        );

        // Line 5: 3 changed sentences (modified, added, modified)
        let l5: Vec<_> = hls.iter().filter(|h| h.new_line_start == 5).collect();
        assert_eq!(l5.len(), 3, "expected 3 changed sentences on line 5: {l5:?}");
        assert_eq!(l5[0].kind, "modified");
        assert!(l5[0].ends_with_dynamic);
        assert_eq!(l5[1].kind, "added");
        assert!(l5[1].text.contains("streaming hints"));
        assert_eq!(l5[2].kind, "modified");

        // Line 7: item heading + body sentence
        let l7: Vec<_> = hls.iter().filter(|h| h.new_line_start == 7).collect();
        assert_eq!(l7.len(), 2, "expected 2 sentences in modified \\item: {l7:?}");
        assert_eq!(l7[0].anchors, vec!["End-to-End Evaluation (§"]);
        assert!(l7[0].ends_with_dynamic);
        assert!(l7[0]
            .context_after
            .as_deref()
            .unwrap_or("")
            .contains("On an NVIDIA RTX 4090 D"));
        assert_eq!(l7[1].anchors.len(), 3);
        assert!(l7[1].anchors[0].contains("On an NVIDIA RTX 4090 D serving"));
        assert!(l7[1].anchors[2].contains("TwinVLA lowers latency."));
    }

    #[test]
    fn extracts_preview_highlights_for_markdown_added_and_modified_blocks() {
        let old = "# Plan\n\nKeep this sentence. Old second sentence.\n";
        let new = "# Plan\n\nKeep this sentence. Updated second sentence.\n\nBrand new paragraph here.\n";
        let res = compute_diff(old, new);
        let hls = &res.preview_highlights;
        assert_eq!(hls.len(), 2, "expected 1 modified + 1 added sentence: {hls:?}");
        assert_eq!(hls[0].kind, "modified");
        assert_eq!(hls[0].text, "Updated second sentence.");
        assert_eq!(hls[0].new_line_start, 3);
        assert_eq!(hls[1].kind, "added");
        assert_eq!(hls[1].text, "Brand new paragraph here.");
        assert_eq!(hls[1].new_line_start, 5);
    }

    #[test]
    fn skips_latex_display_math_environments_from_preview_highlights() {
        let old = "\\section{Background}\n\nOld text.\n";
        let new = concat!(
            "\\section{Background}\n\n",
            "Responsiveness is governed by reaction latency,\n",
            "\\begin{equation*}\n",
            "L_{\\text{react}}^{\\text{mean}} = L + \\frac{T}{2}.\n",
            "\\end{equation*}\n",
            "which requires lowering both $L$ and $T$.\n",
        );
        let res = compute_diff_with_options(old, new, None, true);
        assert!(
            !res.preview_highlights
                .iter()
                .any(|h| h.text.contains("\\frac") || h.text.contains("L_{\\text")),
            "display math must not leak into preview highlights: {:?}",
            res.preview_highlights
        );
        assert_eq!(res.preview_highlights.len(), 2);
    }

    #[test]
    fn augments_latex_diff_when_only_referenced_figure_png_changes() {
        let tex = concat!(
            "\\section{Introduction}\n\n",
            "\\begin{figure}[t]\n",
            "\\centering\n",
            "\\includegraphics[width=\\columnwidth]{../figures/fig1_teaser_combined.png}\n",
            "\\caption{\\textbf{GPU utilization and serving frontier on RTX 4090 D ($\\pi_{0.5}$).} (a) Effective utilization.}\n",
            "\\label{fig:1}\n",
            "\\end{figure}\n",
        );
        let mut diff = compute_diff_with_options(tex, tex, None, true);
        assert!(diff.preview_highlights.is_empty());

        let mut changed_assets = HashMap::new();
        changed_assets.insert(
            "vla-paper/figures/fig1_teaser_combined.png".to_string(),
            "modified".to_string(),
        );
        let ctx = ChangedAssetContext {
            doc_path: "vla-paper/latex/twinvla-paper.tex",
            changed_assets: &changed_assets,
            owner: "pex_org",
            repo: "document",
            base_ref: "base123",
            head_ref: "head456",
        };
        augment_diff_with_changed_figures(&mut diff, tex, tex, true, &ctx);

        assert_eq!(diff.preview_highlights.len(), 1);
        let hl = &diff.preview_highlights[0];
        assert!(hl.is_figure);
        assert_eq!(
            hl.asset_path.as_deref(),
            Some("vla-paper/figures/fig1_teaser_combined.png")
        );
        assert_eq!(hl.new_line_start, 3);
        assert_eq!(hl.new_line_end, 8);
        assert!(hl.anchors[0].contains("GPU utilization and serving frontier"));

        let fig_blocks: Vec<_> = diff
            .rich_blocks
            .iter()
            .filter(|b| b.status == "modified" && b.html.contains("figure-diff-block"))
            .collect();
        assert_eq!(fig_blocks.len(), 1);
        assert!(fig_blocks[0]
            .html
            .contains("/api/repos/pex_org/document/raw/vla-paper/figures/fig1_teaser_combined.png?ref=base123"));
        assert!(fig_blocks[0]
            .html
            .contains("/api/repos/pex_org/document/raw/vla-paper/figures/fig1_teaser_combined.png?ref=head456"));
    }

    #[test]
    fn augments_markdown_diff_when_referenced_image_changes() {
        let md = "# Results\n\n![Latency Plot](../figures/latency.png)\n";
        let mut diff = compute_diff(md, md);
        let mut changed_assets = HashMap::new();
        changed_assets.insert("figures/latency.png".to_string(), "modified".to_string());
        let ctx = ChangedAssetContext {
            doc_path: "docs/report.md",
            changed_assets: &changed_assets,
            owner: "pex_org",
            repo: "document",
            base_ref: "base1",
            head_ref: "head2",
        };
        augment_diff_with_changed_figures(&mut diff, md, md, false, &ctx);

        assert_eq!(diff.preview_highlights.len(), 1);
        assert!(diff.preview_highlights[0].is_figure);
        assert_eq!(
            diff.preview_highlights[0].asset_path.as_deref(),
            Some("figures/latency.png")
        );
        assert!(diff
            .rich_blocks
            .iter()
            .any(|b| b.status == "modified" && b.html.contains("figure-diff-block")));
    }

    #[test]
    fn extracts_latex_title_and_splits_custom_zero_arg_macros_in_highlights() {
        let old = concat!(
            "\\newcommand{\\model}{DeepSeek-V4.1-Flash}\n",
            "\\newcommand{\\allfull}{Full-16}\n",
            "\\title{Old Paper Title\\\\With Line Break}\n",
            "\\begin{document}\n",
            "\\begin{abstract}\n",
            "Old abstract text.\n",
            "\\end{abstract}\n",
        );
        let new = concat!(
            "\\newcommand{\\model}{DeepSeek-V4.1-Flash}\n",
            "\\newcommand{\\allfull}{Full-16}\n",
            "\\title{From Shared Weights to Shared Context:\\\\Transparent Specialist Switching}\n",
            "\\begin{document}\n",
            "\\begin{abstract}\n",
            "Causal models such as \\model{} outperform \\allfull{} on \\code{FinQA} at 100\\% reuse.\n",
            "\\end{abstract}\n",
        );
        let diff = compute_diff_with_options(old, new, None, true);
        let hls = &diff.preview_highlights;
        assert_eq!(hls.len(), 2, "expected title + abstract highlights: {hls:?}");
        assert_eq!(
            hls[0].anchors,
            vec!["From Shared Weights to Shared Context: Transparent Specialist Switching"]
        );
        assert_eq!(
            hls[1].anchors,
            vec!["Causal models such as", "outperform", "on FinQA at 100% reuse."]
        );
    }
}
