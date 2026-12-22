/**
 * Help-article integration. Sources `/help/articles/<slug>` URLs from the
 * public nestr.io sitemap, exposes simple token-overlap search by slug, and
 * fetches an article page lazily on demand (converting it to markdown so it
 * fits in a tool response).
 *
 * The internal `nestr_help` topics in topics.ts are curated MCP-flavoured
 * guidance. Articles are end-user UI docs. The tool routes between them:
 * exact internal topic match first, then article search/fetch.
 */

import { isImageMimeType, modelImageMimeType, normalizeMimeType } from "../util/image-types.js";

const SITEMAP_URL = "https://nestr.io/sitemap.xml";
const HELP_ARTICLE_PREFIX = "https://nestr.io/help/articles/";
const INDEX_TTL_MS = 15 * 60 * 1000;
const ARTICLE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

// Inline-image limits (base64 attachment for hosts that render images).
const DEFAULT_INLINE_IMAGES = 3;
const MAX_INLINE_IMAGES_CAP = 6; // upper bound when a caller raises maxImages
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB per source image — Webflow screenshots are far smaller
const IMAGE_CACHE_MAX = 50;
const MAX_IMAGE_WIDTH = 1200; // downscale wider screenshots to bound token cost
const IMAGE_JPEG_QUALITY = 80;

export type ArticleIndexEntry = { slug: string; url: string };
export type ArticleSearchHit = ArticleIndexEntry & { score: number };

type IndexCache = { entries: ArticleIndexEntry[]; expiresAt: number };
type ArticleCache = { markdown: string; title: string; description: string; expiresAt: number };

type MetaCache = { title: string; description: string; expiresAt: number };
type ImageCache = { data: string; mimeType: string; expiresAt: number };

let indexCache: IndexCache | null = null;
const articleCache = new Map<string, ArticleCache>();
const metaCache = new Map<string, MetaCache>();
const imageCache = new Map<string, ImageCache>();

// Test-only: reset caches between cases without poking at module internals.
export function _resetCaches(): void {
  indexCache = null;
  articleCache.clear();
  metaCache.clear();
  imageCache.clear();
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load (or return cached) the list of help-article slugs from the sitemap.
 * Sitemap is plain XML with `<loc>...</loc>` entries; we only need the URLs,
 * so a regex extract is cheaper than pulling in an XML parser.
 */
export async function loadArticleIndex(): Promise<ArticleIndexEntry[]> {
  if (indexCache && Date.now() < indexCache.expiresAt) {
    return indexCache.entries;
  }
  const res = await fetchWithTimeout(SITEMAP_URL);
  if (!res.ok) {
    throw new Error(`Sitemap fetch failed: ${res.status} ${res.statusText}`);
  }
  const xml = await res.text();
  const entries: ArticleIndexEntry[] = [];
  for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const url = match[1].trim();
    if (url.startsWith(HELP_ARTICLE_PREFIX)) {
      const slug = url.slice(HELP_ARTICLE_PREFIX.length).replace(/\/$/, "");
      if (slug) entries.push({ slug, url });
    }
  }
  indexCache = { entries, expiresAt: Date.now() + INDEX_TTL_MS };
  return entries;
}

/**
 * Extra search keywords for articles whose slug undersells their content, so a
 * query like "kanban" or "burndown" still finds `scrum-agile-app`. Keyed by
 * slug; merged into the search haystack alongside the slug-as-words. This is
 * the synonym layer — keep it focused on real user vocabulary that the slug
 * itself omits.
 *
 * A few entries carry non-English terms. Support runs Spanish and Italian
 * queues, and a question asked in Spanish otherwise matches nothing here: the
 * slugs are English and so is every other keyword. This is a targeted synonym
 * set for the vocabulary that has actually cost us a ticket, not a full
 * localisation. Accents are folded on both sides (see `fold`), so writing
 * "pestañas" also answers "pestanas".
 */
