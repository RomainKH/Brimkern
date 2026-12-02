// Rendu Markdown léger et 100 % sûr (zéro innerHTML) pour le panneau latéral de l'extension.
// Parse en blocs (paragraphes, listes à puces/numérotées, titres, blocs de code) et en segments
// en ligne (gras, italique, code, liens http/https), puis construit des nœuds DOM natifs.

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; href: string };

export type BlockNode =
  | { type: 'p'; lines: string[] }
  | { type: 'h'; level: number; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'code'; text: string };

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\*([^\s*](?:[^*\n]*?[^\s*])?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function parseInline(text: string): InlineNode[] {
  const out: InlineNode[] = [];
  INLINE_RE.lastIndex = 0;
  let last = 0;
  for (let m = INLINE_RE.exec(text); m; m = INLINE_RE.exec(text)) {
    if (m.index > last) out.push({ type: 'text', text: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ type: 'code', text: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined) out.push({ type: 'strong', text: m[2] ?? m[3] });
    else if (m[4] !== undefined) out.push({ type: 'em', text: m[4] });
    else if (m[5] !== undefined && m[6] !== undefined) out.push({ type: 'link', text: m[5], href: m[6] });
    last = INLINE_RE.lastIndex;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out;
}

export function parseMarkdown(text: string): BlockNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) { i++; continue; }

    // Bloc de code clôturé ```
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', text: codeLines.join('\n') });
      continue;
    }

    // Titre (#, ##, ###)
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ type: 'h', level: hMatch[1].length, text: hMatch[2].trim() });
      i++;
      continue;
    }

    // Liste à puces (*, -, •) — tolère plusieurs espaces après la puce (« *   **Jeu :** »)
    if (/^\s*[*•-]\s+/.test(raw)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[*•-]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[*•-]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Liste numérotée (1. , 2. )
    if (/^\s*\d+[.)]\s+/.test(raw)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraphe : lignes consécutives hors bloc spécial
    const pLines: string[] = [];
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !lines[i].trim().startsWith('```')
      && !/^#{1,4}\s+/.test(lines[i].trim())
      && !/^\s*[*•-]\s+/.test(lines[i])
      && !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i++;
    }
    if (pLines.length) blocks.push({ type: 'p', lines: pLines });
  }
  return blocks;
}

function appendInline(parent: HTMLElement, text: string) {
  for (const node of parseInline(text)) {
    if (node.type === 'text') {
      parent.append(document.createTextNode(node.text));
    } else if (node.type === 'strong') {
      const el = document.createElement('strong');
      el.textContent = node.text;
      parent.append(el);
    } else if (node.type === 'em') {
      const el = document.createElement('em');
      el.textContent = node.text;
      parent.append(el);
    } else if (node.type === 'code') {
      const el = document.createElement('code');
      el.textContent = node.text;
      parent.append(el);
    } else {
      const a = document.createElement('a');
      a.href = node.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = node.text;
      parent.append(a);
    }
  }
}

export function renderMarkdown(target: HTMLElement, text: string): void {
  const frag = document.createDocumentFragment();
  for (const block of parseMarkdown(text)) {
    if (block.type === 'p') {
      const p = document.createElement('p');
      block.lines.forEach((line, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        appendInline(p, line);
      });
      frag.append(p);
    } else if (block.type === 'h') {
      const h = document.createElement(block.level <= 2 ? 'h3' : 'h4');
      appendInline(h, block.text);
      frag.append(h);
    } else if (block.type === 'ul' || block.type === 'ol') {
      const list = document.createElement(block.type);
      for (const item of block.items) {
        const li = document.createElement('li');
        appendInline(li, item);
        list.append(li);
      }
      frag.append(list);
    } else {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      frag.append(pre);
    }
  }
  target.replaceChildren(frag);
}
