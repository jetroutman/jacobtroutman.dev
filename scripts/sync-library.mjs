// Pulls Jacob's Published books from the Notion Book Catalog into src/data/library.json.
// Runs before `astro build` in CI when NOTION_TOKEN is set; without it, the committed JSON is used as-is.
// Only books whose "Inspectional Reading Status" is Published are ever fetched.
import { writeFile } from 'node:fs/promises';

import { TOKEN, call, text, allBlocks, queryAll, relationIds as relIds } from './notion.mjs';
const DB = process.env.NOTION_BOOKS_DB || '013be0b5d6394f138c9c139b85cf2358';
const OUT = new URL('../src/data/library.json', import.meta.url);

if (!TOKEN) {
  console.log('[library] NOTION_TOKEN not set; keeping the committed snapshot.');
  process.exit(0);
}

const names = (p) => (p?.multi_select || []).map((o) => o.name.replace(/^[^\p{L}\p{N}$]+/u, '').trim());

// Always page through relations here: query results cap relation arrays at 25.
const relationIds = (pageId, prop) => relIds(pageId, prop?.relation ? { ...prop, has_more: true } : prop);

// Quotes stay short on a public page: anything over ~60 words is cut to 50 with an ellipsis.
const trimQuote = (q) => { const w = q.split(/\s+/); return w.length > 60 ? `${w.slice(0, 50).join(' ')}…` : q; };

// A Reference Box (literature) note: "Quote" section, "Bibliography", "Interpretation" (Jacob's own words).
// A leading "Chapter …" line (before any heading) becomes the note's chapter. Older notes have no headings,
// just paragraphs in Jacob's words: those are read as the interpretation.
async function refNote(id) {
  const page = await call(`/pages/${id}`);
  const P = page.properties;
  let mode = null, seenHeading = false; const quote = [], interp = [], loose = [];
  for (const b of await allBlocks(id)) {
    const t = b.type, body = b[t] || {};
    if (t.startsWith('heading_')) { const h = text(body.rich_text).toLowerCase(); mode = h.includes('quote') ? 'q' : h.includes('interpretation') ? 'i' : null; seenHeading = true; continue; }
    const line = text(body.rich_text);
    if (!line) continue;
    if (!seenHeading && ['paragraph', 'bulleted_list_item', 'numbered_list_item', 'quote'].includes(t)) loose.push(t === 'paragraph' || t === 'quote' ? line : `• ${line}`);
    if (mode === 'q' && (t === 'quote' || t === 'paragraph')) quote.push(line);
    if (mode === 'i' && ['paragraph', 'bulleted_list_item', 'numbered_list_item', 'quote'].includes(t)) interp.push(t === 'paragraph' || t === 'quote' ? line : `• ${line}`);
  }
  let chapter = null;
  if (loose.length && /^chapter\b/i.test(loose[0])) chapter = loose.shift();
  if (!quote.length && !interp.length) interp.push(...loose);
  return {
    id: id.replace(/-/g, ''),
    title: text(P.Title?.title),
    chapter,
    type: P['Note Type']?.select?.name || null,
    page: P.Page?.number ?? null,
    quote: quote.length ? trimQuote(quote.join(' ')) : null,
    interpretation: interp.join('\n') || null,
    created: page.created_time?.slice(0, 10) || null,
  };
}