const ARTICLE_KEYWORDS: Record<string, string[]> = {
  // The personal pages in the sidebar (Workspaces or Dashboard, Circles & roles, Projects,
  // Todos, Feedback) are documented here with their links. An assistant asked
  // "where is the page with my roles" once invented /n/{workspaceId}?s=1#roles instead,
  // so the "my <thing> page" vocabulary has to land on this article.
  //
  // Matching is substring-based (haystack.includes(token)), so every keyword here
  // must not CONTAIN a common query word: "address" took every "add" question,
  // "start page" every "start", "personal" every "person", "overview" every "view", "assigned to me"
  // every "assign".
  // Nor may it add a topic noun another article owns: "my projects" and "my todos"
  // tied with projects-and-todos and won on the alphabetical tiebreak. "page" is
  // what separates "my todos page" from "add a todo", so it carries the routing.
  // "my roles" stays: roles questions without "page" still tie three ways, and the
  // tiebreak gives those to building-your-org-structure.
  "navigating-nestr": ["sidebar", "menu", "navigation", "navigate", "home", "homepage", "page", "pages", "url", "my roles", "pagina"],
  // The dashboard, Focus and Coaching each have their own article. Same substring rule
  // as above, so three words stay out on purpose: "plan" belongs to pricing (the
  // alphabetical tiebreak would hand "change my plan" to the focus article), and
  // "upcoming" and "follow up" hold "up", which is in every "set up ..." question.
  // "daily plan" still lands: "daily" ties with pricing's "plan" and wins the tiebreak.
  "home-dashboard-widgets-and-daily-briefing": ["dashboards", "old dashboard", "new dashboard", "widget", "tile", "tiles", "briefings", "attention"],
  "focus-today-waiting-due-and-snooze": ["daily", "waiting list", "snoozed", "snoozing", "unsnooze", "postpone", "defer", "remind", "reminder", "overdue", "priorities", "prioritise", "prioritize"],
  "coaching-app": ["coach", "coaches", "mentor", "mentoring", "nudge", "nudges", "coaching trigger"],
  "notifications-and-email-settings": ["notification", "emails", "daily email", "digest", "unsubscribe"],
  "customising-your-navigation": ["customise", "customize", "sidebar", "hide", "rearrange"],
  "scrum-agile-app": ["sprint", "sprints", "kanban", "backlog", "burndown", "epic", "epics", "milestone", "milestones", "iteration", "userstory", "story", "stories", "standup", "velocity", "board"],
  "running-meetings-in-nestr": ["daily standup", "meeting", "meetings", "schedule", "scheduling", "recurring", "tactical", "governance", "standup", "retro", "retrospective", "facilitation", "facilitator", "agenda", "minutes", "notes", "pdf", "download", "export", "report", "outcome", "outcomes", "checkin", "check-in", "election", "elections"],
  // Removing or converting a role, circle or policy is not a delete button anywhere
  // in the app: it is a toggle under "Advanced options" on a governance proposal
  // part, so "how do I delete a role" has to land here rather than on the
  // deleted-items or user-management articles. Hence the role/circle/policy nouns
  // alongside the remove/convert/restructure verbs.
  "tensions-and-governance-proposals": ["proposal", "proposals", "holacracy", "sociocracy", "amend", "amendment", "objection", "consent", "role", "roles", "circle", "circles", "policy", "policies", "remove", "removing", "removal", "delete", "deleting", "restructure", "restructuring", "reorganise", "reorganize", "convert", "conversion", "dissolve", "disband", "advanced options", "electable"],
  // The slug already carries "recovering", "deleted" and "undo", so those verbs
  // score on their own. What scored zero was every other way people ask: restore,
  // undelete, and the nouns for where they think things go (trash, bin, recycle
  // bin). Deleted items are now findable and restorable from search, so those
  // questions have a real answer and must reach this article. Deliberately NOT
  // listed: "delete" and "remove". Deleting a role, circle or policy is a
  // governance proposal, and tensions-and-governance-proposals owns that
  // vocabulary; adding it here would steal those queries on the alphabetical
  // tiebreak.
  "recovering-deleted-items-undo-activity-stream": ["restore", "restoring", "restored", "recovery", "undelete", "trash", "bin", "recycle bin", "lost", "missing", "gone", "disappeared", "bring back", "get back", "accidentally", "mistake", "deleted filter", "include-deleted", "restaurar", "recuperar", "papelera", "eliminado", "ripristinare", "recuperare", "cestino", "eliminato"],
  // Both stem from questions the bot deflected in Oct 2026. The slugs say "forgot"
  // and "insights"; these catch the other ways people ask.
  "forgot-your-password": ["password", "forgotten", "reset", "login", "signin", "locked"],
  "workspace-insights": ["analytics", "report", "reports", "reporting", "statistics", "stats", "metrics", "heatmap"],
  "nestr-the-power-of-labels": ["tag", "tags", "tagging"],
  "building-your-org-structure-roles-circles": ["hierarchy", "department", "team", "org", "orgchart", "chart", "accountability", "accountabilities"],
  "giving-or-requesting-feedback-in-nestr": ["review", "praise", "kudos", "appraisal"],
  "projects-and-todos-creating-tracking-managing-work": ["task", "tasks", "todo", "todos", "project", "projects", "checklist", "deadline", "due date"],
  "nestr-mcp-connect-ai-assistants-to-your-workspace": ["mcp", "assistant", "assistants", "claude", "cursor", "llm", "agent"],
  "chat-channels-and-communication-in-nestr": ["chat", "message", "messaging", "channel", "channels", "notification", "notifications", "mention", "comment"],
  "managing-users-invitations-permissions": ["invite", "invitation", "permission", "permissions", "member", "members", "user", "users", "access", "seat", "seats", "membership", "onboard", "offboard", "deactivate", "remove", "join", "team"],
  // A prospect asked what Nestr costs and was told "starter: environ 99 EUR/mois"
  // and "pro: environ 199 EUR/mois" — flat tiers that do not exist, roughly seven
  // times the real per-seat price. The execution record shows that run made no
  // tool calls at all: it never searched, so no amount of indexing here would
  // have caught it (the retrieval trigger is a skill problem, see the `pricing`
  // topic). What the incident did expose, when the rest of the vocabulary was
  // measured afterwards, is that only 4 of 19 natural phrasings reached this
  // article at all — "how much does nestr cost" lost to getting-started-with-nestr
  // on the word "nestr" alone. So this list closes the English vocabulary the slug
  // omits, and nothing more.
  //
  // Deliberately NOT translated into every language the queues run in. Every help
  // query issued in production so far has arrived in English — the model already
  // translates before it searches — so per-language keyword sets would be an
  // unbounded maintenance cost against a problem that is not happening. The
  // safety net for a query that does arrive in another language is the
  // empty-result message, which tells the caller the corpus is English and to
  // retry; that covers every article at once instead of this one by hand.
  "pricing-plans-what-you-pay-for": ["pricing", "price", "prices", "plan", "plans", "billing", "bill", "subscription", "subscribe", "cost", "costs", "how much", "expensive", "cheap", "payment", "pay", "paid", "seat", "seats", "per user", "per seat", "per month", "monthly", "annual", "annually", "yearly", "membership", "invoice", "invoices", "upgrade", "downgrade", "renew", "renewal", "quantity", "licence", "license", "free", "free plan", "trial", "tier", "tiers", "credit", "credits", "ai credit", "ai credits", "top up", "topup", "quote", "budget"],
  "nestr-search": ["operator", "operators", "syntax", "query", "queries", "search", "find", "filter", "filters", "groupby", "groupbycol", "grouping", "column", "columns", "board", "kanban", "sort", "sorting", "saved"],
  "customising-views": ["view", "views", "layout", "list", "lists", "column", "columns", "board", "kanban", "group", "groupby", "groupbycol", "grouping", "filter", "filters", "sort", "sorting", "display"],
  "customising-tabs": ["tab", "tabs", "saved", "search", "section", "sections", "subtab", "board", "kanban", "column", "columns", "groupbycol", "customise", "customize", "order", "reorder", "ordering", "sort", "position", "move", "arrange", "rearrange", "drag", "left", "right", "first", "last", "pestaña", "pestañas", "scheda", "schede", "orden", "ordenar", "reordenar", "ordine", "ordinare", "mover", "spostare", "izquierda", "sinistra"],
  "customising-your-nestr-workspace": ["customise", "customize", "customisation", "customization", "configure", "tailor", "adapt"],
  "custom-fields": ["field", "fields", "custom field", "notes", "dropdown", "drop down", "status", "select", "options", "checkbox", "currency", "percentage", "formula", "slider", "range", "date field", "text field", "property", "properties", "attribute", "metadata", "schema", "tagalong", "capture", "record", "order", "reorder", "ordering", "sort", "position", "move", "arrange", "rearrange", "drag", "campo", "campos", "campi", "orden", "ordenar", "reordenar", "ordine", "ordinare"],
  "okrs-app": ["okr", "okrs", "objective", "objectives", "key result", "keyresult", "goal", "goals", "gauge", "target"],
  "rights-management": ["rights", "role rights", "restrict", "restriction", "view only", "viewonly", "read only", "edit rights"],
};

