/**
 * Query words that point at a curated internal `nestr_help` topic.
 *
 * `nestr_help` matches `topic` against HELP_TOPICS by exact key, and `search`
 * against the public article corpus only. Neither finds a capability the caller
 * names by its own word rather than by our topic key: an assistant looking for
 * "snooze" got nothing, because the topic is called `scheduled-changes`. This
 * table closes that gap in both modes.
 *
 * Keyed by topic key, in the order matches should be offered, so the first hit
 * is the topic that answers the question and the rest are context. A single
 * word matches a query token exactly, not as a substring, so every inflection
 * is listed: substring matching let "post a comment" hit "postpone". An entry
 * containing a space is matched as a phrase against the whole query. A word
 * must not be one another topic owns, and must not be a common query word.
 */
export const TOPIC_KEYWORDS: Record<string, string[]> = {
  "scheduled-changes": [
    "snooze", "snoozed", "snoozes", "snoozing", "snoozable", "unsnooze",
    "postpone", "postpones", "postponed", "postponing",
    "defer", "defers", "deferred", "deferring", "later",
    "not now", "not today", "bring it back", "bring this back", "come back later",
    "remind me later", "hide until",
  ],
  "daily-plan": [
    "snooze", "snoozed", "snoozes", "snoozing",
    "postpone", "postpones", "postponed", "postponing",
    "daily plan", "today list", "waiting list", "due list", "focus panel", "focus list", "overdue",
  ],
};

/**
 * The internal topics whose vocabulary a free-text query hits, best first.
 * Empty when nothing matches, which is the normal case.
 */
export function topicsForQuery(query: string): string[] {
  const folded = query.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
  const tokens = folded.split(/[^a-z0-9]+/).filter(t => { return t.length >= 3; });
  const scored = Object.entries(TOPIC_KEYWORDS).map(([key, keywords]) => {
    const words = new Set(keywords.filter(k => { return !k.includes(" "); }));
    const phrases = keywords.filter(k => { return k.includes(" "); });
    let score = 0;
    for (const token of tokens) {
      if (words.has(token)) score += 1;
    }
    for (const phrase of phrases) {
      if (folded.includes(phrase)) score += 1;
    }
    return { key, score };
  });
  return scored
    .filter(entry => { return entry.score > 0; })
    .sort((a, b) => { return b.score - a.score; })
    .map(entry => { return entry.key; });
}
