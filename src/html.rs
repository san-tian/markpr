use std::collections::HashMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

use crate::error::{AppError, Result};
use crate::markdown::TocEntry;

pub fn is_html_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

/// Decode a preview path ref segment.
/// Supports plain refs (e.g. `main`, commit SHAs) as well as `b64~<base64url>`
/// for branch names containing `/` or special characters that reverse proxies might normalize.
pub fn decode_preview_ref(raw_ref: &str) -> Result<String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("Missing preview git ref".into()));
    }
    if let Some(encoded) = trimmed.strip_prefix("b64~") {
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| AppError::BadRequest("Invalid encoded preview git ref".into()))?;
        let decoded = String::from_utf8(bytes)
            .map_err(|_| AppError::BadRequest("Invalid UTF-8 preview git ref".into()))?;
        if decoded.trim().is_empty() {
            return Err(AppError::BadRequest("Empty preview git ref".into()));
        }
        return Ok(decoded);
    }
    Ok(trimmed.to_string())
}

/// Determine an accurate browser-usable Content-Type for repo preview assets,
/// overriding Gitea's generic `text/plain` or `application/octet-stream` headers.
pub fn infer_preview_content_type(path: &str, upstream_ct: &str) -> String {
    let lower = path.to_ascii_lowercase();
    let forced = if lower.ends_with(".html") || lower.ends_with(".htm") {
        Some("text/html; charset=utf-8")
    } else if lower.ends_with(".css") {
        Some("text/css; charset=utf-8")
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        Some("application/javascript; charset=utf-8")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else if lower.ends_with(".json") {
        Some("application/json; charset=utf-8")
    } else if lower.ends_with(".wasm") {
        Some("application/wasm")
    } else if lower.ends_with(".xml") {
        Some("application/xml; charset=utf-8")
    } else {
        None
    };

    if let Some(ct) = forced {
        return ct.to_string();
    }

    let upstream_mime = upstream_ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if upstream_mime.is_empty()
        || upstream_mime == "text/plain"
        || upstream_mime == "application/octet-stream"
    {
        let guessed = mime_guess::from_path(path).first_or_octet_stream();
        let guessed_str = guessed.to_string();
        if guessed_str != "application/octet-stream" {
            return guessed_str;
        }
    }

    if upstream_ct.trim().is_empty() {
        "application/octet-stream".to_string()
    } else {
        upstream_ct.to_string()
    }
}

pub fn should_sandbox_preview(path: &str, content_type: &str) -> bool {
    if is_html_path(path) {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".svg") || lower.ends_with(".xhtml") || lower.ends_with(".xml") {
        return true;
    }
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml"
    )
}

/// Extract a table of contents from `<h1>`..`<h6>` elements in raw HTML source,
/// ignoring `<script>`, `<style>`, and HTML comments.
pub fn extract_html_toc(source: &str) -> Vec<TocEntry> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let line_starts = compute_line_starts(source);
    let mut toc = Vec::new();
    let mut used_ids: HashMap<String, usize> = HashMap::new();
    let mut i = 0;

    while i < len {
        let Some(rel_lt) = source[i..].find('<') else {
            break;
        };
        let tag_start = i + rel_lt;

        // Skip HTML comments <!-- ... -->
        if source[tag_start..].starts_with("<!--") {
            if let Some(end_rel) = source[tag_start + 4..].find("-->") {
                i = tag_start + 4 + end_rel + 3;
                continue;
            } else {
                break;
            }
        }

        // Find end of opening tag respecting quoted attribute values
        let Some(tag_end) = find_tag_end(source, tag_start) else {
            break;
        };
        let tag_inner = &source[tag_start + 1..tag_end];
        let trimmed = tag_inner.trim_start();

        // Skip <script>...</script>, <style>...</style>, <template>...</template>
        if let Some(skip_tag) = match_skip_block_tag(trimmed) {
            i = skip_until_closing_tag(source, tag_end + 1, skip_tag);
            continue;
        }

        // Check for opening <h1..h6> tag
        if let Some((level, attrs)) = parse_heading_open_tag(trimmed) {
            let content_start = tag_end + 1;
            let close_pat = format!("</h{level}");
            if let Some((close_start, close_end)) =
                find_closing_heading_tag(source, content_start, &close_pat)
            {
                let inner_raw = &source[content_start..close_start];
                let plain = normalize_whitespace(&decode_basic_entities(&strip_tags(inner_raw)));
                if !plain.is_empty() {
                    let line = offset_to_line(&line_starts, tag_start);
                    let explicit_id = extract_attr_value(attrs, "id")
                        .map(|v| decode_basic_entities(&v).trim().to_string())
                        .filter(|v| !v.is_empty());
                    let base_id = explicit_id.unwrap_or_else(|| slugify(&plain));
                    let count = used_ids.entry(base_id.clone()).or_insert(0);
                    let id = if *count == 0 {
                        base_id
                    } else {
                        format!("{base_id}-{count}")
                    };
                    *count += 1;
                    toc.push(TocEntry {
                        level,
                        text: plain,
                        id,
                        line,
                    });
                }
                i = close_end;
                continue;
            }
        }

        i = tag_end + 1;
    }

    toc
}

