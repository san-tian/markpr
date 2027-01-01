use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::process::Command;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::config::AppConfig;
use crate::error::{AppError, Result};
use crate::gitea::{GiteaClient, TreeEntry};
use crate::markdown::TocEntry;

const MAX_PROJECT_FILES: usize = 200;
const MAX_SINGLE_FILE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_CACHED_PDFS: usize = 48;
const COMPILE_TIMEOUT_SECS: u64 = 60;
const MAX_ASSET_FETCH_CONCURRENCY: usize = 12;

static COMPILE_SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();

fn compile_semaphore() -> &'static Semaphore {
    COMPILE_SEMAPHORE.get_or_init(|| Semaphore::new(2))
}

pub fn is_latex_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".tex") || lower.ends_with(".latex")
}

fn is_latex_asset_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    let exts = [
        ".tex", ".latex", ".bib", ".bst", ".cls", ".sty", ".def", ".cfg", ".clo", ".bbx", ".cbx",
        ".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg", ".tikz", ".pgf", ".csv", ".dat",
    ];
    exts.iter().any(|e| lower.ends_with(e))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatexDiagnostic {
    pub severity: String,
    pub file: Option<String>,
    pub line: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatexCompileResult {
    pub ok: bool,
    pub pdf_id: Option<String>,
    pub pdf_url: Option<String>,
    pub page_count: usize,
    pub compile_ms: u64,
    pub cached: bool,
    pub root_path: String,
    pub warnings: Vec<LatexDiagnostic>,
    pub errors: Vec<LatexDiagnostic>,
    pub log: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct CachedPdfMeta {
    page_count: usize,
    root_path: String,
    warnings: Vec<LatexDiagnostic>,
    log: String,
}

/// Locate the Tectonic binary either from explicit config, `PATH`, or common install locations.
pub fn find_latex_compiler(cfg: &AppConfig) -> Option<PathBuf> {
    if let Some(ref custom) = cfg.tectonic_bin {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("tectonic");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for fallback in ["/usr/local/bin/tectonic", "/usr/bin/tectonic"] {
        let p = PathBuf::from(fallback);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Resolve the XDG_CACHE_HOME value for Tectonic from config or default environment.
fn resolve_tectonic_xdg_cache(cfg: &AppConfig) -> Option<PathBuf> {
    let raw = cfg.tectonic_cache_dir.as_deref()?;
    let p = PathBuf::from(raw);
    // Tectonic looks in `$XDG_CACHE_HOME/tectonic` (or `Tectonic` on some platforms).
    // If user pointed directly at `.../tectonic` (contains `bundles` or `formats`), pass its parent.
    if p.join("bundles").is_dir() || p.join("formats").is_dir() {
        return p.parent().map(Path::to_path_buf);
    }
    if p.file_name().and_then(|s| s.to_str()) == Some("tectonic") {
        return p.parent().map(Path::to_path_buf);
    }
    Some(p)
}

/// Strip `%` comments on a single TeX line while keeping escaped `\%`.
fn strip_tex_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'%' {
            return &line[..i];
        }
        i += 1;
    }
    line
}

/// Parse a balanced `{...}` group starting at `start` (which must point to `{`).
fn parse_balanced_braces(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    if *bytes.get(start)? != b'{' {
        return None;
    }
    let mut depth = 0usize;
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some((s[start + 1..i].to_string(), i + 1));
            }
        }
        i += 1;
    }
    None
}

