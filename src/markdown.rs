use std::collections::{HashMap, HashSet};

use ammonia::Builder;
use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct TocEntry {
    pub level: u8,
    pub text: String,
    pub id: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct RenderedMarkdown {
    pub html: String,
    pub toc: Vec<TocEntry>,
    pub line_count: usize,
}

#[derive(Debug, Clone)]
pub struct ImageBase {
    pub owner: String,
    pub repo: String,
    pub doc_path: String,
    pub git_ref: Option<String>,
}

impl ImageBase {
    pub fn resolve_url(&self, dest: &str) -> String {
        let trimmed = dest.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("http://")
            || trimmed.starts_with("https://")
            || trimmed.starts_with("data:")
            || trimmed.starts_with('/')
            || trimmed.starts_with('#')
        {
            return trimmed.to_string();
        }
        let dir = self
            .doc_path
            .rsplit_once('/')
            .map(|(d, _)| d)
            .unwrap_or("");
        let mut parts: Vec<&str> = if dir.is_empty() {
            Vec::new()
        } else {
            dir.split('/').filter(|s| !s.is_empty()).collect()
        };
        for seg in trimmed.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                other => parts.push(other),
            }
        }
        let resolved = parts
            .into_iter()
            .map(|s| urlencoding::encode(s).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let q = match self.git_ref.as_deref() {
            Some(r) if !r.is_empty() => format!("?ref={}", urlencoding::encode(r)),
            _ => String::new(),
        };
        format!(
            "/api/repos/{}/{}/raw/{}{}",
            urlencoding::encode(&self.owner),
            urlencoding::encode(&self.repo),
            resolved,
            q
        )
    }
}

#[allow(dead_code)]
pub fn render_markdown(source: &str) -> RenderedMarkdown {
    render_markdown_with_base(source, None)
}

