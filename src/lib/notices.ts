export type NoticeSource = "Cargo" | "npm";

export interface NoticeLibrary {
  documents: { source: NoticeSource; text: string }[];
  entries: ComponentNotice[];
}

export interface ComponentNotice {
  source: NoticeSource;
  name: string;
  license: string;
  /** Compose shared license texts only when this component is opened. */
  read: () => string;
}

export async function loadNotices(read: (source: NoticeSource) => Promise<string>): Promise<NoticeLibrary> {
  const documents = await Promise.all(
    (["Cargo", "npm"] as const).map(async (source) => {
      const text = await read(source);
      if (!text.trim()) throw new Error(source);
      return { source, text };
    }),
  );
  const entries = documents.flatMap(({ source, text }) => indexNotices(source, text));
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { documents, entries };
}

/** Index the generated files. Offsets are local to a file. A component can
 * reference several notices, including across indented continuation lines.
 * Keep the original text available even if a future index format changes. */
export function indexNotices(source: NoticeSource, fullText: string): ComponentNotice[] {
  const start = fullText.indexOf("Component index");
  const end = fullText.indexOf("License texts and notices", start);
  if (start < 0 || end < 0) return [];
  const sections = new Map<string, string>();
  const headers = [...fullText.matchAll(/^----- \[(\d{3,})\] -----\r?$/gm)];
  for (const [i, header] of headers.entries()) {
    sections.set(header[1], fullText.slice(header.index, headers[i + 1]?.index));
  }
  const entries: ComponentNotice[] = [];
  const index = fullText.slice(start, end).replace(/\r?\n[ \t]+/g, " ");
  for (const row of index.split(/\r?\n/)) {
    const [name, license, ...files] = row.split(/[ \t]+\|[ \t]+/);
    if (!name || !license || !files.length) continue;
    const ids = [...files.join(" ").matchAll(/\[(\d{3,})\]/g)].map((match) => match[1]);
    if (!ids.length || ids.some((id) => !sections.has(id))) continue;
    entries.push({
      source,
      name,
      license,
      read: () => [row, "", ...ids.map((id) => sections.get(id))].join("\n"),
    });
  }
  return entries;
}

export function filterNotices(entries: ComponentNotice[], query: string): ComponentNotice[] {
  const key = query.trim().toLowerCase();
  if (!key) return entries;
  return entries.filter(({ name, license, source }) =>
    [name, license, source].some((field) => field.toLowerCase().includes(key)),
  );
}

/** Bound layout work in the WebView. Preserve the complete text, breaking at
 * line boundaries where possible and never between UTF-16 surrogates. */
export function noticePages(text: string): string[] {
  const size = 16_384;
  const pages: string[] = [];
  let start = 0;
  while (start + size < text.length) {
    let end = start + size;
    const middle = start + size / 2;
    const line = text.slice(middle, end).lastIndexOf("\n");
    if (line >= 0) end = middle + line + 1;
    else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    pages.push(text.slice(start, end));
    start = end;
  }
  pages.push(text.slice(start));
  return pages;
}