/**
 * Phrases that count only when the query holds every one of their words, in any
 * order. ARTICLE_KEYWORDS cannot do this: each word of a keyword there scores on
 * its own, so "turn off an app" also took "turn off recurring tasks". Use this
 * table when a phrase needs a common verb to mean anything. A query word matches
 * in the singular or with a plural "s".
 */
const ARTICLE_PHRASES: Record<string, string[]> = {
  "configuring-your-workspace-settings-features-visibility": ["turn off app", "turn on app", "turn off feature", "turn on feature"],
  "home-dashboard-widgets-and-daily-briefing": ["back dashboard", "switch dashboard"],
  "notifications-and-email-settings": [
    "turn off email", "turn off notification", "turn off digest", "turn off reminder",
    "turn on email", "turn on notification", "turn on digest", "turn on reminder",
  ],
  "pricing-plans-what-you-pay-for": ["switch plan"],
};

/** The article's phrases whose every word is in the query. */
function matchedPhrases(slug: string, queryTokens: string[]): string[] {
  return (ARTICLE_PHRASES[slug] ?? []).filter(phrase => {
    return phrase.split(" ").every(word => {
      return queryTokens.includes(word) || queryTokens.includes(`${word}s`);
    });
  });
}

/**
 * Classic Levenshtein distance, capped for our needs. Only used to rescue
 * near-miss typos (e.g. "scum" → "scrum") against single words, so the full
 * matrix on short inputs is fine. Returns early past our max threshold.
 */
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  const prev = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = tmp;
    }
  }
  return prev[n];
}

