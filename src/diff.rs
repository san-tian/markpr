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
    pub html: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffResult {
    pub stats: DiffStats,
    pub hunks: Vec<SourceDiffHunk>,
    pub rich_blocks: Vec<RichDiffBlock>,
}

pub fn compute_diff(old: &str, new: &str) -> DiffResult {
    compute_diff_with_base(old, new, None)
}

pub fn compute_diff_with_base(
    old: &str,
    new: &str,
    image_base: Option<&ImageBase>,
) -> DiffResult {
    let (stats, hunks) = compute_source_diff(old, new);
    let rich_blocks = compute_rich_diff(old, new, image_base);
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
struct MdBlock {
    text: String,
    line_start: usize,
    line_end: usize,
    is_opaque: bool, // fenced code, display math, or table
}

fn split_markdown_blocks(src: &str) -> Vec<MdBlock> {
    let lines: Vec<&str> = src.lines().collect();
    let mut blocks = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Fenced code block
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let fence = if trimmed.starts_with("```") { "```" } else { "~~~" };
            let start = i;
            i += 1;
            while i < lines.len() {
                if lines[i].trim().starts_with(fence) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            blocks.push(MdBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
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
            blocks.push(MdBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
            });
            continue;
        }

        // Heading as standalone block
        if trimmed.starts_with('#') {
            blocks.push(MdBlock {
                text: lines[i].to_string(),
                line_start: i + 1,
                line_end: i + 1,
                is_opaque: false,
            });
            i += 1;
            continue;
        }

        // Table block
        if trimmed.starts_with('|')
            && i + 1 < lines.len()
            && lines[i + 1].trim().contains("---")
        {
            let start = i;
            while i < lines.len() && !lines[i].trim().is_empty() && lines[i].contains('|') {
                i += 1;
            }
            blocks.push(MdBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: true,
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
            blocks.push(MdBlock {
                text: lines[start..i].join("\n"),
                line_start: start + 1,
                line_end: i,
                is_opaque: false,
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
        blocks.push(MdBlock {
            text: lines[start..i].join("\n"),
            line_start: start + 1,
            line_end: i,
            is_opaque: false,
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

fn compute_rich_diff(old: &str, new: &str, image_base: Option<&ImageBase>) -> Vec<RichDiffBlock> {
    let old_blocks = split_markdown_blocks(old);
    let new_blocks = split_markdown_blocks(new);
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
                    let rendered = render_markdown_with_base(&nb.text, image_base);
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "unchanged".into(),
                        old_line_start: Some(ob.line_start),
                        old_line_end: Some(ob.line_end),
                        new_line_start: Some(nb.line_start),
                        new_line_end: Some(nb.line_end),
                        html: rendered.html,
                    });
                    next_id += 1;
                }
            }
            similar::DiffOp::Delete {
                old_index, old_len, ..
            } => {
                for offset in 0..*old_len {
                    let ob = &old_blocks[*old_index + offset];
                    let rendered = render_markdown_with_base(&ob.text, image_base);
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "removed".into(),
                        old_line_start: Some(ob.line_start),
                        old_line_end: Some(ob.line_end),
                        new_line_start: None,
                        new_line_end: None,
                        html: rendered.html,
                    });
                    next_id += 1;
                }
            }
            similar::DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for offset in 0..*new_len {
                    let nb = &new_blocks[*new_index + offset];
                    let rendered = render_markdown_with_base(&nb.text, image_base);
                    out.push(RichDiffBlock {
                        id: next_id,
                        status: "added".into(),
                        old_line_start: None,
                        old_line_end: None,
                        new_line_start: Some(nb.line_start),
                        new_line_end: Some(nb.line_end),
                        html: rendered.html,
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
                            html: render_markdown_with_base(&ob.text, image_base).html,
                        });
                        next_id += 1;
                        out.push(RichDiffBlock {
                            id: next_id,
                            status: "added".into(),
                            old_line_start: None,
                            old_line_end: None,
                            new_line_start: Some(nb.line_start),
                            new_line_end: Some(nb.line_end),
                            html: render_markdown_with_base(&nb.text, image_base).html,
                        });
                        next_id += 1;
                    } else {
                        let merged_html = render_word_diff_block(&ob.text, &nb.text);
                        out.push(RichDiffBlock {
                            id: next_id,
                            status: "modified".into(),
                            old_line_start: Some(ob.line_start),
                            old_line_end: Some(ob.line_end),
                            new_line_start: Some(nb.line_start),
                            new_line_end: Some(nb.line_end),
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
                        html: render_markdown_with_base(&ob.text, image_base).html,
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
                        html: render_markdown_with_base(&nb.text, image_base).html,
                    });
                    next_id += 1;
                }
            }
        }
    }

    out
}

/// Produce a clean word-level rich HTML diff for modified prose, headings, or list items.
/// Uses unicode word segmentation so both English and CJK characters diff cleanly!
fn render_word_diff_block(old: &str, new: &str) -> String {
    let (prefix_tag, close_tag, old_body, new_body) = detect_block_wrapper(old, new);
    let old_tokens = tokenize_for_diff(old_body);
    let new_tokens = tokenize_for_diff(new_body);
    let diff = TextDiff::from_slices(&old_tokens, &new_tokens);

    let mut inner = String::new();
    let mut del_buf = String::new();
    let mut ins_buf = String::new();

    let flush = |out: &mut String, del: &mut String, ins: &mut String| {
        if !del.is_empty() {
            out.push_str(&format!("<del class=\"md-del\">{}</del>", escape_html(del)));
            del.clear();
        }
        if !ins.is_empty() {
            out.push_str(&format!("<ins class=\"md-ins\">{}</ins>", escape_html(ins)));
            ins.clear();
        }
    };

    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Equal => {
                flush(&mut inner, &mut del_buf, &mut ins_buf);
                inner.push_str(&escape_html(change.value()));
            }
            ChangeTag::Delete => del_buf.push_str(change.value()),
            ChangeTag::Insert => ins_buf.push_str(change.value()),
        }
    }
    flush(&mut inner, &mut del_buf, &mut ins_buf);

    sanitize_html(&format!("{prefix_tag}{inner}{close_tag}"))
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
        let is_ascii_word = ch.is_ascii_alphanumeric() || ch == '_' || ch == '-';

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
        assert!(res.rich_blocks[1].html.contains("<del class=\"md-del\">"));
        assert!(res.rich_blocks[1].html.contains("<ins class=\"md-ins\">"));
    }
}
