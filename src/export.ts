// `vivamark export`: the page as the reviewer sees it, as one self-contained
// HTML file and as a PDF. The page is the saved file (or the page vivamark
// renders from a Markdown file), with the theme's page tokens and fonts, the
// marks of the review's notes drawn into it, and the notes listed after it.
// Everything it needs is inlined: stylesheets, scripts, images and fonts
// beside the page become part of the file, anything on another host is
// removed and reported, and a Content-Security-Policy in the file refuses any
// request that is left. The PDF is that same file printed by a Chrome or
// Chromium already on the machine, kept off the network as `render` keeps it.
// Never writes the reviewed file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFragment, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';
import { attr, docKind, findQuote, isElement, loadDoc, locate } from './doc.js';
import type { Doc, Element } from './doc.js';
import { RenderError, findChrome, withPage, CHROME_NAMES } from './render.js';
import type { Anchor, NoteKind } from './schema.js';
import { GUIDE_SIGNATURE, PAGE_FACES, PAGE_THEMES, guideNamesRule } from './ui/page-tokens.js';
import { MARK_TOKENS } from './ui/mark-tokens.js';
import { THEMES } from './ui/themes.js';

type Node = DefaultTreeAdapterMap['node'];
type TextNode = DefaultTreeAdapterMap['textNode'];
type ParentNode = DefaultTreeAdapterMap['parentNode'];

export const EXPORT_SCHEMA = 'vivamark.export/1';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

export class ExportError extends Error {}

// ---- the review, as the review page shows it --------------------------------------

/** What export needs of `GET /api/s/<id>`: the review page's own view of the session. */
export interface ReviewView {
  status: 'open' | 'ended';
  ended?: { at: string; by: string; message?: string };
  turn?: string;
  notes: {
    seq: number;
    at: string;
    note: {
      id: string;
      kind: NoteKind;
      comment: string;
      anchor: (Anchor & { state?: string; current?: { stable_id: string | null; selector: string } }) | null;
      status?: string;
      choice?: { text: string };
      attachments?: { name?: string; mime: string; bytes: number }[];
      answers?: string;
    };
  }[];
  agent_notes: { id: string; kind: NoteKind; comment: string; source: string; status?: string; at: string; anchor: (Anchor & { state?: string; current?: { stable_id: string | null; selector: string } }) | null }[];
  replies: { seq: number; at: string; text: string; note?: string; status?: string }[];
  decisions: { seq: number; at: string; decision: string }[];
}

const STATUS_LABEL: Record<string, string> = {
  open: 'Sent',
  addressed: 'Addressed',
  declined: 'Declined',
  question: 'Question',
  answered: 'Answered',
  resolved: 'Resolved',
};

const AGENT_STATUS_LABEL: Record<string, string> = { shown: 'Not sent', endorsed: 'Endorsed', replied: 'Replied' };

const DECISION_LABEL: Record<string, string> = { approve: 'Approved', 'approve-with-notes': 'Approved with notes', dismiss: 'Dismissed' };

// ---- the theme ------------------------------------------------------------------------

/**
 * The mark tokens of a theme, as the review page reads them from its own
 * stylesheet: the base `:root` block, then the theme's own `:root[data-theme]` block.
 */