/// Lightly clean common inline LaTeX commands inside headings for readable sidebar TOC titles.
fn clean_tex_heading_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            // Check simple command name
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_alphabetic() {
                j += 1;
            }
            let cmd: String = chars[i + 1..j].iter().collect();
            if matches!(
                cmd.as_str(),
                "textbf" | "textit" | "emph" | "texttt" | "textrm" | "textsc" | "text" | "mathrm"
            ) {
                if j < chars.len() && chars[j] == '{' {
                    // Find matching closing brace in char slice
                    let mut depth = 0usize;
                    let mut k = j;
                    while k < chars.len() {
                        if chars[k] == '{' {
                            depth += 1;
                        } else if chars[k] == '}' {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        k += 1;
                    }
                    if k < chars.len() {
                        let inner: String = chars[j + 1..k].iter().collect();
                        out.push_str(&clean_tex_heading_text(&inner));
                        i = k + 1;
                        continue;
                    }
                }
            } else if cmd == "texorpdfstring" {
                // \texorpdfstring{tex}{pdf} -> keep second arg for clean text
                if j < chars.len() && chars[j] == '{' {
                    let rest: String = chars[j..].iter().collect();
                    if let Some((_, next_off)) = parse_balanced_braces(&rest, 0) {
                        if let Some((pdf_str, end_off)) = parse_balanced_braces(&rest, next_off) {
                            out.push_str(&pdf_str);
                            let consumed_chars = rest[..end_off].chars().count();
                            i = j + consumed_chars;
                            continue;
                        }
                    }
                }
            } else if cmd == "label" {
                if j < chars.len() && chars[j] == '{' {
                    let rest: String = chars[j..].iter().collect();
                    if let Some((_, next_off)) = parse_balanced_braces(&rest, 0) {
                        i = j + rest[..next_off].chars().count();
                        continue;
                    }
                }
            } else if cmd.is_empty() && j < chars.len() {
                // Escaped punctuation like \&, \%, \_, \~
                let escaped = chars[j];
                if matches!(escaped, '&' | '%' | '_' | '#' | '$' | '{' | '}') {
                    out.push(escaped);
                    i = j + 1;
                    continue;
                }
                if escaped == ',' || escaped == ' ' {
                    out.push(' ');
                    i = j + 1;
                    continue;
                }
            }
            out.push(c);
            i += 1;
        } else if c == '~' {
            out.push(' ');
            i += 1;
        } else if c == '$' {
            // Keep math text concise without raw $ delimiters
            i += 1;
        } else {
            out.push(c);
            i += 1;
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Extract outline entries (`\section`, `\subsection`, `\subsubsection`, etc.) with 1-based line numbers.
pub fn extract_latex_toc(source: &str) -> Vec<TocEntry> {
    let mut toc = Vec::new();
    let commands: [(&str, u8); 5] = [
        ("\\part", 1),
        ("\\chapter", 1),
        ("\\section", 2),
        ("\\subsection", 3),
        ("\\subsubsection", 4),
    ];

    for (idx, raw_line) in source.lines().enumerate() {
        let line_no = idx + 1;
        let line = strip_tex_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        // Special-case \begin{abstract}
        if line.starts_with("\\begin{abstract}") {
            toc.push(TocEntry {
                level: 2,
                text: "Abstract".to_string(),
                id: format!("tex-line-{line_no}"),
                line: line_no,
            });
            continue;
        }
        for (cmd, level) in commands {
            if let Some(pos) = line.find(cmd) {
                let after = &line[pos + cmd.len()..];
                let mut rest = after;
                if let Some(stripped) = rest.strip_prefix('*') {
                    rest = stripped;
                }
                // Ensure command boundary (not \sectionname)
                if rest
                    .chars()
                    .next()
                    .map(|c| c.is_ascii_alphabetic())
                    .unwrap_or(false)
                {
                    continue;
                }
                rest = rest.trim_start();
                // Skip optional [short title]
                if rest.starts_with('[') {
                    if let Some(close) = rest.find(']') {
                        rest = rest[close + 1..].trim_start();
                    }
                }
                if rest.starts_with('{') {
                    if let Some((title_raw, _)) = parse_balanced_braces(rest, 0) {
                        let clean = clean_tex_heading_text(&title_raw);
                        if !clean.is_empty() {
                            toc.push(TocEntry {
                                level,
                                text: clean,
                                id: format!("tex-line-{line_no}"),
                                line: line_no,
                            });
                        }
                    }
                }
                break;
            }
        }
    }
    toc
}

fn scan_pages_count_in_bytes(data: &[u8]) -> (usize, usize) {
    let mut max_count = 0usize;
    let mut leaf_count = 0usize;
    let mut search_from = 0usize;

    while let Some(pos) = find_bytes(data, b"/Type", search_from) {
        let window_end = (pos + 240).min(data.len());
        let window = &data[pos..window_end];

        // Skip whitespace after `/Type`
        let mut idx = 5;
        while idx < window.len() && window[idx].is_ascii_whitespace() {
            idx += 1;
        }
        let after_type = &window[idx..];

        if after_type.starts_with(b"/Pages")
            && !after_type
                .get(6)
                .map(|b| b.is_ascii_alphanumeric())
                .unwrap_or(false)
        {
            if let Some(cpos) = find_bytes(window, b"/Count", 0) {
                let mut d = cpos + 6;
                while d < window.len() && window[d].is_ascii_whitespace() {
                    d += 1;
                }
                let start = d;
                while d < window.len() && window[d].is_ascii_digit() {
                    d += 1;
                }
                if d > start {
                    if let Ok(s) = std::str::from_utf8(&window[start..d]) {
                        if let Ok(n) = s.parse::<usize>() {
                            if n > max_count {
                                max_count = n;
                            }
                        }
                    }
                }
            }
        } else if after_type.starts_with(b"/Page")
            && !after_type
                .get(5)
                .map(|b| b.is_ascii_alphanumeric())
                .unwrap_or(false)
        {
            leaf_count += 1;
        }

        search_from = pos + 5;
    }

    (max_count, leaf_count)
}

fn find_bytes(haystack: &[u8], needle: &[u8], start: usize) -> Option<usize> {
    if needle.is_empty() || start + needle.len() > haystack.len() {
        return None;
    }
    haystack[start..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| start + p)
}

/// Count pages in a PDF byte slice, supporting both plain PDFs and PDF 1.5 compressed
/// object streams (`/ObjStm` with zlib `/FlateDecode`, as emitted by Tectonic / xdvipdfmx).
pub fn count_pdf_pages(pdf_bytes: &[u8]) -> usize {
    let (mut max_count, mut leaf_count) = scan_pages_count_in_bytes(pdf_bytes);

    // Also inspect zlib-compressed streams (where xdvipdfmx stores /Type/Pages/Count N)
    let mut cursor = 0usize;
    while let Some(spos) = find_bytes(pdf_bytes, b"stream", cursor) {
        let mut data_start = spos + 6;
        if pdf_bytes.get(data_start) == Some(&b'\r') {
            data_start += 1;
        }
        if pdf_bytes.get(data_start) == Some(&b'\n') {
            data_start += 1;
        } else {
            cursor = spos + 6;
            continue;
        }
        let Some(epos) = find_bytes(pdf_bytes, b"endstream", data_start) else {
            break;
        };
        let raw_stream = &pdf_bytes[data_start..epos];
        // Zlib streams usually start with 0x78; limit decompression to avoid large embedded images
        if raw_stream.len() >= 6 && raw_stream.len() <= 256 * 1024 && raw_stream[0] == 0x78 {
            let mut dec = ZlibDecoder::new(raw_stream);
            let mut out = Vec::new();
            if dec.by_ref().take(512 * 1024).read_to_end(&mut out).is_ok() {
                if find_bytes(&out, b"/Page", 0).is_some() {
                    let (mc, lc) = scan_pages_count_in_bytes(&out);
                    if mc > max_count {
                        max_count = mc;
                    }
                    leaf_count += lc;
                }
            }
        }
        cursor = epos + 9;
    }

    if max_count > 0 {
        max_count
    } else {
        leaf_count
    }
}

/// Parse Tectonic compiler output into structured errors and deduplicated warnings.
pub fn parse_tectonic_diagnostics(log: &str) -> (Vec<LatexDiagnostic>, Vec<LatexDiagnostic>) {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut seen_warn = HashSet::new();
    let mut seen_err = HashSet::new();

    for raw in log.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("error:") {
            let msg = rest.trim().to_string();
            if seen_err.insert(msg.clone()) {
                let (file, line_no, clean_msg) = split_file_line_prefix(&msg);
                errors.push(LatexDiagnostic {
                    severity: "error".to_string(),
                    file,
                    line: line_no,
                    message: clean_msg,
                });
            }
        } else if let Some(rest) = line.strip_prefix("warning:") {
            let msg = rest.trim().to_string();
            if msg.starts_with("warnings were issued") || msg.starts_with("Fontconfig") {
                continue;
            }
            if seen_warn.insert(msg.clone()) {
                let (file, line_no, clean_msg) = split_file_line_prefix(&msg);
                warnings.push(LatexDiagnostic {
                    severity: "warning".to_string(),
                    file,
                    line: line_no,
                    message: clean_msg,
                });
            }
        } else if line.starts_with("!") {
            let msg = line.trim_start_matches('!').trim().to_string();
            if !msg.is_empty() && seen_err.insert(msg.clone()) {
                errors.push(LatexDiagnostic {
                    severity: "error".to_string(),
                    file: None,
                    line: None,
                    message: msg,
                });
            }
        } else if let Some(rest) = line.strip_prefix("l.") {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(n) = digits.parse::<usize>() {
                if let Some(last) = errors.last_mut() {
                    if last.line.is_none() {
                        last.line = Some(n);
                    }
                }
            }
        }
    }

    (errors, warnings)
}

