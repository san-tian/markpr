export type ForgeProvider = 'gitea' | 'github';

export interface ServerConfig {
  version: string;
  default_gitea_url: string;
  allow_custom_url: boolean;
  has_default_token: boolean;
  has_default_github_token?: boolean;
  latex_available?: boolean;
}

export interface GiteaConnection {
  url: string;
  token: string;
  provider?: ForgeProvider;
}

export interface GiteaUser {
  id: number;
  login: string;
  full_name: string;
  avatar_url: string;
}

export interface GiteaRepo {
  id: number;
  name: string;
  full_name: string;
  description: string;
  private: boolean;
  default_branch: string;
  html_url: string;
  updated_at: string;
  owner: GiteaUser;
}

export interface GiteaBranch {
  name: string;
  protected: boolean;
}

export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree' | string;
  size: number;
  sha: string;
}

export interface TocEntry {
  level: number;
  text: string;
  id: string;
  line: number;
}

export interface RenderedMarkdown {
  html: string;
  toc: TocEntry[];
  line_count: number;
}

export interface FileContent {
  name: string;
  path: string;
  sha: string;
  size: number;
  html_url: string;
  content: string;
}

export interface FileResponse {
  file: FileContent;
  is_markdown: boolean;
  is_latex?: boolean;
  is_html?: boolean;
  rendered: RenderedMarkdown | null;
  latex_toc?: TocEntry[] | null;
  html_toc?: TocEntry[] | null;
}

export interface LatexDiagnostic {
  severity: 'error' | 'warning' | string;
  file?: string | null;
  line?: number | null;
  message: string;
}

export interface LatexCompileResult {
  ok: boolean;
  pdf_id: string | null;
  pdf_url: string | null;
  page_count: number;
  compile_ms: number;
  cached: boolean;
  root_path: string;
  warnings: LatexDiagnostic[];
  errors: LatexDiagnostic[];
  log: string;
}

export interface PrBranchRef {
  label: string;
  ref: string;
  sha: string;
}

export interface GiteaPullRequest {
  id: number;
  number: number;
  title: string;
  body: string;
  state: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean;
  comments: number;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: GiteaUser;
  head: PrBranchRef;
  base: PrBranchRef;
}

export interface GiteaPullFile {
  filename: string;
  previous_filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
}

export interface GiteaPullCommit {
  sha: string;
  created: string;
  commit: { message: string };
  author?: GiteaUser | null;
}

export interface GiteaPullReview {
  id: number;
  body: string;
  state: string;
  commit_id: string;
  submitted_at: string;
  user?: GiteaUser | null;
}

export interface PullDetailResponse {
  pr: GiteaPullRequest;
  files: GiteaPullFile[];
  commits: GiteaPullCommit[];
  reviews: GiteaPullReview[];
  conversation_count: number;
  last_reviewed_commit: string | null;
}

export interface InlineSpan {
  text: string;
  emphasized: boolean;
}

export interface SourceDiffLine {
  kind: 'equal' | 'delete' | 'insert';
  old_line: number | null;
  new_line: number | null;
  spans: InlineSpan[];
}

export interface SourceDiffHunk {
  header: string;
  old_start: number;
  new_start: number;
  lines: SourceDiffLine[];
}

export interface RichDiffBlock {
  id: number;
  status: 'unchanged' | 'added' | 'removed' | 'modified';
  old_line_start: number | null;
  old_line_end: number | null;
  new_line_start: number | null;
  new_line_end: number | null;
  section?: string | null;
  html: string;
}

export interface PreviewHighlight {
  id: number;
  kind: 'added' | 'modified' | string;
  new_line_start: number;
  new_line_end: number;
  section?: string | null;
  text: string;
  anchors: string[];
  starts_with_dynamic: boolean;
  ends_with_dynamic: boolean;
  context_before?: string | null;
  context_after?: string | null;
  is_figure?: boolean;
  asset_path?: string | null;
}

export interface DiffResult {
  stats: { additions: number; deletions: number };
  hunks: SourceDiffHunk[];
  rich_blocks: RichDiffBlock[];
  preview_highlights?: PreviewHighlight[];
}

export interface PullDiffResponse {
  path: string;
  base_ref: string;
  head_ref: string;
  head_branch: string;
  new_sha: string;
  old_content: string;
  new_content: string;
  is_latex?: boolean;
  is_html?: boolean;
  is_binary?: boolean;
  is_image?: boolean;
  old_image_url?: string | null;
  new_image_url?: string | null;
  rendered_new: RenderedMarkdown;
  latex_toc?: TocEntry[] | null;
  html_toc?: TocEntry[] | null;
  diff: DiffResult;
}

export interface GiteaLabel {
  id: number;
  name: string;
  color: string;
}

export interface GiteaIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: string;
  comments: number;
  html_url: string;
  created_at: string;
  updated_at: string;
  labels: GiteaLabel[];
  user: GiteaUser;
}

export interface UnifiedAnnotation {
  id: string;
  source: 'pr_review' | 'pr_comment' | 'issue' | 'issue_comment' | string;
  issue_or_pr: number;
  path: string;
  line_start: number;
  line_end: number;
  quote: string;
  kind: string;
  body: string;
  author: string;
  avatar_url: string;
  created_at: string;
  resolved: boolean;
  html_url: string;
}

export interface AnnotationsResponse {
  annotations: UnifiedAnnotation[];
  agent_prompt: string;
}

export interface HighlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface PdfHighlightRect {
  page: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StagedAnnotation {
  id: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  quote: string;
  prefix: string;
  suffix: string;
  body: string;
  createdAt: string;
  pdfHighlights?: PdfHighlightRect[];
}

export interface SelectionDraft {
  lineStart: number;
  lineEnd: number;
  quote: string;
  prefix: string;
  suffix: string;
  rect: { top: number; bottom: number; left: number; width: number };
  highlights?: HighlightRect[];
  pdfHighlights?: PdfHighlightRect[];
  onOldLine?: boolean;
}