fn compute_line_starts(s: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (idx, b) in s.bytes().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

fn offset_to_line(line_starts: &[usize], offset: usize) -> usize {
    line_starts.partition_point(|&off| off <= offset).max(1)
}

fn find_tag_end(source: &str, start: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'>' => return Some(i),
                _ => {}
            },
        }
        i += 1;
    }
    None
}

fn match_skip_block_tag(trimmed: &str) -> Option<&'static str> {
    let bytes = trimmed.as_bytes();
    for name in ["script", "style", "template"] {
        if bytes
            .get(..name.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(name.as_bytes()))
        {
            let next = bytes.get(name.len()).copied();
            if next.is_none() || matches!(next, Some(b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'>')) {
                return Some(name);
            }
        }
    }
    None
}

fn skip_until_closing_tag(source: &str, from: usize, tag_name: &str) -> usize {
    let bytes = source.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        let Some(rel) = source[i..].find("</") else {
            return bytes.len();
        };
        let pos = i + rel;
        let rest = &source[pos + 2..];
        if rest
            .as_bytes()
            .get(..tag_name.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(tag_name.as_bytes()))
        {
            let next = rest.as_bytes().get(tag_name.len()).copied();
            if matches!(next, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')) {
                if let Some(end_rel) = rest.find('>') {
                    return pos + 2 + end_rel + 1;
                }
                return bytes.len();
            }
        }
        i = pos + 2;
    }
    bytes.len()
}

fn parse_heading_open_tag(trimmed: &str) -> Option<(u8, &str)> {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 2 {
        return None;
    }
    if !(bytes[0] == b'h' || bytes[0] == b'H') {
        return None;
    }
    let digit = bytes[1];
    if !(b'1'..=b'6').contains(&digit) {
        return None;
    }
    let next = bytes.get(2).copied();
    if next.is_some() && !matches!(next, Some(b' ' | b'\t' | b'\r' | b'\n' | b'/')) {
        return None;
    }
    let attrs = &trimmed[2..];
    // Skip self-closing headings like <h1/>
    if attrs.trim_end().ends_with('/') {
        return None;
    }
    Some((digit - b'0', attrs))
}

fn find_closing_heading_tag(source: &str, from: usize, close_pat: &str) -> Option<(usize, usize)> {
    let mut i = from;
    while i < source.len() {
        let rel = source[i..].find("</")?;
        let pos = i + rel;
        let rest = &source[pos..];
        if rest
            .as_bytes()
            .get(..close_pat.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(close_pat.as_bytes()))
        {
            let after = rest.as_bytes().get(close_pat.len()).copied();
            if matches!(after, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')) {
                let end_rel = rest.find('>')?;
                return Some((pos, pos + end_rel + 1));
            }
        }
        i = pos + 2;
    }
    None
}

fn extract_attr_value(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let key = &attrs[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut val = None;
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let v_start = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                val = Some(&attrs[v_start..i]);
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let v_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'/' {
                    i += 1;
                }
                val = Some(&attrs[v_start..i]);
            }
        }
        if key.eq_ignore_ascii_case(name) {
            return val.map(|s| s.to_string());
        }
        if i == key_start {
            i += 1;
        }
    }
    None
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    let mut quote: Option<char> = None;
    for ch in s.chars() {
        if in_tag {
            match quote {
                Some(q) if ch == q => quote = None,
                None if ch == '"' || ch == '\'' => quote = Some(ch),
                None if ch == '>' => in_tag = false,
                _ => {}
            }
        } else if ch == '<' {
            in_tag = true;
            quote = None;
        } else {
            out.push(ch);
        }
    }
    out
}