pub fn render_markdown_with_base(source: &str, image_base: Option<&ImageBase>) -> RenderedMarkdown {
    let line_starts = compute_line_starts(source);
    let line_count = if source.is_empty() {
        0
    } else {
        source.lines().count().max(1)
    };

    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_FOOTNOTES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_SMART_PUNCTUATION);
    options.insert(Options::ENABLE_HEADING_ATTRIBUTES);
    options.insert(Options::ENABLE_MATH);

    let parser = Parser::new_ext(source, options).into_offset_iter();

    let mut html = String::with_capacity(source.len() * 2);
    let mut toc = Vec::new();
    let mut used_ids: HashMap<String, usize> = HashMap::new();

    // State trackers
    let mut in_heading: Option<(u8, usize, usize, String)> = None; // (level, line_start, line_end, plain_text)
    let mut heading_inner_html = String::new();
    let mut in_code_block: Option<(String, usize, usize, String)> = None; // (lang, start, end, buf)
    let mut in_table_head = false;
    let mut list_stack: Vec<bool> = Vec::new(); // true = ordered

    for (event, range) in parser {
        let (ls, le) = offset_range_to_lines(&line_starts, range.start, range.end);

        if let Some((_, _, _, ref mut buf)) = in_code_block {
            match event {
                Event::Text(t) | Event::Code(t) => {
                    buf.push_str(&t);
                    continue;
                }
                Event::End(TagEnd::CodeBlock) => {
                    let (lang, s, e, code_buf) = in_code_block.take().unwrap();
                    let lang_clean = lang.split_whitespace().next().unwrap_or("").to_lowercase();
                    if lang_clean == "mermaid" {
                        html.push_str(&format!(
                            "<div class=\"mermaid-block\" data-line-start=\"{s}\" data-line-end=\"{e}\"><pre class=\"mermaid\">{}</pre></div>\n",
                            escape_html(&code_buf)
                        ));
                    } else if lang_clean == "math" || lang_clean == "latex" || lang_clean == "tex" {
                        if lang_clean == "math" {
                            html.push_str(&format!(
                                "<div class=\"math-display\" data-math=\"{}\" data-line-start=\"{s}\" data-line-end=\"{e}\">{}</div>\n",
                                escape_attr(&code_buf),
                                escape_html(&code_buf)
                            ));
                        } else {
                            html.push_str(&format!(
                                "<pre class=\"code-block\" data-lang=\"{}\" data-line-start=\"{s}\" data-line-end=\"{e}\"><code class=\"language-{}\">{}</code></pre>\n",
                                escape_attr(&lang_clean),
                                escape_attr(&lang_clean),
                                escape_html(&code_buf)
                            ));
                        }
                    } else {
                        html.push_str(&format!(
                            "<pre class=\"code-block\" data-lang=\"{}\" data-line-start=\"{s}\" data-line-end=\"{e}\"><code class=\"language-{}\">{}</code></pre>\n",
                            escape_attr(&lang_clean),
                            escape_attr(&lang_clean),
                            escape_html(&code_buf)
                        ));
                    }
                    continue;
                }
                _ => continue,
            }
        }

        let target = if in_heading.is_some() {
            &mut heading_inner_html
        } else {
            &mut html
        };

        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    target.push_str(&format!(
                        "<p data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                    ));
                }
                Tag::Heading { level, .. } => {
                    let lvl = heading_level_num(level);
                    in_heading = Some((lvl, ls, le, String::new()));
                    heading_inner_html.clear();
                }
                Tag::BlockQuote(_) => {
                    target.push_str(&format!(
                        "<blockquote data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                    ));
                }
                Tag::CodeBlock(kind) => {
                    let lang = match kind {
                        CodeBlockKind::Fenced(info) => info.to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    in_code_block = Some((lang, ls, le, String::new()));
                }
                Tag::List(start) => {
                    if let Some(n) = start {
                        list_stack.push(true);
                        if n == 1 {
                            target.push_str(&format!(
                                "<ol data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                            ));
                        } else {
                            target.push_str(&format!(
                                "<ol start=\"{n}\" data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                            ));
                        }
                    } else {
                        list_stack.push(false);
                        target.push_str(&format!(
                            "<ul data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                        ));
                    }
                }
                Tag::Item => {
                    target.push_str(&format!(
                        "<li data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                    ));
                }
                Tag::Emphasis => target.push_str("<em>"),
                Tag::Strong => target.push_str("<strong>"),
                Tag::Strikethrough => target.push_str("<del>"),
                Tag::Link { dest_url, title, .. } => {
                    let title_attr = if title.is_empty() {
                        String::new()
                    } else {
                        format!(" title=\"{}\"", escape_attr(&title))
                    };
                    target.push_str(&format!(
                        "<a href=\"{}\"{title_attr} target=\"_blank\" rel=\"noopener noreferrer\">",
                        escape_attr(&dest_url)
                    ));
                }
                Tag::Image { dest_url, title, .. } => {
                    let resolved_url = image_base
                        .map(|b| b.resolve_url(&dest_url))
                        .unwrap_or_else(|| dest_url.to_string());
                    let title_attr = if title.is_empty() {
                        String::new()
                    } else {
                        format!(" title=\"{}\"", escape_attr(&title))
                    };
                    target.push_str(&format!(
                        "<img src=\"{}\"{title_attr} alt=\"",
                        escape_attr(&resolved_url)
                    ));
                }
                Tag::Table(_) => {
                    target.push_str(&format!(
                        "<div class=\"table-wrap\" data-line-start=\"{ls}\" data-line-end=\"{le}\"><table>"
                    ));
                }
                Tag::TableHead => {
                    in_table_head = true;
                    target.push_str("<thead><tr>");
                }
                Tag::TableRow => {
                    target.push_str(&format!(
                        "<tr data-line-start=\"{ls}\" data-line-end=\"{le}\">"
                    ));
                }
                Tag::TableCell => {
                    if in_table_head {
                        target.push_str("<th>");
                    } else {
                        target.push_str("<td>");
                    }
                }
                Tag::FootnoteDefinition(name) => {
                    target.push_str(&format!(
                        "<div class=\"footnote\" id=\"fn-{}\" data-line-start=\"{ls}\" data-line-end=\"{le}\">",
                        escape_attr(&name)
                    ));
                }
                Tag::HtmlBlock | Tag::MetadataBlock(_) | Tag::DefinitionList | Tag::DefinitionListTitle | Tag::DefinitionListDefinition => {}
            },
            Event::End(tag_end) => match tag_end {
                TagEnd::Paragraph => target.push_str("</p>\n"),
                TagEnd::Heading(_) => {
                    if let Some((lvl, s, e, plain_text)) = in_heading.take() {
                        let base_slug = slugify(&plain_text);
                        let count = used_ids.entry(base_slug.clone()).or_insert(0);
                        let id = if *count == 0 {
                            base_slug
                        } else {
                            format!("{base_slug}-{count}")
                        };
                        *count += 1;
                        toc.push(TocEntry {
                            level: lvl,
                            text: plain_text,
                            id: id.clone(),
                            line: s,
                        });
                        html.push_str(&format!(
                            "<h{lvl} id=\"{}\" data-line-start=\"{s}\" data-line-end=\"{e}\">{}</h{lvl}>\n",
                            escape_attr(&id),
                            heading_inner_html
                        ));
                        heading_inner_html.clear();
                    }
                }
                TagEnd::BlockQuote(_) => target.push_str("</blockquote>\n"),
                TagEnd::List(_) => {
                    if list_stack.pop().unwrap_or(false) {
                        target.push_str("</ol>\n");
                    } else {
                        target.push_str("</ul>\n");
                    }
                }
                TagEnd::Item => target.push_str("</li>\n"),
                TagEnd::Emphasis => target.push_str("</em>"),
                TagEnd::Strong => target.push_str("</strong>"),
                TagEnd::Strikethrough => target.push_str("</del>"),
                TagEnd::Link => target.push_str("</a>"),
                TagEnd::Image => target.push_str("\" />"),
                TagEnd::Table => target.push_str("</tbody></table></div>\n"),
                TagEnd::TableHead => {
                    in_table_head = false;
                    target.push_str("</tr></thead><tbody>");
                }
                TagEnd::TableRow => target.push_str("</tr>\n"),
                TagEnd::TableCell => {
                    if in_table_head {
                        target.push_str("</th>");
                    } else {
                        target.push_str("</td>");
                    }
                }
                TagEnd::FootnoteDefinition => target.push_str("</div>\n"),
                _ => {}
            },
            Event::Text(text) => {
                if let Some((_, _, _, ref mut plain)) = in_heading {
                    plain.push_str(&text);
                }
                target.push_str(&escape_html(&text));
            }
            Event::Code(code) => {
                if let Some((_, _, _, ref mut plain)) = in_heading {
                    plain.push_str(&code);
                }
                target.push_str(&format!("<code>{}</code>", escape_html(&code)));
            }
            Event::InlineMath(tex) => {
                if let Some((_, _, _, ref mut plain)) = in_heading {
                    plain.push_str(&tex);
                }
                target.push_str(&format!(
                    "<span class=\"math-inline\" data-math=\"{}\">{}</span>",
                    escape_attr(&tex),
                    escape_html(&tex)
                ));
            }
            Event::DisplayMath(tex) => {
                target.push_str(&format!(
                    "<div class=\"math-display\" data-math=\"{}\" data-line-start=\"{ls}\" data-line-end=\"{le}\">{}</div>\n",
                    escape_attr(&tex),
                    escape_html(&tex)
                ));
            }
            Event::Html(raw) | Event::InlineHtml(raw) => {
                target.push_str(&raw);
            }
            Event::FootnoteReference(name) => {
                target.push_str(&format!(
                    "<sup class=\"footnote-ref\"><a href=\"#fn-{}\">[{}]</a></sup>",
                    escape_attr(&name),
                    escape_html(&name)
                ));
            }
            Event::SoftBreak => target.push('\n'),
            Event::HardBreak => target.push_str("<br />\n"),
            Event::Rule => {
                target.push_str(&format!(
                    "<hr data-line-start=\"{ls}\" data-line-end=\"{le}\" />\n"
                ));
            }
            Event::TaskListMarker(checked) => {
                let checked_attr = if checked { " checked" } else { "" };
                target.push_str(&format!(
                    "<input type=\"checkbox\" class=\"task-checkbox\" disabled{checked_attr} /> "
                ));
            }
        }
    }

    let safe_html = sanitize_html(&html);

    RenderedMarkdown {
        html: safe_html,
        toc,
        line_count,
    }
}

pub fn sanitize_html(raw_html: &str) -> String {
    let mut tags: HashSet<&str> = Builder::default().clone_tags();
    tags.insert("input");
    tags.insert("del");
    tags.insert("ins");
    tags.insert("mark");
    tags.insert("span");
    tags.insert("div");
    tags.insert("section");

    let mut builder = Builder::default();
    builder.tags(tags);
    builder.add_generic_attributes([
        "class",
        "id",
        "data-line-start",
        "data-line-end",
        "data-math",
        "data-lang",
        "data-diff-id",
    ]);
    builder.add_tag_attributes("input", ["type", "checked", "disabled"]);
    builder.add_tag_attributes("a", ["href", "title", "target"]);
    builder.link_rel(Some("noopener noreferrer"));
    builder.add_tag_attributes("img", ["src", "alt", "title", "width", "height"]);
    builder.add_tag_attributes("ol", ["start"]);
    builder.clean(raw_html).to_string()
}

pub fn compute_line_starts(s: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (idx, b) in s.bytes().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

pub fn offset_range_to_lines(line_starts: &[usize], start: usize, end: usize) -> (usize, usize) {
    let ls = line_starts.partition_point(|&off| off <= start).max(1);
    let end_adj = end.saturating_sub(1).max(start);
    let le = line_starts.partition_point(|&off| off <= end_adj).max(ls);
    (ls, le)
}

fn heading_level_num(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

fn slugify(text: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in text.trim().chars() {
        if ch.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            for lc in ch.to_lowercase() {
                slug.push(lc);
            }
            prev_dash = false;
        } else if (ch.is_whitespace() || ch == '-' || ch == '_') && !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_end_matches('-').to_string();
    if slug.is_empty() {
        "section".to_string()
    } else {
        slug
    }
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn escape_attr(s: &str) -> String {
    escape_html(s).replace('"', "&quot;").replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_source_line_maps_toc_math_and_mermaid() {
        let md = "# Title 标题\n\nIntro with $E=mc^2$.\n\n```mermaid\ngraph LR\nA-->B\n```\n";
        let out = render_markdown(md);
        assert_eq!(out.toc.len(), 1);
        assert_eq!(out.toc[0].line, 1);
        assert!(out.html.contains("data-line-start=\"3\""));
        assert!(out.html.contains("class=\"math-inline\""));
        assert!(out.html.contains("class=\"mermaid-block\""));

        let base = ImageBase {
            owner: "demo".into(),
            repo: "docs".into(),
            doc_path: "vla-paper/twinvla-paper.md".into(),
            git_ref: Some("main".into()),
        };
        let with_img = render_markdown_with_base(
            "![Fig 1](figures/fig1.png) and ![Ext](https://example.com/a.png)",
            Some(&base),
        );
        assert!(with_img
            .html
            .contains("src=\"/api/repos/demo/docs/raw/vla-paper/figures/fig1.png?ref=main\""));
        assert!(with_img.html.contains("src=\"https://example.com/a.png\""));
    }
}