/**
 * Strip diacritics so an accented query token can match an unaccented keyword
 * and the reverse. Without this the tokenizer's `[^a-z0-9]+` split treats every
 * accent as a separator, shredding "pestañas" into "pesta" + "as" — and "as"
 * then substring-matches half the corpus, which is worse than no match at all.
 */
function fold(value: string): string {
  return value.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

/**
 * Grammar, not topic. Dropped from a query before scoring — see the note in
 * searchArticleIndex for why these actively mislead rather than merely add
 * nothing. Already folded (no diacritics), and only words of two characters or
 * more, since shorter tokens never reach the scorer anyway.
 */
const STOP_TOKENS = new Set([
  // the product itself
  "nestr",
  // en
  "the", "an", "and", "or", "of", "in", "on", "at", "to", "for", "with", "from", "by",
  "is", "are", "am", "be", "been", "was", "were", "do", "does", "did", "can", "could",
  "will", "would", "should", "have", "has", "had", "it", "its", "this", "that", "these",
  "those", "my", "me", "we", "our", "you", "your", "us", "he", "she", "they", "them",
  "what", "which", "who", "when", "where", "why", "there", "here", "if", "so", "as",
  "not", "no", "any", "all", "some", "get", "want", "need", "please",
  // fr
  "le", "la", "les", "un", "une", "des", "du", "de", "et", "ou", "est", "sont", "que",
  "qui", "quel", "quels", "quelle", "quelles", "je", "vous", "nous", "il", "elle",
  "pour", "avec", "dans", "sur", "au", "aux", "ce", "cette", "mon", "ma", "mes",
  // es
  "el", "los", "las", "una", "unos", "unas", "del", "por", "para", "con", "es", "son",
  "que", "cual", "cuales", "yo", "usted", "nosotros", "mi", "mis", "su", "sus", "como",
  // it
  "lo", "gli", "uno", "dei", "delle", "della", "dello", "degli", "che", "chi", "sono",
  "per", "con", "nel", "nella", "mio", "mia", "miei", "come", "qual", "quale",
  // de
  "der", "die", "das", "den", "dem", "ein", "eine", "einen", "einer", "und", "oder",
  "ist", "sind", "wie", "was", "wo", "wer", "ich", "wir", "sie", "mein", "meine", "fur",
  // nl
  "het", "een", "en", "of", "van", "voor", "met", "op", "in", "hoe", "wat", "wie",
  "waar", "ik", "wij", "mijn", "zijn", "is",
  // pt
  "um", "uma", "dos", "das", "por", "para", "com", "que", "qual", "quais", "meu",
  "minha", "como", "sao",
]);

/**
 * Token-overlap search against slug-as-words plus curated keywords. Slugs are
 * descriptive (e.g. `building-your-org-structure-roles-circles`), so
 * dash-to-space gives a usable signal without fetching every article's title.
 * Exact substring matches score 1; a typo rescued by Levenshtein scores 0.5,
 * so an exact hit always outranks a fuzzy one.
 */
export function searchArticleIndex(
  entries: ArticleIndexEntry[],
  query: string,
  limit = 10,
): ArticleSearchHit[] {
  // "e-mail" would split into "e" and "mail", and neither is the word "email".
  // Pasted text can hold a Unicode hyphen, dash or minus instead of "-".
  const allTokens = fold(query)
    .replace(/\be[- \u2010-\u2013\u2212]mail/g, "email")
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 2);
  // Words that carry no topic signal are dropped before scoring. They are not
  // merely neutral here: matching is substring-based, so "do" scores against
  // "downgrade", "le" against "licence" and "est" against "requests", and a
  // question made mostly of grammar quietly picks its answer out of whichever
  // article happens to contain those letters. "quel est le prix" chose
  // customising-tabs that way. The list is closed-class words only — articles,
  // pronouns, auxiliaries and prepositions in the languages the queues run in —
  // never a noun anyone could be asking about.
  //
  // "nestr" is in the same bucket for the same reason: it is in most questions
  // and in several slugs, so it separates nothing while deciding ties. "how much
  // does nestr cost" chose getting-started-with-nestr on the strength of the
  // product name alone.
  const meaningful = allTokens.filter(t => !STOP_TOKENS.has(t));
  const tokens = meaningful.length > 0 ? meaningful : allTokens;
  if (tokens.length === 0) return [];
  const hits: ArticleSearchHit[] = [];
  for (const entry of entries) {
    const slugWords = fold(entry.slug).replace(/-/g, " ");
    const keywords = [...(ARTICLE_KEYWORDS[entry.slug] ?? []), ...matchedPhrases(entry.slug, allTokens)];
    const haystack = fold(keywords.length ? `${slugWords} ${keywords.join(" ")}` : slugWords);
    const words = haystack.split(/\s+/).filter(Boolean);
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        score += 1; // exact substring match (original behaviour)
      } else if (token.length >= 4) {
        // Typo rescue: allow 1 edit for short tokens, 2 for longer ones.
        const threshold = token.length >= 7 ? 2 : 1;
        if (words.some(w => w.length >= 4 && levenshtein(w, token) <= threshold)) {
          score += 0.5; // weaker than exact, so exact matches win ties
        }
      }
    }
    if (score > 0) hits.push({ ...entry, score });
  }
  hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
  return hits.slice(0, limit);
}