fn decode_basic_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let ent = &after[..semi];
                let decoded = match ent {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" | "#39" | "#x27" | "#X27" => Some("'".to_string()),
                    "nbsp" => Some(" ".to_string()),
                    "mdash" => Some("—".to_string()),
                    "ndash" => Some("–".to_string()),
                    _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                        u32::from_str_radix(&ent[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string())
                    }
                    _ if ent.starts_with('#') => ent[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string()),
                    _ => None,
                };
                if let Some(d) = decoded {
                    out.push_str(&d);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn normalize_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_html_extensions() {
        assert!(is_html_path("report.html"));
        assert!(is_html_path("docs/INDEX.HTM"));
        assert!(!is_html_path("README.md"));
        assert!(!is_html_path("paper.tex"));
    }

    #[test]
    fn decodes_plain_and_base64_preview_refs() {
        assert_eq!(decode_preview_ref("main").unwrap(), "main");
        let encoded = format!("b64~{}", URL_SAFE_NO_PAD.encode("agent/html-report"));
        assert_eq!(decode_preview_ref(&encoded).unwrap(), "agent/html-report");
        assert!(decode_preview_ref("b64~!!!invalid!!!").is_err());
    }

    #[test]
    fn infers_web_asset_content_types() {
        assert_eq!(
            infer_preview_content_type("docs/report.html", "text/plain; charset=utf-8"),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            infer_preview_content_type("assets/app.css", "text/plain"),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            infer_preview_content_type("assets/app.js", "text/plain"),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            infer_preview_content_type("figures/diagram.svg", "text/plain"),
            "image/svg+xml"
        );
        assert_eq!(
            infer_preview_content_type("figures/plot.png", "image/png"),
            "image/png"
        );
    }

    #[test]
    fn extracts_toc_ignoring_script_style_and_comments() {
        let html = r#"<!doctype html>
<html>
<head>
  <title>Report</title>
  <style>/* <h1>Not a heading</h1> */</style>
  <script>const x = "<h2>Also not a heading</h2>";</script>
</head>
<body>
  <!-- <h3>Commented heading</h3> -->
  <h1 id="intro">实验总览 &amp; 结论</h1>
  <h2 class="sec"><span>2.1</span> Latency Breakdown</h2>
  <h2>
    Repeated Title
  </h2>
  <h2>Repeated Title</h2>
</body>
</html>
"#;
        let toc = extract_html_toc(html);
        assert_eq!(toc.len(), 4);
        assert_eq!(toc[0].level, 1);
        assert_eq!(toc[0].id, "intro");
        assert_eq!(toc[0].text, "实验总览 & 结论");
        assert_eq!(toc[0].line, 10);

        assert_eq!(toc[1].level, 2);
        assert_eq!(toc[1].text, "2.1 Latency Breakdown");
        assert_eq!(toc[1].line, 11);

        assert_eq!(toc[2].id, "repeated-title");
        assert_eq!(toc[3].id, "repeated-title-1");
    }

    #[test]
    fn extracts_toc_safely_with_multibyte_utf8_in_tags_and_ids() {
        let html = r#"<!doctype html>
<html>
<head>
  <script>const bad = "</中文标签>"; const also = "<h1>ignore</h1>";</script>
</head>
<body>
  <p>长上下文（<128K）+ 高并发（≥64）</p>
  <h2 id="先修基础为什么需要">先修基础</h2>
  <h3 id="问题剖析两层拷贝">问题剖析 <span></中></span> 详情</h3>
  <h1 id="从-lora-adapter">LoRA 结构</h1>
</body>
</html>
"#;
        let toc = extract_html_toc(html);
        assert_eq!(toc.len(), 3);
        assert_eq!(toc[0].level, 2);
        assert_eq!(toc[0].id, "先修基础为什么需要");
        assert_eq!(toc[0].text, "先修基础");

        assert_eq!(toc[1].level, 3);
        assert_eq!(toc[1].id, "问题剖析两层拷贝");
        assert_eq!(toc[1].text, "问题剖析 详情");

        assert_eq!(toc[2].level, 1);
        assert_eq!(toc[2].id, "从-lora-adapter");
        assert_eq!(toc[2].text, "LoRA 结构");
    }
}
