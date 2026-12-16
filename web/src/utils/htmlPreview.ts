export function isHtmlPath(path: string): boolean {
  return /\.(html|htm)$/i.test(path);
}

/**
 * Encode a git ref into a single proxy-safe path segment.
 * Plain branch names (`main`) and commit SHAs stay readable; refs containing `/`
 * or special characters are base64url-encoded with a `b64~` prefix.
 */
export function encodePreviewRef(gitRef: string): string {
  const trimmed = gitRef.trim() || 'main';
  if (/^[A-Za-z0-9._-]+$/.test(trimmed) && !trimmed.startsWith('b64~')) {
    return trimmed;
  }
  const bytes = new TextEncoder().encode(trimmed);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `b64~${b64}`;
}

function encodeRepoPath(path: string): string {
  return path
    .replace(/^\/+/, '')
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

/**
 * Relative URL to open an HTML file standalone in a new tab via MarkPR's
 * sandboxed preview endpoint, preserving branch/commit ref for relative assets.
 */
export function buildHtmlPreviewUrl(
  owner: string,
  repo: string,
  gitRef: string,
  filePath: string,
): string {
  const refSeg = encodePreviewRef(gitRef);
  const pathSeg = encodeRepoPath(filePath);
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/preview/${refSeg}/${pathSeg}`;
}

/**
 * Absolute directory base URL (including origin) so `about:srcdoc` iframes
 * can resolve relative stylesheets, scripts, images, and JSON fetches.
 */
export function buildHtmlBaseHref(
  owner: string,
  repo: string,
  gitRef: string,
  filePath: string,
): string {
  const clean = filePath.replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  const dir = idx >= 0 ? clean.slice(0, idx + 1) : '';
  const refSeg = encodePreviewRef(gitRef);
  const dirSeg = dir ? `${encodeRepoPath(dir)}/` : '';
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/preview/${refSeg}/${dirSeg}`;
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function extractHtmlTitle(rawHtml: string): string | null {
  const match = rawHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const cleaned = match[1]
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function buildBridgeScript(channelToken: string, docPath: string): string {
  const safeToken = JSON.stringify(channelToken);
  const safeDocPath = JSON.stringify(docPath.replace(/^\/+/, ''));
  return `<script data-markpr-bridge="1">(function(){try{
var TOKEN=${safeToken};
var DOC_PATH=${safeDocPath};
function resolveRel(href){
  var clean=href.split('#')[0].split('?')[0];
  if(!clean)return '';
  var dir=DOC_PATH.indexOf('/')>=0?DOC_PATH.slice(0,DOC_PATH.lastIndexOf('/')):'';
  var parts=dir?dir.split('/').filter(Boolean):[];
  var segs=clean.split('/');
  for(var i=0;i<segs.length;i++){
    var s=segs[i];
    if(!s||s==='.')continue;
    if(s==='..')parts.pop();
    else parts.push(s);
  }
  return parts.join('/');
}
document.addEventListener('click',function(e){
  var el=e.target&&e.target.closest?e.target.closest('a[href]'):null;
  if(!el)return;
  var raw=(el.getAttribute('href')||'').trim();
  if(!raw)return;
  if(raw.charAt(0)==='#'){
    e.preventDefault();
    var id=raw.slice(1);
    try{id=decodeURIComponent(id);}catch(_){}
    var target=id?(document.getElementById(id)||document.getElementsByName(id)[0]):document.documentElement;
    if(target&&target.scrollIntoView)target.scrollIntoView({behavior:'smooth',block:'start'});
    return;
  }
  if(/^(https?:|mailto:|tel:)/i.test(raw)){
    if(!el.getAttribute('target')){
      el.setAttribute('target','_blank');
      el.setAttribute('rel','noopener noreferrer');
    }
    return;
  }
  if(/^(javascript:|data:|blob:)/i.test(raw))return;
  if(raw.charAt(0)!=='/'&&/\\.(html?|md|markdown|mdx|mkd|tex|latex)(?:[?#].*)?$/i.test(raw)){
    var nextPath=resolveRel(raw);
    if(nextPath){
      e.preventDefault();
      window.parent.postMessage({type:'markpr:navigate',token:TOKEN,path:nextPath},'*');
    }
  }
},true);
var selTimer=null;
function emitSelection(){
  var sel=window.getSelection();
  if(!sel||sel.isCollapsed){
    window.parent.postMessage({type:'markpr:selection-clear',token:TOKEN},'*');
    return;
  }
  var text=sel.toString().replace(/\\s+/g,' ').trim();
  if(text.length<2){
    window.parent.postMessage({type:'markpr:selection-clear',token:TOKEN},'*');
    return;
  }
  try{
    var range=sel.getRangeAt(0);
    var rect=range.getBoundingClientRect();
    if(rect.width===0&&rect.height===0)return;
    var prefix='';
    var suffix='';
    try{
      var containerText=(range.commonAncestorContainer&&range.commonAncestorContainer.textContent)||'';
      var idx=containerText.indexOf(text);
      if(idx>=0){
        prefix=containerText.slice(Math.max(0,idx-32),idx);
        suffix=containerText.slice(idx+text.length,idx+text.length+32);
      }
    }catch(_){}
    window.parent.postMessage({
      type:'markpr:selection',
      token:TOKEN,
      quote:text.slice(0,360),
      prefix:prefix,
      suffix:suffix,
      rect:{top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right,width:rect.width,height:rect.height}
    },'*');
  }catch(_){}
}
document.addEventListener('mouseup',function(){
  if(selTimer)clearTimeout(selTimer);
  selTimer=setTimeout(emitSelection,16);
});
window.addEventListener('scroll',function(){
  window.parent.postMessage({type:'markpr:selection-clear',token:TOKEN},'*');
},{passive:true});
window.addEventListener('message',function(ev){
  var d=ev.data;
  if(!d||d.token!==TOKEN)return;
  if(d.type==='markpr:clearSelection'){
    var s=window.getSelection();
    if(s)s.removeAllRanges();
    return;
  }
  if(d.type==='markpr:scrollToHeading'){
    var target=null;
    if(d.id)target=document.getElementById(d.id);
    if(!target&&d.text){
      var want=String(d.text).replace(/\\s+/g,' ').trim().toLowerCase();
      var hs=document.querySelectorAll('h1,h2,h3,h4,h5,h6');
      for(var i=0;i<hs.length;i++){
        var t=(hs[i].textContent||'').replace(/\\s+/g,' ').trim().toLowerCase();
        if(t===want){target=hs[i];break;}
      }
    }
    if(target&&target.scrollIntoView){
      target.scrollIntoView({behavior:'smooth',block:'start'});
      var prevOutline=target.style.outline;
      var prevOffset=target.style.outlineOffset;
      target.style.outline='2px solid #4f46e5';
      target.style.outlineOffset='4px';
      setTimeout(function(){
        target.style.outline=prevOutline;
        target.style.outlineOffset=prevOffset;
      },1500);
    }
    return;
  }
  if(d.type==='markpr:scrollToText'&&d.quote){
    var needle=String(d.quote).replace(/\\s+/g,' ').trim().toLowerCase().slice(0,80);
    if(needle.length<2)return;
    var walker=document.createTreeWalker(document.body||document.documentElement,NodeFilter.SHOW_TEXT);
    var node;
    var foundEl=null;
    while((node=walker.nextNode())){
      var parent=node.parentElement;
      if(!parent)continue;
      var tag=parent.tagName;
      if(tag==='SCRIPT'||tag==='STYLE'||tag==='NOSCRIPT')continue;
      var txt=(node.textContent||'').replace(/\\s+/g,' ').toLowerCase();
      if(txt.indexOf(needle)>=0){foundEl=parent;break;}
    }
    if(!foundEl){
      var blocks=document.querySelectorAll('p,li,td,th,blockquote,pre,h1,h2,h3,h4,h5,h6,div,section,article');
      for(var j=0;j<blocks.length;j++){
        var bt=(blocks[j].textContent||'').replace(/\\s+/g,' ').toLowerCase();
        if(bt.indexOf(needle)>=0){foundEl=blocks[j];break;}
      }
    }
    if(foundEl&&foundEl.scrollIntoView){
      foundEl.scrollIntoView({behavior:'smooth',block:'center'});
      var prevBg=foundEl.style.backgroundColor;
      var prevOut=foundEl.style.outline;
      foundEl.style.backgroundColor='rgba(79,70,229,0.16)';
      foundEl.style.outline='2px solid #4f46e5';
      setTimeout(function(){
        foundEl.style.backgroundColor=prevBg;
        foundEl.style.outline=prevOut;
      },1600);
    }
  }
});
}catch(_){}})();</script>`;
}

const SANDBOX_HISTORY_SHIM = `<script data-markpr-sandbox-shim="1">(function(){try{if(window.origin==='null'||location.protocol==='about:'){['replaceState','pushState'].forEach(function(fn){var orig=history&&history[fn];if(typeof orig==='function'){history[fn]=function(){try{return orig.apply(this,arguments);}catch(_){}};}});}}catch(_){}})();</script>`;

export function buildHtmlSrcDoc(
  rawHtml: string,
  opts: {
    baseHref?: string;
    channelToken?: string;
    docPath?: string;
    enableBridge?: boolean;
  } = {},
): string {
  let doc = rawHtml || '';
  const hasBase = /<base[\s>]/i.test(doc);
  const baseTag = !hasBase && opts.baseHref ? `<base href="${escapeAttr(opts.baseHref)}">` : '';
  const headInject = [baseTag, opts.enableBridge ? SANDBOX_HISTORY_SHIM : '']
    .filter(Boolean)
    .join('\n');

  if (headInject) {
    if (/<head\b[^>]*>/i.test(doc)) {
      doc = doc.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`);
    } else if (/<html\b[^>]*>/i.test(doc)) {
      doc = doc.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`);
    } else {
      doc = `<!DOCTYPE html>\n<html><head><meta charset="utf-8">${headInject}</head><body>${doc}</body></html>`;
    }
  } else if (!/<html\b/i.test(doc) && !/<!doctype\b/i.test(doc)) {
    doc = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head><body>${doc}</body></html>`;
  }

  if (opts.enableBridge && opts.channelToken) {
    const bridge = buildBridgeScript(opts.channelToken, opts.docPath || '');
    const bodyCloseIdx = doc.toLowerCase().lastIndexOf('</body>');
    if (bodyCloseIdx >= 0) {
      doc = `${doc.slice(0, bodyCloseIdx)}\n${bridge}\n${doc.slice(bodyCloseIdx)}`;
    } else {
      const htmlCloseIdx = doc.toLowerCase().lastIndexOf('</html>');
      if (htmlCloseIdx >= 0) {
        doc = `${doc.slice(0, htmlCloseIdx)}\n${bridge}\n${doc.slice(htmlCloseIdx)}`;
      } else {
        doc = `${doc}\n${bridge}`;
      }
    }
  }

  return doc;
}

function normalizeHtmlText(s: string): string {
  return s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, ' ')
    .toLowerCase()
    .trim();
}

/**
 * Map a text quote selected inside the rendered HTML iframe back to its approximate
 * 1-based line range in the raw HTML source.
 */
export function matchHtmlQuoteToLines(rawHtml: string, quote: string): [number, number] {
  const lines = rawHtml.split('\n');
  const normQuote = normalizeHtmlText(quote);
  if (normQuote.length < 2) return [1, 1];

  const probe = normQuote.slice(0, 80);
  const tokens = normQuote.split(' ').filter((w) => w.length >= 2);

  let inSkipBlock = false;
  let bestLine = 1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lower = rawLine.toLowerCase();
    if (/<(script|style)\b/.test(lower) && !/<\/(script|style)>/.test(lower)) {
      inSkipBlock = true;
      continue;
    }
    if (inSkipBlock) {
      if (/<\/(script|style)>/.test(lower)) {
        inSkipBlock = false;
      }
      continue;
    }

    const normLine = normalizeHtmlText(rawLine);
    if (!normLine) continue;
    if (normLine.includes(probe)) {
      return [i + 1, i + 1];
    }

    const nextNorm = i + 1 < lines.length ? normalizeHtmlText(lines[i + 1]) : '';
    const pair = `${normLine} ${nextNorm}`.trim();
    if (pair.includes(probe)) {
      return [i + 1, Math.min(lines.length, i + 2)];
    }

    if (tokens.length > 0) {
      let hits = 0;
      const sample = tokens.slice(0, 14);
      for (const tok of sample) {
        if (pair.includes(tok)) hits += 1;
      }
      const score = hits / sample.length;
      if (score > bestScore) {
        bestScore = score;
        bestLine = i + 1;
      }
    }
  }

  return bestScore >= 0.35 ? [bestLine, bestLine] : [1, 1];
}