/**
 * Fetch a single article and convert to a readable markdown payload. Cached
 * per-slug for ARTICLE_TTL_MS. The conversion is intentionally lossy —
 * Webflow output is noisy, and the LLM only needs the textual body.
 */
export async function fetchArticleMarkdown(slug: string): Promise<{
  slug: string;
  url: string;
  title: string;
  description: string;
  markdown: string;
}> {
  const cleanSlug = slug.replace(/^\/+|\/+$/g, "");
  const cached = articleCache.get(cleanSlug);
  if (cached && Date.now() < cached.expiresAt) {
    return {
      slug: cleanSlug,
      url: HELP_ARTICLE_PREFIX + cleanSlug,
      title: cached.title,
      description: cached.description,
      markdown: cached.markdown,
    };
  }
  const url = HELP_ARTICLE_PREFIX + cleanSlug;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    throw new Error(`Article fetch failed for "${cleanSlug}": ${res.status} ${res.statusText}`);
  }
  const html = await res.text();
  const { title, description } = extractArticleMeta(html);
  const markdown = htmlToMarkdown(extractArticleBody(html, title));
  articleCache.set(cleanSlug, {
    title,
    description,
    markdown,
    expiresAt: Date.now() + ARTICLE_TTL_MS,
  });
  metaCache.set(cleanSlug, { title, description, expiresAt: Date.now() + ARTICLE_TTL_MS });
  return { slug: cleanSlug, url, title, description, markdown };
}

/**
 * Fetch just an article's title + description, for search-result snippets,
 * without converting the whole body. Reuses a full-article or prior meta cache
 * entry when one is fresh, and caches meta separately so repeated searches are
 * cheap. Throws on a non-OK response — callers enrich best-effort and fall back
 * to the bare slug on failure.
 */
export async function fetchArticleMeta(slug: string): Promise<{ slug: string; title: string; description: string }> {
  const cleanSlug = slug.replace(/^\/+|\/+$/g, "");
  const cachedMeta = metaCache.get(cleanSlug);
  if (cachedMeta && Date.now() < cachedMeta.expiresAt) {
    return { slug: cleanSlug, title: cachedMeta.title, description: cachedMeta.description };
  }
  const full = articleCache.get(cleanSlug);
  if (full && Date.now() < full.expiresAt) {
    return { slug: cleanSlug, title: full.title, description: full.description };
  }
  const res = await fetchWithTimeout(HELP_ARTICLE_PREFIX + cleanSlug);
  if (!res.ok) {
    throw new Error(`Article meta fetch failed for "${cleanSlug}": ${res.status} ${res.statusText}`);
  }
  const { title, description } = extractArticleMeta(await res.text());
  metaCache.set(cleanSlug, { title, description, expiresAt: Date.now() + ARTICLE_TTL_MS });
  return { slug: cleanSlug, title, description };
}

export type ArticleImage = { url: string; caption: string; decorative: boolean };

