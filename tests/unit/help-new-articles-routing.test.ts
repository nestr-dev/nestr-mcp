import { describe, it, expect } from "vitest";
import { searchArticleIndex } from "../../src/help/articles.js";
import { isKnownArticleSlug, relatedArticlesForTopic, relatedTopicForArticle } from "../../src/help/cross-links.js";
import { topicsForQuery } from "../../src/help/topic-keywords.js";
import CORPUS_SLUGS from "../helpers/article-slugs.json" with { type: "json" };

/**
 * The home dashboard, Focus and Coaching articles, measured against every slug in the
 * corpus: keywords match as substrings and ties break alphabetically, so a wrong winner
 * only shows when all the articles that could win are there.
 */
const CORPUS = CORPUS_SLUGS.map(slug => ({ slug, url: `https://nestr.io/help/articles/${slug}` }));
const top = (query: string) => searchArticleIndex(CORPUS, query)[0]?.slug ?? "nothing";

const DASHBOARD = "home-dashboard-widgets-and-daily-briefing";
const FOCUS = "focus-today-waiting-due-and-snooze";
const COACHING = "coaching-app";

describe("new features are found by the words people use", () => {
  it.each([
    ["dashboard", DASHBOARD],
    ["how do I switch to the new dashboard", DASHBOARD],
    ["go back to the old dashboard", DASHBOARD],
    ["add a widget", DASHBOARD],
    ["daily briefing", DASHBOARD],
    ["needs my attention", DASHBOARD],
    ["focus", FOCUS],
    ["what is the focus panel", FOCUS],
    ["daily plan", FOCUS],
    ["plan my day", FOCUS],
    ["snooze a todo", FOCUS],
    ["postpone something until next week", FOCUS],
    ["waiting list", FOCUS],
    ["remind me later", FOCUS],
    ["what is overdue", FOCUS],
    ["coaching", COACHING],
    ["coaching triggers", COACHING],
    ["coach new facilitators", COACHING],
    // These share no word with the slug, so only the keywords can find them.
    ["find a mentor", COACHING],
    ["mentoring", COACHING],
    ["what is a nudge", COACHING],
    ["customise the sidebar", "customising-your-navigation"],
  ])("%s -> %s", (query, slug) => {
    expect(top(query)).toBe(slug);
  });
});

describe("the new keywords leave other questions alone", () => {
  it.each([
    ["change my plan", "pricing-plans-what-you-pay-for"],
    ["free plan", "pricing-plans-what-you-pay-for"],
    ["set a due date on a project", "projects-and-todos-creating-tracking-managing-work"],
    ["how do i add a todo to a project", "projects-and-todos-creating-tracking-managing-work"],
    ["schedule a meeting", "running-meetings-in-nestr"],
    ["how do i navigate the sidebar", "navigating-nestr"],
    ["where is my todos page", "navigating-nestr"],
    ["home page", "navigating-nestr"],
    ["reorder my tabs", "customising-tabs"],
    ["switch to another plan", "pricing-plans-what-you-pay-for"],
    ["daily standup", "running-meetings-in-nestr"],
    ["daily email", "notifications-and-email-settings"],
    ["turn off emails", "notifications-and-email-settings"],
    ["turn off an app", "configuring-your-workspace-settings-features-visibility"],
    ["change the list view", "customising-views"],
    ["recover a deleted item", "recovering-deleted-items-undo-activity-stream"],
  ])("%s -> %s", (query, slug) => {
    expect(top(query)).toBe(slug);
  });
});

// "switch" and "turn off" say nothing about the subject, so the other words decide.
describe("a common verb does not pick the article", () => {
  const SETTINGS = "configuring-your-workspace-settings-features-visibility";
  const NOTIFICATIONS = "notifications-and-email-settings";
  const RECURRING = "recurring-meetings-and-tasks";
  it.each([
    ["how do I switch views", "customising-views"],
    ["how do I switch tabs", "customising-tabs"],
    ["switch to a board", "customising-tabs"],
    ["switch to a kanban board", "customising-tabs"],
    ["switch plan", "pricing-plans-what-you-pay-for"],
    ["switch my workspace plan", "pricing-plans-what-you-pay-for"],
    ["how do I switch my workspace plan", "pricing-plans-what-you-pay-for"],
    ["switch back to the old dashboard", DASHBOARD],
    ["switch between dashboards", DASHBOARD],
    ["switch from one dashboard to another", DASHBOARD],
    ["turn off recurring tasks", RECURRING],
    ["turn off recurring meetings", RECURRING],
    ["turn off a recurring task", RECURRING],
    ["turn off coaching", COACHING],
    ["turn off apps", SETTINGS],
    ["turn on an app", SETTINGS],
    ["turn off the okrs app", SETTINGS],
    ["turn off a feature", SETTINGS],
    // Naming another article's subject, so only the phrase puts settings first.
    ["turn off the chat feature", SETTINGS],
    ["turn on the chat feature", SETTINGS],
    ["turn off email notifications", NOTIFICATIONS],
    ["turn off notifications", NOTIFICATIONS],
    ["turn off e-mail", NOTIFICATIONS],
    ["turn off e-mails", NOTIFICATIONS],
    ["turn off e-mail notifications", NOTIFICATIONS],
    // The Unicode hyphen and the non-breaking hyphen, as pasted text has them.
    ["turn off e\u2010mail", NOTIFICATIONS],
    ["turn off e\u2011mail", NOTIFICATIONS],
    ["turn off the daily digest", NOTIFICATIONS],
    ["turn off the digest", NOTIFICATIONS],
    ["turn off reminders", NOTIFICATIONS],
    ["turn on notifications", NOTIFICATIONS],
    ["how do I turn notifications back on", NOTIFICATIONS],
    ["turn e-mails back on", NOTIFICATIONS],
    ["turn the digest back on", NOTIFICATIONS],
    ["turn on reminders", NOTIFICATIONS],
  ])("%s -> %s", (query, slug) => {
    expect(top(query)).toBe(slug);
  });
});

describe("article slugs and topic keywords", () => {
  it("knows every article slug that holds a topic keyword", () => {
    // nestr_help tries topic keywords before an article fetch, so a slug that
    // matches one can only be opened when it is in the cross-link tables.
    const shadowed = CORPUS_SLUGS.filter(slug => topicsForQuery(slug).length > 0);
    expect(shadowed).toContain(FOCUS);
    expect(shadowed.filter(slug => !isKnownArticleSlug(slug))).toEqual([]);
  });
});

describe("topics and the new articles link to each other", () => {
  it("links both ways", () => {
    expect(relatedArticlesForTopic("daily-plan")[0]).toBe(FOCUS);
    expect(relatedArticlesForTopic("scheduled-changes")).toContain(FOCUS);
    expect(relatedArticlesForTopic("web-app-links")).toContain(DASHBOARD);
    expect(relatedArticlesForTopic("notifications")).toContain(COACHING);
    expect(relatedArticlesForTopic("notifications")).toContain("notifications-and-email-settings");
    expect(relatedTopicForArticle("notifications-and-email-settings")).toBe("notifications");
    expect(relatedTopicForArticle(FOCUS)).toBe("daily-plan");
    expect(relatedTopicForArticle(DASHBOARD)).toBe("web-app-links");
    expect(relatedTopicForArticle(COACHING)).toBe("notifications");
  });

  it("reaches the daily-plan topic from overdue and focus list", () => {
    expect(topicsForQuery("what is overdue")).toContain("daily-plan");
    expect(topicsForQuery("my focus list")).toContain("daily-plan");
  });
});