export function markTokens(themeId: string, css = fs.readFileSync(path.join(UI_DIR, 'chrome.css'), 'utf8')): Record<string, string> {
  const block = (selector: string) => {
    const at = css.indexOf(selector);
    if (at < 0) return '';
    const open = css.indexOf('{', at);
    const close = css.indexOf('}', open);
    return open < 0 || close < 0 ? '' : css.slice(open + 1, close);
  };
  const out: Record<string, string> = {};
  for (const body of [block(':root {'), block(`:root[data-theme="${themeId}"]`)]) {
    for (const m of body.matchAll(/(--mk-[a-z-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  }
  return out;
}

/** The bundled faces a set of font lists names, as @font-face rules with the file inlined. */
function fontFaces(lists: string[]): string {
  const text = lists.join(' ');
  const rules: string[] = [];
  for (const f of PAGE_FACES) {
    if (!text.includes(`"${f.family}"`)) continue;
    let data: Buffer;
    try {
      data = fs.readFileSync(path.join(UI_DIR, 'fonts', f.file));
    } catch {
      continue;
    }
    rules.push(`@font-face{font-family:"${f.family}";src:url(data:font/woff2;base64,${data.toString('base64')}) format("woff2");font-weight:${f.weight};font-display:block;}`);
  }
  return rules.join('\n');
}

/** The mark font, with each bundled family under its "vivamark …" name, so it never takes a page's own face of that name. */
function markFont(value: string): string {
  let out = value;
  for (const family of new Set(PAGE_FACES.map((f) => f.family.replace(/^vivamark /, '')))) {
    out = out.split(`"${family}"`).join(`"vivamark ${family}"`);
  }
  return out;
}

// ---- assets ------------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.vtt': 'text/vtt',
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.txt': 'text/plain',
};

export interface ExportReport {
  /** Files beside the page now inside the export, relative to the page's folder. */
  inlined: string[];
  /** References to other hosts, taken out: the export fetches nothing. */
  removed: string[];
  /** Local references that could not be inlined (missing, outside the page's folder, a dotfile). */
  missing: string[];
}

type Resolved = { kind: 'keep' } | { kind: 'file'; file: string; rel: string } | { kind: 'remote' } | { kind: 'missing' };

/**
 * Where a reference in the page leads. Local files are what the review server
 * would serve for the page: inside the page's folder, symlinks included, no
 * dotfiles. Anything with a scheme or a host is remote; data: and in-page
 * fragments stay as they are.
 */
function resolveRef(ref: string, baseDir: string, root: string): Resolved {
  const r = ref.trim();
  if (!r || r.startsWith('#') || /^(data|blob|about|javascript|mailto|tel):/i.test(r)) return { kind: 'keep' };
  if (/^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith('//')) return { kind: 'remote' };
  if (r.startsWith('/')) return { kind: 'missing' };
  let rel: string;
  try {
    rel = decodeURIComponent(r.replace(/[?#].*$/, ''));
  } catch {
    return { kind: 'missing' };
  }
  const abs = path.resolve(baseDir, rel);
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    return { kind: 'missing' };
  }
  const inside = path.relative(root, real);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || inside.split(path.sep).some((seg) => seg.startsWith('.'))) return { kind: 'missing' };
  if (!fs.statSync(real).isFile()) return { kind: 'missing' };
  return { kind: 'file', file: real, rel: inside.split(path.sep).join('/') };
}

class Inliner {
  readonly report: ExportReport = { inlined: [], removed: [], missing: [] };

  constructor(private root: string) {}

  private note(list: string[], value: string): void {
    if (!list.includes(value)) list.push(value);
  }

  /** A reference as a data: URL, or null when it cannot be (reported). `keep` references come back unchanged. */
  dataUrl(ref: string, baseDir: string): string | null {
    const r = resolveRef(ref, baseDir, this.root);
    if (r.kind === 'keep') return ref;
    if (r.kind === 'remote') {
      this.note(this.report.removed, ref.trim());
      return null;
    }
    if (r.kind === 'missing') {
      this.note(this.report.missing, ref.trim());
      return null;
    }
    this.note(this.report.inlined, r.rel);
    const mime = MIME[path.extname(r.file).toLowerCase()] ?? 'application/octet-stream';
    const body = mime === 'text/css' ? Buffer.from(this.css(fs.readFileSync(r.file, 'utf8'), path.dirname(r.file))) : fs.readFileSync(r.file);
    return `data:${mime};base64,${body.toString('base64')}`;
  }

  /** A local file's text, or null when it cannot be read (reported). */
  text(ref: string, baseDir: string): { text: string; dir: string } | null {
    const r = resolveRef(ref, baseDir, this.root);
    if (r.kind === 'remote') this.note(this.report.removed, ref.trim());
    if (r.kind === 'missing' || r.kind === 'keep') this.note(this.report.missing, ref.trim());
    if (r.kind !== 'file') return null;
    this.note(this.report.inlined, r.rel);
    return { text: fs.readFileSync(r.file, 'utf8'), dir: path.dirname(r.file) };
  }

  /** CSS with each url() and @import inlined; a remote one becomes nothing. */
  css(css: string, baseDir: string, depth = 0): string {
    const imported = css.replace(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*([^;]*);/gi, (_all, _q, ref: string, media: string) => {
      if (depth > 4) return '';
      const got = this.text(ref, baseDir);
      if (!got) return '';
      const body = this.css(got.text, got.dir, depth + 1);
      return media.trim() ? `@media ${media.trim()}{${body}}` : body;
    });
    return imported.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (all, _q, ref: string) => {
      if (ref.trim().startsWith('#') || /^data:/i.test(ref.trim())) return all;
      const url = this.dataUrl(ref, baseDir);
      return url === null ? 'url("data:,")' : `url("${url}")`;
    });
  }

  srcset(value: string, baseDir: string): string {
    return value
      .split(',')
      .map((part) => {
        const [ref, ...desc] = part.trim().split(/\s+/);
        if (!ref) return '';
        const url = this.dataUrl(ref, baseDir);
        return url === null ? '' : [url, ...desc].join(' ');
      })
      .filter(Boolean)
      .join(', ');
  }
}

// ---- tree helpers -----------------------------------------------------------------------

function kids(n: Node): Node[] {
  return 'childNodes' in n ? (n.childNodes as Node[]) : [];
}

function setAttr(el: Element, name: string, value: string): void {
  const a = el.attrs.find((x) => x.name === name && !x.prefix);
  if (a) a.value = value;
  else el.attrs.push({ name, value });
}

function removeAttr(el: Element, name: string): void {
  el.attrs = el.attrs.filter((x) => x.name !== name);
}

function create(tag: string, attrs: Record<string, string> = {}, text?: string, ns = HTML_NS): Element {
  const el: Element = { nodeName: tag, tagName: tag, attrs: Object.entries(attrs).map(([name, value]) => ({ name, value })), namespaceURI: ns as Element['namespaceURI'], childNodes: [], parentNode: null };
  if (text !== undefined) append(el, { nodeName: '#text', value: text, parentNode: null } as TextNode);
  return el;
}

function append(parent: ParentNode, child: Node): void {
  (child as { parentNode: ParentNode | null }).parentNode = parent;
  (parent.childNodes as Node[]).push(child);
}

function insertAt(parent: ParentNode, index: number, child: Node): void {
  (child as { parentNode: ParentNode | null }).parentNode = parent;
  (parent.childNodes as Node[]).splice(index, 0, child);
}

function insertAfter(ref: Node, child: Node): void {
  const p = (ref as { parentNode: ParentNode | null }).parentNode;
  if (!p) return;
  insertAt(p, (p.childNodes as Node[]).indexOf(ref as never) + 1, child);
}

function insertBefore(ref: Node, child: Node): void {
  const p = (ref as { parentNode: ParentNode | null }).parentNode;
  if (!p) return;
  insertAt(p, (p.childNodes as Node[]).indexOf(ref as never), child);
}

function detach(n: Node): void {
  const p = (n as { parentNode: ParentNode | null }).parentNode;
  if (!p) return;
  const list = p.childNodes as Node[];
  list.splice(list.indexOf(n as never), 1);
  (n as { parentNode: ParentNode | null }).parentNode = null;
}

function parentEl(n: Node): Element | null {
  const p = (n as { parentNode: Node | null }).parentNode;
  return p && isElement(p) ? p : null;
}

function walk(n: Node, visit: (el: Element) => void): void {
  for (const c of [...kids(n)]) {
    if (isElement(c)) {
      visit(c);
      walk(c, visit);
      if (c.tagName === 'template') walk((c as unknown as { content: Node }).content, visit);
    }
  }
}

function setText(el: Element, value: string): void {
  el.childNodes = [];
  append(el, { nodeName: '#text', value, parentNode: null } as TextNode);
}

function textContent(el: Element): string {
  return kids(el)
    .map((c) => (c.nodeName === '#text' ? (c as TextNode).value : ''))
    .join('');
}

// ---- marks ------------------------------------------------------------------------------

/** One note drawn on the page: its label (1, 2… or A1…), the pin's style, and what it points at. */
interface MarkPlan {
  label: string;
  style: '' | 'done' | 'ask' | 'agent';
  agent: boolean;
  kind: NoteKind;
  anchor: Omit<Anchor, 'source_line'>;
}

/** Elements a pin can sit inside, floated to the right like the review page's pin beside it. */
const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'label', 'button', 'output', 'meter', 'progress']);
/** Elements with no room for a pin inside: it goes right after them. */
const AFTER_TAGS = new Set(['img', 'input', 'select', 'textarea', 'picture', 'video', 'audio', 'canvas', 'iframe', 'embed', 'object', 'svg', 'math', 'br', 'wbr']);
/** Elements whose children must be of a kind (rows, items): the pin goes right before them. */
const BEFORE_TAGS = new Set(['table', 'ul', 'ol', 'dl', 'hr', 'menu', 'colgroup', 'col']);
const ROW_TAGS = new Set(['thead', 'tbody', 'tfoot', 'tr']);
/** Text whose parent is one of these is not wrapped: a highlight there would be moved out by the parser, or is not drawn. */
const NO_WRAP_PARENTS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup', 'select', 'option', 'optgroup', 'textarea', 'title', 'script', 'style', 'template', 'noscript', 'iframe']);

function outerSvg(el: Element): Element | null {
  let top: Element | null = null;
  for (let e: Element | null = el; e; e = parentEl(e)) if (e.namespaceURI === SVG_NS && e.tagName === 'svg') top = e;
  return top;
}

function pinFor(m: MarkPlan, prefix: string): Element {
  return create('vivamark-pin', { 'data-style': m.style || 'sent', 'aria-label': `${m.agent ? 'Agent note' : 'Note'} ${m.label}` }, `${prefix}${m.label}`);
}

/** Puts a pin by an element, where the page's structure leaves room for it. */
function placePin(el: Element, pin: Element): void {
  if (el.namespaceURI !== HTML_NS) {
    const svg = outerSvg(el);
    if (svg) insertAfter(svg, pin);
    return;
  }
  const tag = el.tagName;
  if (ROW_TAGS.has(tag)) {
    // In the row's last cell, floated right: beside the row, as on the review page.
    let cell: Element | null = null;
    walk(el, (c) => {
      if (c.tagName === 'td' || c.tagName === 'th') cell = c;
    });
    if (cell) {
      setAttr(pin, 'data-float', '');
      insertAt(cell, 0, pin);
    } else insertBefore(el, pin);
  } else if (AFTER_TAGS.has(tag) || INLINE_TAGS.has(tag)) insertAfter(el, pin);
  else if (BEFORE_TAGS.has(tag)) insertBefore(el, pin);
  else {
    setAttr(pin, 'data-float', '');
    insertAt(el, 0, pin);
  }
}

/** The element a mark outlines: a radio or checkbox is outlined by its label, as on the review page. */
function outlined(doc: Doc, el: Element): Element {
  if (el.tagName !== 'input') return el;
  const type = (attr(el, 'type') ?? '').toLowerCase();
  if (type !== 'radio' && type !== 'checkbox') return el;
  for (let p = parentEl(el); p; p = parentEl(p)) if (p.tagName === 'label') return p;
  const id = attr(el, 'id');
  if (id) {
    let found: Element | null = null;
    walk(doc.root, (c) => {
      if (!found && c.tagName === 'label' && attr(c, 'for') === id) found = c;
    });
    if (found) return found;
  }
  return el;
}

function markElement(doc: Doc, target: Element, m: MarkPlan, prefix: string): void {
  const el = outlined(doc, target);
  const style = m.agent ? 'agent' : 'sent';
  const cells = el.tagName === 'tr' && el.namespaceURI === HTML_NS ? kids(el).filter((c): c is Element => isElement(c) && (c.tagName === 'td' || c.tagName === 'th')) : [];
  if (cells.length) {
    // A browser hardly draws an outline on a table row: the row's cells draw it between them.
    cells.forEach((c, k) => setAttr(c, 'data-vivamark-export-cell', [style, k === 0 ? 'first' : '', k === cells.length - 1 ? 'last' : ''].filter(Boolean).join(' ')));
    setAttr(el, 'data-vivamark-export-row', style);
  } else setAttr(el, 'data-vivamark-export-mark', style);
  placePin(el, pinFor(m, prefix));
}

/**
 * Draws the notes into the page's own tree: an element note outlines its
 * element, a text note highlights its quote, each with its numbered pin. On
 * the review page the marks float over the page; in an export they are part
 * of it, so they stay with what they mark on screen, on paper and at any width.
 * Returns how many were drawn and how many have no place on the page now.
 */
function drawMarks(doc: Doc, plans: MarkPlan[], prefix: string): { drawn: number; orphaned: number } {
  const elementMarks: { el: Element; m: MarkPlan }[] = [];
  const textMarks: { start: number; end: number; m: MarkPlan; fallback: Element }[] = [];
  let orphaned = 0;
  for (const m of plans) {
    const found = locate(doc, m.anchor);
    if (found.state === 'orphaned' || !found.el) {
      orphaned++;
      continue;
    }
    if (m.kind === 'text' && m.anchor.quote) {
      const r = doc.ranges.get(found.el);
      const at = r ? findQuote(doc, m.anchor, r[0], r[1], true) : -1;
      if (at >= 0) {
        textMarks.push({ start: at, end: at + m.anchor.quote.length, m, fallback: found.el });
        continue;
      }
    }
    elementMarks.push({ el: found.el, m });
  }
  // Every place is found before the tree changes: wrapping text moves the nodes the offsets point into.
  const pieces = new Map<TextNode, { from: number; to: number; m: MarkPlan }[]>();
  const lastPiece = new Map<MarkPlan, { node: TextNode; to: number }>();
  for (const t of textMarks) {
    const nodes: { node: TextNode; from: number; to: number }[] = [];
    let wrappable = true;
    for (const s of doc.spans) {
      const len = s.node.value.length;
      if (s.start + len <= t.start || s.start >= t.end || !len) continue;
      const from = Math.max(0, t.start - s.start);
      const to = Math.min(len, t.end - s.start);
      const p = parentEl(s.node);
      if (!p || p.namespaceURI !== HTML_NS || NO_WRAP_PARENTS.has(p.tagName)) {
        if (s.node.value.slice(from, to).trim()) wrappable = false;
        continue;
      }
      if (!s.node.value.slice(from, to).trim()) continue;
      nodes.push({ node: s.node, from, to });
    }
    if (!wrappable || !nodes.length) {
      elementMarks.push({ el: t.fallback, m: t.m });
      continue;
    }
    for (const n of nodes) {
      const list = pieces.get(n.node) ?? [];
      list.push({ from: n.from, to: n.to, m: t.m });
      pieces.set(n.node, list);
    }
    const last = nodes[nodes.length - 1];
    lastPiece.set(t.m, { node: last.node, to: last.to });
  }
  for (const [node, list] of pieces) {
    const cuts = [...new Set([0, node.value.length, ...list.flatMap((p) => [p.from, p.to])])].sort((a, b) => a - b);
    const out: Node[] = [];
    const pinsAt = new Map<number, Element[]>();
    for (const [m, last] of lastPiece) {
      if (last.node !== node) continue;
      const at = pinsAt.get(last.to) ?? [];
      at.push(pinFor(m, prefix));
      pinsAt.set(last.to, at);
    }
    for (let i = 0; i < cuts.length - 1; i++) {
      const [a, b] = [cuts[i], cuts[i + 1]];
      const value = node.value.slice(a, b);
      const over = list.filter((p) => p.from <= a && p.to >= b);
      const text = { nodeName: '#text', value, parentNode: null } as TextNode;
      if (over.length) {
        const wrap = create('vivamark-mark', { 'data-agent': over.every((p) => p.m.agent) ? 'true' : 'false' });
        append(wrap, text);
        out.push(wrap);
      } else out.push(text);
      for (const pin of pinsAt.get(b) ?? []) out.push(pin);
    }
    const parent = (node as { parentNode: ParentNode | null }).parentNode!;
    const index = (parent.childNodes as Node[]).indexOf(node as never);
    (parent.childNodes as Node[]).splice(index, 1);
    out.forEach((n, k) => insertAt(parent, index + k, n));
  }
  for (const { el, m } of elementMarks) markElement(doc, el, m, prefix);
  return { drawn: plans.length - orphaned, orphaned };
}

/** What the review page draws: each sent note not orphaned, and each agent note still shown. */
function markPlans(review: ReviewView): { plans: MarkPlan[]; orphaned: number } {
  const style = (status?: string): MarkPlan['style'] => (status === 'addressed' || status === 'resolved' ? 'done' : status === 'question' || status === 'declined' ? 'ask' : '');
  const anchorOf = (a: NonNullable<ReviewView['notes'][number]['note']['anchor']>) => (a.current && a.state === 'moved' ? { ...a, stable_id: a.current.stable_id, selector: a.current.selector } : a);
  const plans: MarkPlan[] = [];
  let orphaned = 0;
  review.notes.forEach((e, i) => {
    const a = e.note.anchor;
    if (a?.state === 'orphaned') orphaned++;
    if (!a || e.note.kind === 'page' || a.state === 'orphaned') return;
    plans.push({ label: String(i + 1), style: style(e.note.status), agent: false, kind: e.note.kind, anchor: anchorOf(a) });
  });
  for (const n of review.agent_notes) {
    const a = n.anchor;
    if ((n.status ?? 'shown') === 'shown' && a?.state === 'orphaned') orphaned++;
    if (!a || n.kind === 'page' || (n.status ?? 'shown') !== 'shown' || a.state === 'orphaned') continue;
    plans.push({ label: agentLabel(n.id), style: 'agent', agent: true, kind: n.kind, anchor: anchorOf(a) });
  }
  return { plans, orphaned };
}

function agentLabel(id: string): string {
  return `A${Number(id.slice(2))}`;
}

// ---- the notes after the page ----------------------------------------------------------

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function targetText(kind: NoteKind, a: ReviewView['notes'][number]['note']['anchor']): string {
  if (!a || kind === 'page') return 'The whole page';
  const parts: string[] = [];
  if (a.quote) parts.push(`“${clip(a.quote, 160)}”`);
  else if (a.cell && (a.cell.row || a.cell.column)) parts.push(`Cell ${[a.cell.row, a.cell.column].filter(Boolean).map((v) => `“${clip(v!, 60)}”`).join(' × ')}`);
  else if (a.control) parts.push(`${a.control.role} “${clip(a.control.name, 80)}”`);
  else if (a.text) parts.push(`${a.tag ? `<${a.tag}> ` : ''}“${clip(a.text, 120)}”`);
  else if (a.stable_id) parts.push(`#${a.stable_id}`);
  else if (a.tag) parts.push(`<${a.tag}>`);
  const lines = a.current?.selector && a.state === 'moved' ? null : a.lines;
  if (lines) parts.push(lines[0] === lines[1] ? `line ${lines[0]}` : `lines ${lines[0]}–${lines[1]}`);
  if (a.state === 'orphaned') parts.push('(gone from the page now)');
  return parts.join(' · ');
}

function when(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC');
}

/** The notes as a section after the page: what the review page lists, read-only. */
function notesSection(review: ReviewView, file: string, themeName: string, prefix: string, drawn: { drawn: number; orphaned: number }): string {
  const replies = (id: string) =>
    review.replies
      .filter((r) => r.note === id)
      .map((r) => `<div class="vmx-reply"><span class="vmx-who">Agent${r.status ? ` · ${esc(STATUS_LABEL[r.status] ?? r.status)}` : ''}</span><div class="vmx-text">${esc(r.text)}</div></div>`)
      .join('');
  const notes = review.notes
    .map((e, i) => {
      const n = e.note;
      const status = n.status ?? 'open';
      const style = status === 'addressed' || status === 'resolved' ? 'done' : status === 'question' || status === 'declined' ? 'ask' : 'sent';
      const files = (n.attachments ?? []).map((f) => `<li>${esc(f.name ?? (f.mime.startsWith('image/') ? 'image' : 'file'))} <span class="vmx-muted">(${Math.max(1, Math.round(f.bytes / 1024))} KB, not included)</span></li>`).join('');
      return (
        `<li class="vmx-note" data-status="${esc(status)}"><div class="vmx-head"><vivamark-pin data-style="${style}">${esc(prefix)}${i + 1}</vivamark-pin>` +
        `<span class="vmx-status">${esc(STATUS_LABEL[status] ?? status)}</span><span class="vmx-muted">${esc(when(e.at))}</span></div>` +
        `<div class="vmx-target">${esc(targetText(n.kind, n.anchor))}</div><div class="vmx-text">${esc(n.comment)}</div>` +
        (n.answers ? `<div class="vmx-muted">Answers note ${esc(String(review.notes.findIndex((x) => x.note.id === n.answers) + 1 || n.answers))}</div>` : '') +
        (files ? `<ul class="vmx-files">${files}</ul>` : '') +
        replies(n.id) +
        `</li>`
      );
    })
    .join('');
  const agent = review.agent_notes
    .map((n) => {
      const status = n.status ?? 'shown';
      return (
        `<li class="vmx-note" data-status="agent"><div class="vmx-head"><vivamark-pin data-style="agent">${esc(prefix)}${esc(agentLabel(n.id))}</vivamark-pin>` +
        `<span class="vmx-status">${esc(n.source)} · ${esc(AGENT_STATUS_LABEL[status] ?? status)}</span><span class="vmx-muted">${esc(when(n.at))}</span></div>` +
        `<div class="vmx-target">${esc(targetText(n.kind, n.anchor))}</div><div class="vmx-text">${esc(n.comment)}</div></li>`
      );
    })
    .join('');
  const thread = [
    ...review.replies.filter((r) => !r.note).map((r) => ({ at: r.at, html: `<span class="vmx-who">Agent</span><div class="vmx-text">${esc(r.text)}</div>` })),
    ...review.decisions.map((d) => ({ at: d.at, html: `<span class="vmx-who">Reviewer</span><div class="vmx-text">${esc(DECISION_LABEL[d.decision] ?? d.decision)}</div>` })),
    ...(review.ended ? [{ at: review.ended.at, html: `<span class="vmx-who">${review.ended.by === 'agent' ? 'Agent' : 'Reviewer'}</span><div class="vmx-text">Ended the review${review.ended.message ? `: ${esc(review.ended.message)}` : '.'}</div>` }] : []),
  ]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((t) => `<li class="vmx-reply"><span class="vmx-muted">${esc(when(t.at))}</span> ${t.html}</li>`)
    .join('');
  const state = review.status === 'ended' ? 'Ended' : review.turn === 'agent' ? 'Open, the agent’s turn' : 'Open, the reviewer’s turn';
  const away = drawn.orphaned ? `; ${drawn.orphaned} not drawn: ${drawn.orphaned === 1 ? 'its place is' : 'their places are'} gone from the page` : '';
  return (
    `<section id="vivamark-export-notes" aria-label="Review notes">` +
    `<h2>Review notes</h2>` +
    `<p class="vmx-muted">${esc(path.basename(file))} · ${esc(state)} · ${review.notes.length} ${review.notes.length === 1 ? 'note' : 'notes'}${review.agent_notes.length ? `, ${review.agent_notes.length} from the agent` : ''}${esc(away)} · exported ${esc(when(new Date().toISOString()))} in the ${esc(themeName)} theme</p>` +
    (notes ? `<ol class="vmx-list">${notes}</ol>` : '<p class="vmx-muted">No notes sent yet.</p>') +
    (agent ? `<h3>From the agent</h3><ol class="vmx-list">${agent}</ol>` : '') +
    (thread ? `<h3>Messages and decisions</h3><ul class="vmx-list vmx-thread">${thread}</ul>` : '') +
    `</section>`
  );
}

// ---- styles ------------------------------------------------------------------------------

/** How pins look in each state, from the theme's mark tokens, as the review page draws them. */
function markCss(pinShapes: boolean): string {
  const pin = (style: string) => {
    const v = (part: string) => `var(--mk-pin${style ? `-${style}` : ''}-${part})`;
    return `background:${v('bg')};color:${v('fg')};border:${v('border')};`;
  };
  const shapes = pinShapes
    ? `vivamark-pin[data-style="done"]{border-radius:50%;}
vivamark-pin[data-style="ask"]{border-radius:0;border:0;clip-path:polygon(50% 0,100% 100%,0 100%);height:24px;min-width:26px;padding:6px 4px 0;line-height:18px;}
vivamark-pin[data-style="agent"]{border-radius:2px;clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);min-width:28px;height:28px;padding:0 4px;}
vivamark-pin[data-style="sent"]{border-radius:0;}`
    : '';
  return `[data-vivamark-export-mark]{outline:var(--mk-target-line);outline-offset:var(--mk-target-offset);box-shadow:var(--mk-target-shadow);}
[data-vivamark-export-mark="agent"]{outline:var(--mk-target-line-agent);}
[data-vivamark-export-cell]{--vmx-c:var(--vmx-line-colour);box-shadow:inset 0 var(--vmx-line-width) 0 var(--vmx-c),inset 0 calc(-1 * var(--vmx-line-width)) 0 var(--vmx-c);}
[data-vivamark-export-cell~="agent"]{--vmx-c:var(--vmx-line-colour-agent);}
[data-vivamark-export-cell~="first"]{box-shadow:inset 0 var(--vmx-line-width) 0 var(--vmx-c),inset 0 calc(-1 * var(--vmx-line-width)) 0 var(--vmx-c),inset var(--vmx-line-width) 0 0 var(--vmx-c);}
[data-vivamark-export-cell~="last"]{box-shadow:inset 0 var(--vmx-line-width) 0 var(--vmx-c),inset 0 calc(-1 * var(--vmx-line-width)) 0 var(--vmx-c),inset calc(-1 * var(--vmx-line-width)) 0 0 var(--vmx-c);}
[data-vivamark-export-cell~="first"][data-vivamark-export-cell~="last"]{box-shadow:inset 0 0 0 var(--vmx-line-width) var(--vmx-c);}
vivamark-mark{background:var(--mk-text-bg);box-shadow:var(--mk-text-line);border-radius:3px;color:inherit;}
vivamark-mark[data-agent="true"]{background:var(--mk-text-bg-agent);}
vivamark-pin{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:22px;height:22px;padding:0 6px;margin:0 2px 0 6px;vertical-align:middle;white-space:nowrap;font:var(--mk-font);text-align:center;text-indent:0;letter-spacing:normal;text-transform:none;border-radius:var(--mk-pin-radius);box-shadow:var(--mk-pin-shadow);${pin('')}}
vivamark-pin[data-float]{float:right;margin:0 0 4px 8px;}
vivamark-pin[data-style="done"]{${pin('done')}}
vivamark-pin[data-style="ask"]{${pin('ask')}}
vivamark-pin[data-style="agent"]{${pin('agent')}}
${shapes}`;
}

const NOTES_CSS = `#vivamark-export-notes{box-sizing:border-box;max-width:52rem;margin:48px auto 32px;padding:20px 24px;clear:both;text-align:left;
  font:15px/1.55 var(--vivamark-font-body,system-ui,sans-serif);color:var(--vivamark-text,#1f2937);background:var(--vivamark-surface,#fff);
  border:1px solid var(--vivamark-border,#d0d7de);border-radius:var(--vivamark-radius,12px);box-shadow:var(--vivamark-shadow,none);}
#vivamark-export-notes h2,#vivamark-export-notes h3{font-family:var(--vivamark-font-heading,inherit);color:var(--vivamark-text,#111);margin:0 0 6px;line-height:1.25;}
#vivamark-export-notes h2{font-size:22px;} #vivamark-export-notes h3{font-size:17px;margin-top:22px;}
#vivamark-export-notes .vmx-list{list-style:none;margin:12px 0 0;padding:0;}
#vivamark-export-notes .vmx-note{margin:0 0 12px;padding:10px 12px;border:1px solid var(--vivamark-border,#d0d7de);border-radius:calc(var(--vivamark-radius,12px) * .6);break-inside:avoid;}
#vivamark-export-notes .vmx-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;}
#vivamark-export-notes .vmx-head vivamark-pin{margin:0;}
#vivamark-export-notes .vmx-status{font-weight:700;}
#vivamark-export-notes .vmx-muted{color:var(--vivamark-muted,#57606a);font-size:13px;}
#vivamark-export-notes .vmx-target{color:var(--vivamark-muted,#57606a);font-size:13px;margin-bottom:4px;overflow-wrap:anywhere;}
#vivamark-export-notes .vmx-text{white-space:pre-wrap;overflow-wrap:anywhere;}
#vivamark-export-notes .vmx-reply{margin:8px 0 0;padding:6px 10px;background:var(--vivamark-accent-bg,#eef2ff);border-radius:6px;break-inside:avoid;}
#vivamark-export-notes .vmx-thread .vmx-reply{margin:0 0 8px;}
#vivamark-export-notes .vmx-who{font-weight:700;margin-right:6px;}
#vivamark-export-notes .vmx-files{margin:6px 0 0;padding-left:20px;font-size:13px;}`;

/**
 * For paper: code wraps instead of running off the sheet, figures and images
 * shrink to the width, nothing scrolls, and what belongs together stays on
 * one page where it fits. The theme's colours print as they are.
 */
const PRINT_CSS = `@page{margin:0;}
@media print{
  html{-webkit-print-color-adjust:exact;print-color-adjust:exact;padding:12mm 0 !important;-webkit-box-decoration-break:clone;box-decoration-break:clone;}
  pre,pre code,pre samp,pre kbd{white-space:pre-wrap !important;overflow-wrap:anywhere !important;word-break:break-word;}
  pre,.scroll,.viz,figure,div,section,article,main,table,td,th{overflow:visible !important;max-height:none !important;}
  svg,img,video,canvas,iframe,embed,object{max-width:100% !important;min-width:0 !important;}
  img,video{height:auto !important;}
  table{max-width:100% !important;}
  td,th{white-space:normal !important;}
  pre,figure,.viz,img,svg,tr,blockquote,vivamark-pin{break-inside:avoid;}
  h1,h2,h3,h4,h5,h6{break-after:avoid;}
}`;

// ---- the export -------------------------------------------------------------------------

export interface BuildOptions {
  theme: string;
  /** The review to draw, or null for the page alone. */
  review: ReviewView | null;
}

export interface BuiltExport {
  html: string;
  theme: string;
  notes: number;
  agent_notes: number;
  marks: { drawn: number; orphaned: number };
  report: ExportReport;
}

/** The Content-Security-Policy every export carries: it may load what is inside it and nothing else. */
export const EXPORT_CSP = "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline' data:; script-src 'unsafe-inline' data:; frame-src data:; object-src data:; base-uri 'none'; form-action 'none'";

/** The self-contained page. Reads the page and the files beside it; writes nothing. */
export function buildExport(file: string, opts: BuildOptions): BuiltExport {
  const kind = docKind(file);
  if (!kind) throw new ExportError('export reads .html, .htm, .md and .markdown files');
  const theme = THEMES.find((t) => t.id === opts.theme);
  const tokens = PAGE_THEMES[opts.theme];
  if (!theme || !tokens) throw new ExportError(`no theme ${JSON.stringify(opts.theme)}: one of ${THEMES.map((t) => t.id).join(', ')}`);
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ExportError(`cannot read ${file}: ${(err as Error).message}`);
  }
  const doc = loadDoc(kind, source, path.basename(file));
  const prefix = theme.pinPrefix ?? '';
  let marks = { drawn: 0, orphaned: 0 };
  if (opts.review) {
    // A note the server already finds gone is not drawn, and counts as gone like one this page has lost since.
    const { plans, orphaned } = markPlans(opts.review);
    const drawn = drawMarks(doc, plans, prefix);
    marks = { drawn: drawn.drawn, orphaned: drawn.orphaned + orphaned };
  }

  const root = fs.realpathSync(path.dirname(file));
  const inliner = new Inliner(root);
  const htmlEl = kids(doc.root).find((n): n is Element => isElement(n) && n.tagName === 'html')!;
  const head = kids(htmlEl).find((n): n is Element => isElement(n) && n.tagName === 'head')!;
  const body = kids(htmlEl).find((n): n is Element => isElement(n) && n.tagName === 'body')!;

  const cssTexts: string[] = [];
  walk(doc.root, (el) => {
    if (el.namespaceURI !== HTML_NS && el.namespaceURI !== SVG_NS) return;
    const tag = el.tagName;
    const style = attr(el, 'style');
    if (style && /url\(/i.test(style)) setAttr(el, 'style', inliner.css(style, root));
    if (el.namespaceURI === SVG_NS) {
      if (tag === 'style') {
        const css = inliner.css(textContent(el), root);
        cssTexts.push(css);
        setText(el, css);
      }
      if (tag === 'image' || tag === 'feImage' || tag === 'use') {
        for (const a of el.attrs.filter((x) => x.name === 'href')) {
          if (a.value.trim().startsWith('#')) continue;
          const url = tag === 'use' ? null : inliner.dataUrl(a.value, root);
          // A <use> of another file cannot point into a data: URL: it is taken out and reported.
          if (tag === 'use') (resolveRef(a.value, root, root).kind === 'remote' ? inliner.report.removed : inliner.report.missing).push(a.value);
          if (url === null) el.attrs = el.attrs.filter((x) => x !== a);
          else a.value = url;
        }
      }
      return;
    }
    if (tag === 'base') return detach(el);
    if (tag === 'meta' && (attr(el, 'charset') !== undefined || (attr(el, 'http-equiv') ?? '').toLowerCase() === 'content-type')) return detach(el);
    if (tag === 'style') {
      const css = inliner.css(textContent(el), root);
      cssTexts.push(css);
      setText(el, css.replace(/<\/style/gi, '<\\/style'));
      return;
    }
    if (tag === 'link') {
      const rel = (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/);
      const href = attr(el, 'href') ?? '';
      if (rel.includes('stylesheet')) {
        const got = inliner.text(href, root);
        if (!got) return detach(el);
        const css = inliner.css(got.text, got.dir);
        cssTexts.push(css);
        const media = attr(el, 'media');
        const styleEl = create('style', media ? { media } : {}, css.replace(/<\/style/gi, '<\\/style'));
        insertBefore(el, styleEl);
        return detach(el);
      }
      if (rel.includes('icon') || rel.includes('apple-touch-icon')) {
        const url = inliner.dataUrl(href, root);
        if (url === null) return detach(el);
        return setAttr(el, 'href', url);
      }
      // preload, prefetch, preconnect, manifest and the like: requests the page does not need to show.
      if (href && resolveRef(href, root, root).kind !== 'keep') return detach(el);
      return;
    }
    if (tag === 'script') {
      const src = attr(el, 'src');
      if (src === undefined) return;
      const got = inliner.text(src, root);
      if (!got) return detach(el);
      removeAttr(el, 'src');
      removeAttr(el, 'integrity');
      removeAttr(el, 'crossorigin');
      setText(el, got.text.replace(/<\/script/gi, '<\\/script'));
      return;
    }
    const resources: Record<string, string[]> = {
      img: ['src', 'srcset'],
      source: ['src', 'srcset'],
      video: ['src', 'poster'],
      audio: ['src'],
      track: ['src'],
      input: ['src'],
      embed: ['src'],
      object: ['data'],
      iframe: ['src'],
      body: ['background'],
      table: ['background'],
      td: ['background'],
      th: ['background'],
    };
    for (const name of resources[tag] ?? []) {
      const v = attr(el, name);
      if (v === undefined) continue;
      if (name === 'srcset') {
        setAttr(el, name, inliner.srcset(v, root));
        continue;
      }
      const url = inliner.dataUrl(v, root);
      if (url === null) {
        removeAttr(el, name);
        setAttr(el, 'data-vivamark-export-removed', v.slice(0, 300));
      } else setAttr(el, name, url);
    }
  });

  // The theme: its page tokens and mark tokens on :root, its faces inlined, and the
  // design CSS's names mapped to the tokens for a page that declares them, as the page script does.
  const mk = markTokens(opts.theme);
  mk['--mk-font'] = markFont(mk['--mk-font'] ?? '700 11px/1 system-ui, sans-serif');
  const declares = (name: string) => cssTexts.some((css) => new RegExp(`(^|[;{\\s])${name.replace(/[-]/g, '\\-')}\\s*:`).test(css));
  const guide = GUIDE_SIGNATURE.every(declares);
  // A row's mark is drawn by its cells as inset shadows: the line's width and colour, from the theme's line.
  const line = (v: string | undefined) => /^\s*([\d.]+px)\s+[a-z]+\s+(.+?)\s*$/i.exec(v ?? '');
  const sentLine = line(mk['--mk-target-line']);
  const agentLine = line(mk['--mk-target-line-agent']);
  const rowDecls: [string, string][] = [
    ['--vmx-line-width', sentLine?.[1] ?? '2px'],
    ['--vmx-line-colour', sentLine?.[2] ?? 'currentColor'],
    ['--vmx-line-colour-agent', agentLine?.[2] ?? sentLine?.[2] ?? 'currentColor'],
  ];
  const rootDecls = [...Object.entries(tokens), ...MARK_TOKENS.filter((t) => mk[t]).map((t) => [t, mk[t]] as const), ...rowDecls].map(([k, v]) => `${k}:${v};`).join('');
  const themeCss = [
    fontFaces([tokens['--vivamark-font-body'], tokens['--vivamark-font-heading'], mk['--mk-font']]),
    `:root{${rootDecls}}`,
    guide ? guideNamesRule() : '',
    markCss(theme.pinShapes === true),
    opts.review ? NOTES_CSS : '',
    PRINT_CSS,
  ]
    .filter(Boolean)
    .join('\n');

  insertAt(head, 0, create('meta', { 'http-equiv': 'Content-Security-Policy', content: EXPORT_CSP }));
  insertAt(head, 0, create('meta', { charset: 'utf-8' }));
  append(head, create('style', { id: 'vivamark-export-theme', 'data-theme': opts.theme }, themeCss));
  if (opts.review) {
    for (const n of parseFragment(notesSection(opts.review, file, theme.name, prefix, marks)).childNodes as Node[]) append(body, n);
  }
  let html = serialize(doc.root);
  if (!/^\s*<!doctype/i.test(html)) html = `<!DOCTYPE html>\n${html}`;
  return { html, theme: opts.theme, notes: opts.review?.notes.length ?? 0, agent_notes: opts.review?.agent_notes.length ?? 0, marks, report: inliner.report };
}

// ---- the PDF -------------------------------------------------------------------------------

export const PAPERS: Record<string, { width: number; height: number }> = {
  a4: { width: 8.27, height: 11.69 },
  letter: { width: 8.5, height: 11 },
};

export interface PdfResult {
  pages: number;
  browser: string;
  /** Requests the page made for anything but a local file; all refused. None for an export. */
  blocked: string[];
}

/** Pages in a PDF Chrome wrote: each page object says /Type /Page. */
export function pdfPageCount(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
}

/**
 * Prints an export to PDF with a Chrome or Chromium already on the machine,
 * with the launch flags and request refusal `render` uses, and page script
 * off: the PDF is the page's markup, as `render` draws it.
 */
export async function printPdf(htmlFile: string, out: string, opts: { chrome?: string; paper?: string; scheme?: string; timeoutMs?: number } = {}): Promise<PdfResult> {
  const chrome = opts.chrome ?? findChrome();
  if (!chrome) {
    throw new RenderError(`no Chrome or Chromium found for the PDF: looked for VIVAMARK_CHROME, then ${CHROME_NAMES.join(', ')} on PATH. Install one (vivamark never downloads a browser) or set VIVAMARK_CHROME to its path; --html needs no browser`);
  }
  const paper = PAPERS[opts.paper ?? 'a4'] ?? PAPERS.a4;
  return withPage(chrome, { timeoutMs: opts.timeoutMs ?? 60_000 }, async (p) => {
    await p.send('Emulation.setEmulatedMedia', { media: 'print', features: [{ name: 'prefers-color-scheme', value: opts.scheme === 'dark' ? 'dark' : 'light' }] });
    await p.navigate(pathToFileURL(htmlFile).href);
    await p.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true, returnByValue: true });
    const r = (await p.send('Page.printToPDF', {
      printBackground: true,
      paperWidth: paper.width,
      paperHeight: paper.height,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0,
      preferCSSPageSize: false,
      displayHeaderFooter: false,
    })) as { data: string };
    const pdf = Buffer.from(r.data, 'base64');
    fs.writeFileSync(out, pdf);
    return { pages: pdfPageCount(pdf), browser: chrome, blocked: [...new Set(p.blocked)] };
  });
}