/**
 * Pull the in-body images out of converted article markdown as structured data
 * so callers can surface screenshots as first-class items (some MCP hosts
 * render them inline; text-only clients still get the caption + URL). SVGs are
 * skipped — on these pages they're UI chrome/icons, not content. Dedupes by
 * URL, preserves document order. Run this on the article body markdown so nav
 * and marketing imagery (already cut by extractArticleBody) stays out.
 *
 * Each image is flagged `decorative` when it has no caption OR appears before
 * the first content heading (the header/category-bar thumbnail at the top of an
 * article). Decorative images are listed and remain addressable by index, but
 * are never part of the default selection. "First content heading" is the second
 * heading in the body — the first is the article title — so when a body has no
 * sub-headings the position rule is skipped and only the caption test applies.
 */
export function extractImages(markdown: string): ArticleImage[] {
  const headings = [...markdown.matchAll(/^#{1,6}[ \t]+/gm)];
  const firstContentHeadingPos = headings.length >= 2 ? (headings[1].index ?? -1) : -1;
  const seen = new Set<string>();
  const images: ArticleImage[] = [];
  // Matches `![alt](url)` and the inner image of a linked image `[![alt](url)](href)`.
  for (const m of markdown.matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const url = m[2].trim();
    if (!url || seen.has(url) || /\.svg(\?|#|$)/i.test(url)) continue;
    seen.add(url);
    const caption = m[1].trim();
    const beforeContent = firstContentHeadingPos >= 0 && (m.index ?? 0) < firstContentHeadingPos;
    images.push({ url, caption, decorative: !caption || beforeContent });
  }
  return images;
}

export type InlineArticleImage = ArticleImage & { index: number; data: string; mimeType: string };

/** Clamp a caller-supplied maxImages to [1, MAX_INLINE_IMAGES_CAP], default 3. */
export function clampMaxImages(max?: number): number {
  if (max === undefined || !Number.isFinite(max) || max < 1) return DEFAULT_INLINE_IMAGES;
  return Math.min(Math.floor(max), MAX_INLINE_IMAGES_CAP);
}

/**
 * Decide which images (by index into `images`) to attach inline.
 *
 * - Explicit `indexes`: the caller picked specific entries from the numbered
 *   list, so honour them verbatim — valid, de-duped, in the given order, with
 *   NO cap (overrides maxImages and the default selection, so a decorative
 *   image can still be attached on explicit request).
 * - Default: the first `max` non-decorative (content) images in document order.
 *   This skips the uncaptioned hero/avatar and any header thumbnail before the
 *   first content heading; masthead/footer imagery is already gone because we
 *   only see body markdown.
 */
export function selectImageIndexes(
  images: ArticleImage[],
  opts: { indexes?: number[]; max?: number } = {},
): number[] {
  const n = images.length;
  if (opts.indexes && opts.indexes.length > 0) {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const idx of opts.indexes) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n && !seen.has(idx)) {
        seen.add(idx);
        out.push(idx);
      }
    }
    return out;
  }
  const cap = clampMaxImages(opts.max);
  const out: number[] = [];
  for (let i = 0; i < n && out.length < cap; i++) {
    if (!images[i].decorative) out.push(i);
  }
  return out;
}

/**
 * Guard the image URLs we'll fetch server-side. Image URLs come from
 * Nestr-authored help articles (low risk), but we still only fetch public
 * https origins — never loopback, link-local, or private ranges — as
 * defence-in-depth against SSRF.
 */
function isFetchableImageUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  // Reject IPv6 literals outright. Legit CDN/help image URLs use DNS hostnames,
  // and IPv6 range-matching is unreliable (Node normalises ::ffff:127.0.0.1 to
  // ::ffff:7f00:1). URL.hostname brackets any IPv6 literal, so this single check
  // covers loopback, link-local, unique-local, and IPv4-mapped addresses.
  if (host.startsWith("[")) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host === "0.0.0.0") return false;
  if (/^(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
  return true;
}

function mimeFromExtension(url: string): string | null {
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  return null;
}

/**
 * Downscale/recompress an image to keep inline token cost reasonable: anything
 * wider than MAX_IMAGE_WIDTH is resized (aspect preserved) and re-encoded as
 * JPEG. Images already within bounds are returned untouched. Uses jimp (pure
 * JS — no native deps, so it builds on the alpine image), loaded lazily and
 * wrapped so any failure (or jimp being absent) degrades to the original bytes
 * rather than dropping the image.
 */
async function downscaleImage(buf: Buffer, mimeType: string): Promise<{ data: Buffer; mimeType: string }> {
  try {
    const { Jimp } = await import("jimp");
    const img = await Jimp.read(buf);
    if (img.width <= MAX_IMAGE_WIDTH) return { data: buf, mimeType }; // already small enough
    // Resize (aspect preserved) and re-encode to JPEG. We always take the
    // resized version when the source is wide: model image-token cost tracks
    // pixel count, so fewer pixels is the win even if JPEG bytes don't shrink.
    img.resize({ w: MAX_IMAGE_WIDTH });
    // 4:4:4 keeps coloured text in screenshots sharp; jimp 2 defaults to 4:2:0
    // below quality 90.
    const out = Buffer.from(
      await img.getBuffer("image/jpeg", { quality: IMAGE_JPEG_QUALITY, chromaSubsampling: "4:4:4" }),
    );
    return { data: out, mimeType: "image/jpeg" };
  } catch {
    return { data: buf, mimeType };
  }
}

/**
 * Fetch a single image and return it as base64 + MIME type for an MCP `image`
 * content block, or null if it can't be safely inlined (disallowed URL,
 * non-image content, too large, or any network error). Wide images are
 * downscaled to bound token cost. Best-effort by design — callers fall back to
 * the text URL list. Bounded FIFO cache by URL (oldest entry evicted once the
 * cap is reached).
 */
export async function fetchImageAsBase64(url: string): Promise<{ data: string; mimeType: string } | null> {
  if (!isFetchableImageUrl(url)) return null;
  const cached = imageCache.get(url);
  if (cached && Date.now() < cached.expiresAt) {
    return { data: cached.data, mimeType: cached.mimeType };
  }
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;
    const contentType = normalizeMimeType(res.headers?.get?.("content-type"));
    // Only a type the model accepts as an image: anything else (SVG chrome and
    // icons, but also BMP/AVIF/HEIC) is a 400 on the agent's forwarding call.
    // The extension is a fallback for a server that typed the body as something
    // other than an image, never a second opinion on one that did: an AVIF
    // served from a .png URL would otherwise be relabelled as PNG it isn't.
    const sourceMime = isImageMimeType(contentType) ? modelImageMimeType(contentType) : mimeFromExtension(url);
    if (!sourceMime) return null;
    const declaredLength = Number(res.headers?.get?.("content-length") || 0);
    if (declaredLength > MAX_IMAGE_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) return null;
    const reduced = await downscaleImage(buf, sourceMime);
    const data = reduced.data.toString("base64");
    const mimeType = reduced.mimeType;
    if (imageCache.size >= IMAGE_CACHE_MAX) {
      const oldest = imageCache.keys().next().value;
      if (oldest !== undefined) imageCache.delete(oldest);
    }
    imageCache.set(url, { data, mimeType, expiresAt: Date.now() + ARTICLE_TTL_MS });
    return { data, mimeType };
  } catch {
    return null;
  }
}

