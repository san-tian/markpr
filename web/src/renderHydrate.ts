import katex from 'katex';

let mermaidCounter = 0;
let lastMermaidTheme: string | null = null;

export async function hydrateRenderedMarkdown(
  container: HTMLElement | null,
  theme: 'light' | 'dark',
): Promise<void> {
  if (!container) return;

  // 1. Hydrate KaTeX inline & display math
  const mathNodes = container.querySelectorAll<HTMLElement>('.math-inline, .math-display');
  mathNodes.forEach((node) => {
    const tex = node.getAttribute('data-math') ?? node.textContent ?? '';
    const displayMode = node.classList.contains('math-display');
    try {
      katex.render(tex, node, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
      });
    } catch {
      // Keep fallback escaped text
    }
  });

  // 2. Lazily load and hydrate Mermaid diagrams only when needed
  const mermaidNodes = container.querySelectorAll<HTMLElement>('.mermaid-block pre.mermaid');
  if (mermaidNodes.length === 0) return;

  const { default: mermaid } = await import('mermaid');
  const targetTheme = theme === 'dark' ? 'dark' : 'default';
  if (lastMermaidTheme !== targetTheme) {
    mermaid.initialize({
      startOnLoad: false,
      theme: targetTheme,
      securityLevel: 'strict',
      fontFamily: 'inherit',
    });
    lastMermaidTheme = targetTheme;
  }

  for (const pre of Array.from(mermaidNodes)) {
    const source = pre.getAttribute('data-mermaid-src') ?? pre.textContent ?? '';
    pre.setAttribute('data-mermaid-src', source);
    const parent = pre.parentElement;
    if (!parent) continue;
    try {
      mermaidCounter += 1;
      const { svg } = await mermaid.render(`markpr-mermaid-${mermaidCounter}`, source.trim());
      parent.innerHTML = svg;
    } catch {
      // Leave raw mermaid source visible on syntax error
    }
  }
}
