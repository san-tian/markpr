export type CenterMode = 'read' | 'edit' | 'diff';

export interface NavLocation {
  repo: string;
  ref?: string;
  path?: string;
  pr?: number;
  mode?: CenterMode;
}

export const STORAGE_LAST_NAV_KEY = 'markpr:lastLocation:v1';
export const STORAGE_REPO_NAV_KEY = 'markpr:repoLocations:v1';
const MAX_REPO_LOCATIONS = 60;

interface StoredRepoLocation {
  ref?: string;
  path?: string;
  pr?: number;
  mode?: CenterMode;
  updatedAt?: number;
}

function normalizeMode(raw: unknown): CenterMode | undefined {
  return raw === 'read' || raw === 'edit' || raw === 'diff' ? raw : undefined;
}

function normalizePr(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function normalizePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/^\/+/, '').trim();
  return clean || undefined;
}

function normalizeRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return clean || undefined;
}

export function parseLocationFromSearch(search: string): NavLocation | null {
  const params = new URLSearchParams(search);
  const repo = (params.get('repo') || '').trim();
  if (!repo || !repo.includes('/')) return null;

  const pr = normalizePr(params.get('pr'));
  const ref = pr ? undefined : normalizeRef(params.get('ref'));
  const path = normalizePath(params.get('path'));
  const mode = normalizeMode(params.get('mode'));

  return { repo, ref, path, pr, mode };
}

export function buildLocationSearch(loc: NavLocation): string {
  const params = new URLSearchParams();
  params.set('repo', loc.repo);
  if (loc.pr && loc.pr > 0) {
    params.set('pr', String(loc.pr));
  } else if (loc.ref) {
    params.set('ref', loc.ref);
  }
  if (loc.path) {
    params.set('path', loc.path);
  }
  const defaultMode: CenterMode = loc.pr ? 'diff' : 'read';
  if (loc.mode && loc.mode !== defaultMode) {
    params.set('mode', loc.mode);
  }
  return `?${params.toString()}`;
}

export function loadLastLocation(): NavLocation | null {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_NAV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NavLocation> | null;
    if (!parsed || typeof parsed.repo !== 'string' || !parsed.repo.includes('/')) {
      return null;
    }
    const pr = normalizePr(parsed.pr);
    return {
      repo: parsed.repo.trim(),
      ref: pr ? undefined : normalizeRef(parsed.ref),
      path: normalizePath(parsed.path),
      pr,
      mode: normalizeMode(parsed.mode),
    };
  } catch {
    return null;
  }
}

function readRepoLocationMap(): Record<string, StoredRepoLocation> {
  try {
    const raw = localStorage.getItem(STORAGE_REPO_NAV_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredRepoLocation>) : {};
  } catch {
    return {};
  }
}

export function loadRepoLastLocation(repoFull: string): Omit<NavLocation, 'repo'> | null {
  const map = readRepoLocationMap();
  const entry = map[repoFull];
  if (!entry) return null;
  const pr = normalizePr(entry.pr);
  return {
    ref: pr ? undefined : normalizeRef(entry.ref),
    path: normalizePath(entry.path),
    pr,
    mode: normalizeMode(entry.mode),
  };
}

export function saveLastLocation(loc: NavLocation): void {
  try {
    const normalized: NavLocation = {
      repo: loc.repo,
      ref: loc.pr ? undefined : loc.ref,
      path: loc.path,
      pr: loc.pr,
      mode: loc.mode,
    };
    localStorage.setItem(STORAGE_LAST_NAV_KEY, JSON.stringify(normalized));

    const map = readRepoLocationMap();
    map[loc.repo] = {
      ref: normalized.ref,
      path: normalized.path,
      pr: normalized.pr,
      mode: normalized.mode,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_REPO_LOCATIONS) {
      keys
        .sort((a, b) => (map[a].updatedAt ?? 0) - (map[b].updatedAt ?? 0))
        .slice(0, keys.length - MAX_REPO_LOCATIONS)
        .forEach((k) => {
          delete map[k];
        });
    }
    localStorage.setItem(STORAGE_REPO_NAV_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function formatDocumentTitle(loc: NavLocation | null): string {
  if (!loc || !loc.repo) return 'MarkPR — Gitea Document Studio';
  const baseName = loc.path ? loc.path.split('/').pop() || loc.path : '';
  if (loc.pr) {
    return baseName
      ? `PR #${loc.pr} · ${baseName} — MarkPR`
      : `PR #${loc.pr} · ${loc.repo} — MarkPR`;
  }
  if (baseName) {
    return `${baseName} · ${loc.repo} — MarkPR`;
  }
  return `${loc.repo} — MarkPR`;
}