/**
 * Fetch the selected article images (see selectImageIndexes) as inline base64
 * blocks, carrying each image's index in the full list. Concurrent and
 * best-effort — any that can't be inlined are dropped.
 */
export async function collectArticleImages(
  images: ArticleImage[],
  opts: { indexes?: number[]; max?: number } = {},
): Promise<InlineArticleImage[]> {
  const indexes = selectImageIndexes(images, opts);
  const settled = await Promise.all(
    indexes.map(async i => {
      const bytes = await fetchImageAsBase64(images[i].url);
      return bytes ? { ...images[i], index: i, ...bytes } : null;
    }),
  );
  return settled.filter((r): r is InlineArticleImage => r !== null);
}

/**
 * Pull title + description from the article's JSON-LD `TechArticle` block
 * when present (every article currently includes one). Falls back to
 * `<title>` / `<meta name="description">` tags.
 */
export function extractArticleMeta(html: string): { title: string; description: string } {
  let title = "";
  let description = "";

  for (const match of html.matchAll(
    /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of candidates) {
        if (item && typeof item === "object" && item["@type"] === "TechArticle") {
          title = String(item.headline || "").trim();
          description = String(item.description || "").trim();
          break;
        }
      }
      if (title) break;
    } catch {
      // ignore malformed JSON-LD; fall through to meta tags
    }
  }

  if (!title) {
    const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (m) title = decodeEntities(m[1]).replace(/\s*\|\s*Nestr Help\s*$/, "").trim();
  }
  if (!description) {
    const m = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    if (m) description = decodeEntities(m[1]).trim();
  }
  return { title, description };
}

/**
 * Best-effort extraction of the article body. We can't rely on a single
 * named container on Webflow output, so we cut from the article's `<h1>`
 * down to where chrome resumes (footer / nav). When the page has multiple
 * `<h1>` elements (Webflow's hidden signup form puts one in before the
 * article), pass `headlineHint` so we can pick the matching one.
 */
