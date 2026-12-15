use serde::Serialize;
use similar::{ChangeTag, TextDiff};

use crate::markdown::{escape_html, render_markdown_with_base, sanitize_html, ImageBase};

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

#[derive(Debug, Clone, Serialize)]
pub struct DiffResult {
    pub stats: DiffStats,
    pub hunks: Vec<SourceDiffHunk>,
    pub rich_blocks: Vec<RichDiffBlock>,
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
    let rich_blocks = compute_rich_diff(old, new, image_base, is_latex);
    DiffResult {
        stats,
        hunks,
        rich_blocks,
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

fn compute_rich_diff(
    old: &str,
    new: &str,
    image_base: Option<&ImageBase>,
    is_latex: bool,
) -> Vec<RichDiffBlock> {
    let old_blocks = split_document_blocks(old, is_latex);
    let new_blocks = split_document_blocks(new, is_latex);
    let old_texts: Vec<&str> = old_blocks.iter().map(|b| b.text.as_str()).collect();
    let new_texts: Vec<&str> = new_blocks.iter().map(|b| b.text.as_str()).collect();

    let diff = TextDiff::from_slices(&old_texts, &new_texts);
    let mut out = Vec::new();
    let mut next_id = 1usize;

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

    out
}

fn clean_latex_inline_text(s: &str) -> String {
    s.replace("\\%", "%")
        .replace("\\&", "&")
        .replace("\\_", "_")
        .replace("---", "—")
        .replace("--", "–")
        .replace('~', " ")
}

/// Convert simple balanced LaTeX inline markup & `$...$` math into clean HTML after escaping.
fn format_latex_inline_html(escaped_html: &str) -> String {
    let mut s = escaped_html.to_string();
    for (cmd, open, close) in [
        ("\\textbf{", "<strong>", "</strong>"),
        ("\\emph{", "<em>", "</em>"),
        ("\\textit{", "<em>", "</em>"),
        ("\\texttt{", "<code>", "</code>"),
    ] {
        loop {
            let Some(pos) = s.find(cmd) else { break };
            let after = &s[pos + cmd.len()..];
            let Some(end_rel) = after.find('}') else {
                break;
            };
            let inner = &after[..end_rel];
            if inner.contains('{') {
                break;
            }
            let replaced = format!("{open}{inner}{close}");
            s.replace_range(pos..pos + cmd.len() + end_rel + 1, &replaced);
        }
    }

    // Convert simple inline `$...$` math (not containing HTML tags) into KaTeX spans
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && (i == 0 || bytes[i - 1] != b'\\') && i + 1 < bytes.len() && bytes[i + 1] != b'$' {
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

    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Equal => {
                flush(&mut inner, &mut del_buf, &mut ins_buf);
                let val = change.value();
                // Avoid double space right after flushed trailing space
                if val == " " && inner.ends_with(' ') {
                    continue;
                }
                inner.push_str(&escape_html(val));
            }
            ChangeTag::Delete => del_buf.push_str(change.value()),
            ChangeTag::Insert => ins_buf.push_str(change.value()),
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
    let nt = new.trim_start();
    let ot = old.trim_start();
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

/// Tokenize text so Latin words stay grouped while CJK characters diff individually.
fn tokenize_for_diff(s: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut start: Option<usize> = None;
    let mut in_word = false;

    for (idx, ch) in s.char_indices() {
        let is_cjk = ('\u{4e00}'..='\u{9fff}').contains(&ch)
            || ('\u{3000}'..='\u{303f}').contains(&ch)
            || ('\u{ff00}'..='\u{ffef}').contains(&ch);
        let is_ascii_word = ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '\'';

        if is_cjk {
            if let Some(st) = start.take() {
                tokens.push(&s[st..idx]);
            }
            in_word = false;
            tokens.push(&s[idx..idx + ch.len_utf8()]);
        } else if is_ascii_word {
            if !in_word {
                if let Some(st) = start.take() {
                    tokens.push(&s[st..idx]);
                }
                start = Some(idx);
                in_word = true;
            }
        } else {
            if let Some(st) = start.take() {
                tokens.push(&s[st..idx]);
            }
            in_word = false;
            tokens.push(&s[idx..idx + ch.len_utf8()]);
        }
    }
    if let Some(st) = start {
        tokens.push(&s[st..]);
    }
    tokens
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
}