fn split_file_line_prefix(msg: &str) -> (Option<String>, Option<usize>, String) {
    // Tectonic often formats diagnostics as: `path/to/file.tex:42: Overfull \hbox ...`
    let mut parts = msg.splitn(3, ':');
    if let (Some(p1), Some(p2), Some(p3)) = (parts.next(), parts.next(), parts.next()) {
        if let Ok(line_no) = p2.trim().parse::<usize>() {
            let file = p1.trim();
            if !file.is_empty() && !file.contains(' ') {
                return (Some(file.to_string()), Some(line_no), p3.trim().to_string());
            }
        }
    }
    (None, None, msg.to_string())
}

fn sanitize_rel_path(rel: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn is_valid_hex_id(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn parent_dir_str(path: &str) -> &str {
    path.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

async fn resolve_root_tex(
    client: &GiteaClient,
    owner: &str,
    repo: &str,
    git_ref: &str,
    path: &str,
    content_override: Option<&str>,
    tree: &[TreeEntry],
) -> Result<String> {
    // 1. If the current file itself declares \documentclass, it is the root document.
    let current_text = match content_override {
        Some(s) => s.to_string(),
        None => client
            .get_file(owner, repo, path, Some(git_ref))
            .await
            .map(|f| f.content)
            .unwrap_or_default(),
    };
    if current_text.contains("\\documentclass") {
        return Ok(path.to_string());
    }

    // 2. Otherwise search candidate `.tex` files in the same directory or parent directory.
    let dir = parent_dir_str(path);
    let parent = parent_dir_str(dir);
    let mut candidates: Vec<&TreeEntry> = tree
        .iter()
        .filter(|e| {
            e.entry_type == "blob"
                && is_latex_path(&e.path)
                && e.path != path
                && (parent_dir_str(&e.path) == dir || parent_dir_str(&e.path) == parent)
        })
        .collect();

    // Prioritize `main.tex` / `paper.tex` / `root.tex`
    candidates.sort_by_key(|e| {
        let name = e.path.rsplit('/').next().unwrap_or("").to_lowercase();
        if name == "main.tex" {
            0
        } else if name.contains("paper") || name == "root.tex" {
            1
        } else {
            2
        }
    });

    for cand in candidates.into_iter().take(8) {
        if let Ok(f) = client.get_file(owner, repo, &cand.path, Some(git_ref)).await {
            if f.content.contains("\\documentclass") {
                return Ok(cand.path.clone());
            }
        }
    }

    Ok(path.to_string())
}

fn prune_pdf_cache(pdf_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(pdf_dir) else {
        return;
    };
    let mut pdfs: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("pdf"))
        .map(|e| {
            let mtime = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            (mtime, e.path())
        })
        .collect();
    if pdfs.len() <= MAX_CACHED_PDFS {
        return;
    }
    pdfs.sort_by_key(|(t, _)| *t);
    let to_remove = pdfs.len() - MAX_CACHED_PDFS;
    for (_, path) in pdfs.into_iter().take(to_remove) {
        let _ = std::fs::remove_file(&path);
        let meta = path.with_extension("meta.json");
        let _ = std::fs::remove_file(meta);
    }
}

pub fn read_cached_pdf(cfg: &AppConfig, pdf_id: &str) -> Result<Vec<u8>> {
    if !is_valid_hex_id(pdf_id, 64) {
        return Err(AppError::BadRequest("Invalid PDF identifier".into()));
    }
    let pdf_path = Path::new(&cfg.latex_work_dir)
        .join("pdfs")
        .join(format!("{pdf_id}.pdf"));
    std::fs::read(&pdf_path).map_err(|_| AppError::NotFound("Compiled PDF not found or expired".into()))
}

#[allow(clippy::too_many_arguments)]
pub async fn compile_repo_latex(
    cfg: &AppConfig,
    client: &GiteaClient,
    owner: &str,
    repo: &str,
    git_ref: &str,
    path: &str,
    content_override: Option<String>,
    root_path_override: Option<String>,
) -> Result<LatexCompileResult> {
    let compiler = find_latex_compiler(cfg).ok_or_else(|| {
        AppError::BadRequest(
            "LaTeX compiler (tectonic) is not installed on this MarkPR server".into(),
        )
    })?;

    let started = Instant::now();
    let clean_path = path.trim().trim_start_matches('/');
    if clean_path.is_empty() {
        return Err(AppError::BadRequest("Missing LaTeX file path".into()));
    }

    let tree = client.get_tree(owner, repo, git_ref).await?;
    let root_path = match root_path_override
        .map(|s| s.trim().trim_start_matches('/').to_string())
        .filter(|s| !s.is_empty())
    {
        Some(p) => p,
        None => {
            resolve_root_tex(
                client,
                owner,
                repo,
                git_ref,
                clean_path,
                content_override.as_deref(),
                &tree,
            )
            .await?
        }
    };

    // Scope assets to the parent directory of root_path (so `../figures/` works cleanly),
    // or root_dir if root_path is at repo root.
    let root_dir = parent_dir_str(&root_path);
    let scope_dir = if root_dir.is_empty() {
        ""
    } else {
        parent_dir_str(root_dir)
    };
    let scope_prefix = if scope_dir.is_empty() {
        String::new()
    } else {
        format!("{scope_dir}/")
    };

    let mut project_files: Vec<&TreeEntry> = tree
        .iter()
        .filter(|e| {
            e.entry_type == "blob"
                && e.size <= MAX_SINGLE_FILE_BYTES
                && is_latex_asset_path(&e.path)
                && (scope_prefix.is_empty() || e.path.starts_with(&scope_prefix))
        })
        .collect();
    project_files.sort_by(|a, b| a.path.cmp(&b.path));
    if project_files.len() > MAX_PROJECT_FILES {
        project_files.truncate(MAX_PROJECT_FILES);
    }

    // Compute deterministic compile hash for PDF caching
    let mut hash_input = Sha256::new();
    hash_input.update(b"markpr-latex-v1\n");
    hash_input.update(root_path.as_bytes());
    hash_input.update(b"\n");
    let mut override_matched = false;
    for entry in &project_files {
        hash_input.update(entry.path.as_bytes());
        hash_input.update(b":");
        if entry.path == clean_path {
            if let Some(ref ov) = content_override {
                override_matched = true;
                hash_input.update(sha256_hex(ov.as_bytes()).as_bytes());
            } else {
                hash_input.update(entry.sha.as_bytes());
            }
        } else {
            hash_input.update(entry.sha.as_bytes());
        }
        hash_input.update(b"\n");
    }
    if !override_matched {
        if let Some(ref ov) = content_override {
            hash_input.update(clean_path.as_bytes());
            hash_input.update(b":");
            hash_input.update(sha256_hex(ov.as_bytes()).as_bytes());
            hash_input.update(b"\n");
        }
    }
    let digest = hash_input.finalize();
    let mut compile_hash = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut compile_hash, "{b:02x}");
    }

    let base_dir = Path::new(&cfg.latex_work_dir);
    let blobs_dir = base_dir.join("blobs");
    let pdfs_dir = base_dir.join("pdfs");
    let work_root = base_dir.join("work");
    std::fs::create_dir_all(&blobs_dir)
        .map_err(|e| AppError::Internal(format!("Cannot create LaTeX blob cache: {e}")))?;
    std::fs::create_dir_all(&pdfs_dir)
        .map_err(|e| AppError::Internal(format!("Cannot create LaTeX PDF cache: {e}")))?;
    std::fs::create_dir_all(&work_root)
        .map_err(|e| AppError::Internal(format!("Cannot create LaTeX work dir: {e}")))?;

    let cached_pdf_path = pdfs_dir.join(format!("{compile_hash}.pdf"));
    let cached_meta_path = pdfs_dir.join(format!("{compile_hash}.meta.json"));
    if cached_pdf_path.is_file() && cached_meta_path.is_file() {
        if let Ok(meta_str) = std::fs::read_to_string(&cached_meta_path) {
            if let Ok(meta) = serde_json::from_str::<CachedPdfMeta>(&meta_str) {
                return Ok(LatexCompileResult {
                    ok: true,
                    pdf_id: Some(compile_hash.clone()),
                    pdf_url: Some(format!("/api/latex/pdf/{compile_hash}")),
                    page_count: meta.page_count,
                    compile_ms: started.elapsed().as_millis() as u64,
                    cached: true,
                    root_path: meta.root_path,
                    warnings: meta.warnings,
                    errors: Vec::new(),
                    log: meta.log,
                });
            }
        }
    }

    // Create isolated temporary workspace for this compilation run
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let run_dir = work_root.join(format!("run-{}-{}", &compile_hash[..12], nanos));
    let out_dir = run_dir.join("__out__");
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| AppError::Internal(format!("Cannot create compile directory: {e}")))?;

    // Guard to always clean up run_dir on drop
    struct CleanupGuard(PathBuf);
    impl Drop for CleanupGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = CleanupGuard(run_dir.clone());

    // Materialize project files (fetching missing blobs concurrently with bounded fan-out)
    let mut to_link: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut missing_sha_blobs: HashMap<String, (String, PathBuf)> = HashMap::new();
    let mut direct_downloads: Vec<(String, PathBuf)> = Vec::new();

    for entry in &project_files {
        let Some(rel) = sanitize_rel_path(&entry.path) else {
            continue;
        };
        let dest = run_dir.join(&rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::Internal(format!("Cannot create parent dir: {e}")))?;
        }

        if entry.path == clean_path {
            if let Some(ref ov) = content_override {
                std::fs::write(&dest, ov.as_bytes())
                    .map_err(|e| AppError::Internal(format!("Failed writing draft TeX: {e}")))?;
                continue;
            }
        }

        let valid_sha = entry.sha.len() >= 16
            && entry
                .sha
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'));
        if valid_sha {
            let blob_path = blobs_dir.join(&entry.sha);
            if !blob_path.is_file() {
                missing_sha_blobs
                    .entry(entry.sha.clone())
                    .or_insert_with(|| (entry.path.clone(), blob_path.clone()));
            }
            to_link.push((blob_path, dest));
        } else {
            direct_downloads.push((entry.path.clone(), dest));
        }
    }

    if !missing_sha_blobs.is_empty() || !direct_downloads.is_empty() {
        let fetch_sem = Arc::new(Semaphore::new(MAX_ASSET_FETCH_CONCURRENCY));
        let mut join_set: JoinSet<Result<()>> = JoinSet::new();

        for (sha, (asset_path, blob_path)) in missing_sha_blobs {
            let sem = fetch_sem.clone();
            let cli = client.clone();
            let own = owner.to_string();
            let rep = repo.to_string();
            let gref = git_ref.to_string();
            let bdir = blobs_dir.clone();
            join_set.spawn(async move {
                let _permit = sem
                    .acquire_owned()
                    .await
                    .map_err(|_| AppError::Internal("Asset fetch semaphore closed".into()))?;
                let (bytes, _) = cli
                    .get_raw_bytes(&own, &rep, &asset_path, Some(&gref))
                    .await?;
                let tmp_blob = bdir.join(format!("{sha}.tmp-{nanos}"));
                std::fs::write(&tmp_blob, &bytes)
                    .map_err(|e| AppError::Internal(format!("Failed caching asset blob: {e}")))?;
                let _ = std::fs::rename(&tmp_blob, &blob_path);
                Ok(())
            });
        }

        for (asset_path, dest) in direct_downloads {
            let sem = fetch_sem.clone();
            let cli = client.clone();
            let own = owner.to_string();
            let rep = repo.to_string();
            let gref = git_ref.to_string();
            join_set.spawn(async move {
                let _permit = sem
                    .acquire_owned()
                    .await
                    .map_err(|_| AppError::Internal("Asset fetch semaphore closed".into()))?;
                let (bytes, _) = cli
                    .get_raw_bytes(&own, &rep, &asset_path, Some(&gref))
                    .await?;
                std::fs::write(&dest, &bytes)
                    .map_err(|e| AppError::Internal(format!("Failed writing asset: {e}")))?;
                Ok(())
            });
        }

        while let Some(joined) = join_set.join_next().await {
            joined.map_err(|e| AppError::Internal(format!("Asset fetch task failed: {e}")))??;
        }
    }

    for (blob_path, dest) in to_link {
        if std::fs::hard_link(&blob_path, &dest).is_err() {
            std::fs::copy(&blob_path, &dest)
                .map_err(|e| AppError::Internal(format!("Failed linking cached asset: {e}")))?;
        }
    }

    // Also write content_override if clean_path is a new/uncommitted file not yet in tree
    if !override_matched {
        if let Some(ref ov) = content_override {
            if let Some(rel) = sanitize_rel_path(clean_path) {
                let dest = run_dir.join(&rel);
                if let Some(parent) = dest.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                std::fs::write(&dest, ov.as_bytes())
                    .map_err(|e| AppError::Internal(format!("Failed writing unsaved TeX: {e}")))?;
            }
        }
    }

    let Some(root_rel) = sanitize_rel_path(&root_path) else {
        return Err(AppError::BadRequest("Invalid LaTeX root path".into()));
    };
    let root_abs = run_dir.join(&root_rel);
    if !root_abs.is_file() {
        return Err(AppError::NotFound(format!(
            "LaTeX root file not found: {root_path}"
        )));
    }

    // Acquire concurrency permit so multiple edits do not starve CPU
    let _permit = compile_semaphore()
        .acquire()
        .await
        .map_err(|_| AppError::Internal("LaTeX compiler queue closed".into()))?;

    let mut cmd = Command::new(&compiler);
    cmd.arg("-X").arg("compile").arg("--untrusted");
    if cfg.tectonic_offline {
        cmd.arg("-C");
    }
    cmd.arg("--outdir").arg(&out_dir).arg(&root_abs);
    if let Some(root_parent) = root_abs.parent() {
        cmd.current_dir(root_parent);
    }
    if let Some(xdg_cache) = resolve_tectonic_xdg_cache(cfg) {
        cmd.env("XDG_CACHE_HOME", xdg_cache);
    }
    cmd.kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(COMPILE_TIMEOUT_SECS), cmd.output())
        .await
        .map_err(|_| {
            AppError::Upstream(
                504,
                format!("LaTeX compilation timed out after {COMPILE_TIMEOUT_SECS}s"),
            )
        })?
        .map_err(|e| AppError::Internal(format!("Failed spawning tectonic: {e}")))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined_log = if stdout.is_empty() {
        stderr.into_owned()
    } else if stderr.is_empty() {
        stdout.into_owned()
    } else {
        format!("{stdout}\n{stderr}")
    };

    let (mut errors, warnings) = parse_tectonic_diagnostics(&combined_log);
    let stem = root_abs
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("main");
    let produced_pdf = out_dir.join(format!("{stem}.pdf"));

    if !output.status.success() || !produced_pdf.is_file() {
        if errors.is_empty() {
            errors.push(LatexDiagnostic {
                severity: "error".to_string(),
                file: Some(root_path.clone()),
                line: None,
                message: format!(
                    "Tectonic exited with status {}",
                    output.status.code().unwrap_or(-1)
                ),
            });
        }
        return Ok(LatexCompileResult {
            ok: false,
            pdf_id: None,
            pdf_url: None,
            page_count: 0,
            compile_ms: started.elapsed().as_millis() as u64,
            cached: false,
            root_path,
            warnings,
            errors,
            log: combined_log,
        });
    }

    let pdf_bytes = std::fs::read(&produced_pdf)
        .map_err(|e| AppError::Internal(format!("Failed reading compiled PDF: {e}")))?;
    let page_count = count_pdf_pages(&pdf_bytes);

    // Atomically write PDF and metadata into cache
    let tmp_pdf = pdfs_dir.join(format!("{compile_hash}.pdf.tmp-{nanos}"));
    std::fs::write(&tmp_pdf, &pdf_bytes)
        .map_err(|e| AppError::Internal(format!("Failed caching compiled PDF: {e}")))?;
    let _ = std::fs::rename(&tmp_pdf, &cached_pdf_path);

    let meta = CachedPdfMeta {
        page_count,
        root_path: root_path.clone(),
        warnings: warnings.clone(),
        log: combined_log.clone(),
    };
    if let Ok(meta_json) = serde_json::to_string(&meta) {
        let tmp_meta = pdfs_dir.join(format!("{compile_hash}.meta.tmp-{nanos}"));
        let _ = std::fs::write(&tmp_meta, meta_json);
        let _ = std::fs::rename(&tmp_meta, &cached_meta_path);
    }
    prune_pdf_cache(&pdfs_dir);

    Ok(LatexCompileResult {
        ok: true,
        pdf_id: Some(compile_hash.clone()),
        pdf_url: Some(format!("/api/latex/pdf/{compile_hash}")),
        page_count,
        compile_ms: started.elapsed().as_millis() as u64,
        cached: false,
        root_path,
        warnings,
        errors: Vec::new(),
        log: combined_log,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_latex_outline_and_strips_comments() {
        let tex = r#"
\documentclass[10pt,twocolumn]{article}
\begin{document}
\begin{abstract}
Hello world.
\end{abstract}
% \section{Commented Out}
\section{Introduction}
Some text.
\subsection[Short Title]{Reaction Latency in \textbf{Asynchronous} VLA}
\subsubsection*{Implementation Details}
\end{document}
"#;
        let toc = extract_latex_toc(tex);
        assert_eq!(toc.len(), 4);
        assert_eq!(toc[0].text, "Abstract");
        assert_eq!(toc[1].text, "Introduction");
        assert_eq!(toc[1].line, 8);
        assert_eq!(toc[2].text, "Reaction Latency in Asynchronous VLA");
        assert_eq!(toc[2].level, 3);
        assert_eq!(toc[3].text, "Implementation Details");
        assert_eq!(toc[3].level, 4);
    }

    #[test]
    fn counts_pdf_pages_from_pages_dict() {
        let fake_pdf = b"%PDF-1.5\n1 0 obj\n<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 12 >>\nendobj\n";
        assert_eq!(count_pdf_pages(fake_pdf), 12);

        // Also test binary non-UTF-8 bytes after /Type (must never panic on char boundaries)
        let mut binary_pdf = Vec::from(&b"%PDF-1.5\n/Type /Catalog "[..]);
        binary_pdf.extend_from_slice(&[0xff; 300]);
        binary_pdf.extend_from_slice(b"\n<</Type/Pages/Count 19>>");
        assert_eq!(count_pdf_pages(&binary_pdf), 19);
    }

    #[test]
    fn parses_tectonic_warnings_and_errors() {
        let log = "\
note: Running TeX ...
warning: main.tex:42: Overfull \\hbox (12.4pt too wide) in paragraph
warning: main.tex:42: Overfull \\hbox (12.4pt too wide) in paragraph
error: main.tex:88: Undefined control sequence \\foo
";
        let (errors, warnings) = parse_tectonic_diagnostics(log);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].file.as_deref(), Some("main.tex"));
        assert_eq!(warnings[0].line, Some(42));
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].line, Some(88));
    }
}