export function extractArticleBody(html: string, headlineHint?: string): string {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1] : html;

  // Drop <script>, <style>, <noscript>, <svg>, and head leftovers before any
  // text-extraction so they don't bleed into the markdown.
  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "");

  // Pick the right <h1> to start from. If a headline hint is provided, find
  // the <h1> whose visible text contains it (case-insensitive substring).
  // Falls back to the first <h1>, which is correct for pages with a single
  // article heading.
  const h1Re = /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi;
  const h1Matches = [...body.matchAll(h1Re)];
  let startIdx = -1;
  if (headlineHint && h1Matches.length > 1) {
    const needle = headlineHint.toLowerCase().trim();
    for (const m of h1Matches) {
      const inner = m[1].replace(/<[^>]+>/g, "").toLowerCase().trim();
      if (inner && needle.includes(inner) || inner.includes(needle)) {
        startIdx = m.index ?? -1;
        break;
      }
    }
  }
  if (startIdx < 0) {
    const firstH1 = body.search(/<h1\b/i);
    startIdx = firstH1;
  }
  if (startIdx > -1) body = body.slice(startIdx);

  // Cut at the start of the page footer. Webflow uses both `<footer>` and
  // `<div class="footer">` patterns; match either. We also stop at a
  // "related articles" section if present, which sits between the article
  // body and the footer on some templates.
  const cutRes = [
    /<footer\b/i,
    /<div[^>]+class=["'][^"']*\bfooter\b[^"']*["']/i,
    /<div[^>]+class=["'][^"']*\brelated-articles?\b[^"']*["']/i,
  ];
  let cutIdx = -1;
  for (const re of cutRes) {
    const idx = body.search(re);
    if (idx > -1 && (cutIdx < 0 || idx < cutIdx)) cutIdx = idx;
  }
  if (cutIdx > -1) body = body.slice(0, cutIdx);

  return body;
}

/**
 * Minimal HTML → markdown converter. Handles the elements that actually show
 * up in the article body (headings, paragraphs, lists, links, emphasis,
 * inline code, line breaks). Anything else is reduced to its text content.
 * Not a general-purpose converter — just enough that the LLM can read it.
 */
export function htmlToMarkdown(html: string): string {
  let out = html;

  // Inline elements first — block handlers call stripTags() on their inner
  // content to clean leftover tags, which would otherwise drop these
  // conversions before they take effect.
  //
  // Images come before links so a linked image (`<a><img/></a>`) survives the
  // outer link conversion as a markdown linked-image (`[![alt](src)](href)`).
  // No transformations are applied to the URL — Webflow CDN URLs are returned
  // as-is so MCP hosts that can render images inline (Claude, Claude Desktop,
  // and similar) display them, while text-only clients still see the alt.
  out = out.replace(/<img\b([^>]*)\/?>/gi, (_m, attrs) => {
    const srcMatch = attrs.match(/\bsrc=["']([^"']+)["']/i);
    if (!srcMatch) return "";
    const altMatch = attrs.match(/\balt=["']([^"']*)["']/i);
    const src = srcMatch[1];
    const alt = (altMatch?.[1] ?? "").trim();
    return `![${alt}](${src})`;
  });
  out = out.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
    const text = stripTags(inner).trim();
    return text ? `[${text}](${href})` : href;
  });
  out = out.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => `**${stripTags(inner)}**`);
  out = out.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => `*${stripTags(inner)}*`);
  out = out.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => `\`${stripTags(inner)}\``);
  out = out.replace(/<br\s*\/?>/gi, "\n");

  // Block elements next — by now the inline replacements have been made, so
  // stripTags() inside these handlers only removes leftover tag noise rather
  // than discarding markdown markers.
  out = out.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    return `\n\n${"#".repeat(Number(level))} ${stripTags(inner).trim()}\n\n`;
  });
  out = out.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) => {
    return `\n\n${stripTags(inner).trim()}\n\n`;
  });
  out = out.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${stripTags(inner).trim()}`);
  out = out.replace(/<\/?(ul|ol)[^>]*>/gi, "\n");
  out = out.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");

  // Strip remaining tags but keep their inner text.
  out = stripTags(out);

  // Normalise whitespace: collapse 3+ newlines, trim trailing spaces on each
  // line, and tidy the head/tail.
  out = decodeEntities(out)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

function stripTags(input: string): string {
  return input.replace(/<[^>]+>/g, "");
}

function decodeEntities(input: string): string {
  return input
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}