// Book page sections (prompt callouts skipped everywhere).
// Current non-fiction layout (Nov 2026):
//   "Unity Statement" → unity (Jacob's one-sentence summary of the whole book)
//   "Critique" → critique (one sentence on where the book falls short)
//   "💬 Discussion Questions" → questions (bullets)
//   "✍️ My Top 3 Quotes" → quotes (bullets)
// Older layout, still read for pages not yet moved over:
//   "🚀 The Book in 3 Sentences" → review (paragraphs and bullets; an AI apology line is dropped)
//   "🎨 Impressions" → impressions (Jacob's own words)
//   "Who Should Read It?" → bullets (if a "Questions to ask yourself" list comes first, only the bullets after "Who should read this book:")
//   "☘️ How the Book Changed Me" → changed (Jacob's own words)
function extract(blocks) {
  const out = { unity: [], critique: [], questions: [], quotes: [], review: [], impressions: [], who: [], changed: [] };
  let mode = null;
  for (const b of blocks) {
    const t = b.type, body = b[t] || {};
    if (t.startsWith('heading_')) {
      const h = text(body.rich_text).toLowerCase();
      mode = h.includes('unity statement') ? 'unity' : h.includes('critique') ? 'critique' : h.includes('discussion questions') ? 'questions' : h.includes('top 3 quotes') ? 'quotes' : h.includes('3 sentences') ? 'review' : h.includes('impressions') ? 'impressions' : h.includes('who should read') ? 'who' : h.includes('changed me') ? 'changed' : null;
      continue;
    }
    if (t === 'callout' || !mode) continue;
    const line = text(body.rich_text);
    if (!line) continue;
    const bullet = t === 'bulleted_list_item' || t === 'numbered_list_item';
    if (mode === 'questions') { if (bullet) out.questions.push(line); continue; }
    // Top 3 quotes are usually mentions of Reference notes: keep the note's ID so the quote text can be shown.
    if (mode === 'quotes') { if (bullet) out.quotes.push({ line, ref: (body.rich_text || []).find((r) => r.type === 'mention' && r.mention?.page)?.mention.page.id.replace(/-/g, '') || null }); continue; }
    if (mode === 'who') {
      if (t === 'paragraph' && /questions to ask/i.test(line)) { mode = 'whoQs'; continue; }
      if (bullet) out.who.push(line);
      continue;
    }
    if (mode === 'whoQs') { if (t === 'paragraph' && /who should read this book/i.test(line)) mode = 'who'; continue; }
    if (mode === 'review' && /^sorry,? i couldn/i.test(line)) continue;
    if (t === 'paragraph' || t === 'quote' || bullet) out[mode].push(bullet ? `• ${line}` : line);
  }
  const join = (a) => a.join('\n') || null;
  return { unity: join(out.unity), critique: join(out.critique), questions: out.questions, quotes: out.quotes, review: join(out.review), impressions: join(out.impressions), who: out.who, changed: join(out.changed) };
}

try {
  const pages = await queryAll(DB, { filter: { property: 'Inspectional Reading Status', status: { equals: 'Published' } } });

  const books = [];
  for (const p of pages) {
    const P = p.properties;
    const { unity, critique, questions, quotes, review, impressions, who, changed } = extract(await allBlocks(p.id));
    const noteIds = await relationIds(p.id, P.References);
    const notes = [];
    for (const nid of noteIds) { try { notes.push(await refNote(nid)); } catch (e) { console.warn(`[library] note ${nid}: ${e.message}`); } }
    books.push({
      id: p.id.replace(/-/g, ''),
      title: text(P.Name?.title),
      author: text(P.Author?.rich_text) || null,
      kind: P['Fiction?']?.select?.name || null,
      genres: names(P.Genres),
      topics: names(P.Topical),
      score: P['Rating Score']?.number ?? null,
      rating: P['Rating 2023']?.select?.name || null,
      finished: P['Last Read']?.date?.start || P['Date Finished (First Time)']?.date?.start || null,
      notes: notes.length || null,
      unity,
      critique,
      questions,
      // A quote that mentions one of the book's Reference notes shows that note's quote; otherwise the bullet text.
      quotes: quotes.map((q) => { const n = q.ref && notes.find((x) => x.id === q.ref); return n?.quote ? { text: n.quote, title: n.title, page: n.page } : { text: q.line }; }),
      review,
      impressions,
      who,
      changed,
      refNotes: notes,
    });
  }
  await writeFile(OUT, JSON.stringify({ source: 'notion', syncedAt: new Date().toISOString(), books }, null, 1));
  console.log(`[library] Synced ${books.length} published books (${books.filter((b) => b.unity).length} with unity statements, ${books.filter((b) => b.review).length} with old reviews, ${books.reduce((n, b) => n + b.refNotes.length, 0)} notes).`);
  // Short summary for checking the sync from CI logs (all of this is public on the site anyway).
  for (const b of books.filter((x) => x.unity || x.review || x.notes)) console.log(`[library]  - ${b.title.slice(0, 40)} | notes ${b.notes ?? 0} | unity ${b.unity ? 'y' : 'n'} | critique ${b.critique ? 'y' : 'n'} | qs ${b.questions.length} | quotes ${b.quotes.length} | who ${b.who.length} | imp ${b.impressions ? 'y' : 'n'} | changed ${b.changed ? 'y' : 'n'} | ${(b.unity || b.review || '').slice(0, 70).replace(/\n/g, ' ')}`);
} catch (err) {
  // A Notion hiccup should never block a deploy: keep the last committed snapshot.
  console.warn(`[library] Sync failed, keeping the committed snapshot: ${err.message}`);
}