/** A throwaway folder for the HTML a PDF is printed from when no HTML was asked for. */
export function scratchDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vivamark-export-'));
}

export interface ExportResult {
  schema: string;
  file: string;
  theme: string;
  notes: number;
  agent_notes: number;
  marks: { drawn: number; orphaned: number };
  html: { path: string; bytes: number } | null;
  pdf: { path: string; bytes: number; pages: number; paper: string; browser: string } | null;
  inlined: string[];
  removed: string[];
  missing: string[];
}

export function renderExportResult(r: ExportResult): string {
  const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;
  const noted = r.notes || r.agent_notes ? `${r.notes} ${r.notes === 1 ? 'note' : 'notes'}${r.agent_notes ? ` and ${r.agent_notes} from the agent` : ''}${r.marks.orphaned ? ` (${r.marks.orphaned} gone from the page, listed only)` : ''}` : 'no notes';
  const lines = [`${r.file}: exported in the ${r.theme} theme with ${noted}`];
  if (r.html) lines.push(`  html     ${r.html.path} (${kb(r.html.bytes)}, self-contained)`);
  if (r.pdf) lines.push(`  pdf      ${r.pdf.path} (${kb(r.pdf.bytes)}, ${r.pdf.pages} ${r.pdf.pages === 1 ? 'page' : 'pages'}, ${r.pdf.paper.toUpperCase()})`);
  if (r.inlined.length) lines.push(`  inlined  ${r.inlined.join(', ')}`);
  for (const u of r.removed) lines.push(`  removed  ${u} (on another host: the export fetches nothing)`);
  for (const u of r.missing) lines.push(`  missing  ${u} (not a file in the page's folder)`);
  return lines.join('\n') + '\n';
}
