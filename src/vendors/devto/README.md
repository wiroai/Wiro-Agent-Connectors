# dev.to connector

Draft-first publishing on [dev.to](https://dev.to) (DEV Community) through the Forem API v1: list your articles with their page views, reactions and comments, read an article's Markdown, save drafts, publish, unpublish and edit them with the AI disclosure dev.to asks for, read your analytics over a date range or for all time, and call the rest of the dev.to API.

Credential check: `list_my_articles` (a read tool that needs no arguments).

## Credentials

| Credential | Environment variable (CLI) | What it is |
| --- | --- | --- |
| `apikey` | `DEVTO_APIKEY` | A DEV Community API key, 24 letters and digits. It acts as the account. |
| `aidisclosure` (optional) | `DEVTO_AIDISCLOSURE` | The AI disclosure every article gets: `some_ai` or `fully_autonomous`. `no_ai` labels a new article whose call gives no level. Leave it out, or set `agent`, to label each article in its own call. See [The AI disclosure setting](#the-ai-disclosure-setting). |

### Getting the API key

1. Sign in at [dev.to](https://dev.to/enter) with the account the articles should appear under.
2. Open your avatar menu, then **Settings**, then **Extensions** ([dev.to/settings/extensions](https://dev.to/settings/extensions)), and scroll to **DEV Community API Keys**.
3. Under **Generate a new Key**, type a description such as "AI agent" and click **Generate API Key**.
4. Copy the key from **Active API keys** and set it as `apikey`.

The key has no scopes: it can create and edit the account's articles, so keep it private. An account can hold up to 10 keys. To post under an organization, the account must be a member of it.

**Revoke it:** on the same page, click **Revoke** next to the key. Access stops at once.

### The AI disclosure setting

dev.to asks every article how much AI went into it: `no_ai` when a person wrote it alone, `some_ai` when a person wrote it and AI helped with drafting, editing, code or translation, and `fully_autonomous` when an AI wrote it with little or no human editing.

- **Without the setting** (or with `agent`), `create_draft_article` needs `ai_disclosure_level` for each draft, and `update_article` changes the label only when it is given.
- **With `some_ai` or `fully_autonomous`**, every article `create_draft_article` or `update_article` creates or changes gets that label, an article written before the setting included. A different level given in the call is not used, and the result says so in `warnings`. `api_request` refuses to create or change articles, so the setting always applies.
- **With `no_ai`**, `create_draft_article` labels a new draft `no_ai` when the call gives no `ai_disclosure_level`, and keeps a level the call gives, so an article an AI wrote or edited is still labeled for it. `update_article` keeps an article's label unless the call gives one, so publishing a draft never lowers it, and `api_request` writes articles as without the setting. It suits an account whose articles people write, published through the agent.

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `list_my_articles` | read | Your drafts and published articles, newest first, with URLs, edit links, tags, page views, reactions and comments. |
| `get_article` | read | One article with its Markdown body (one of your drafts, or a published article by id), to read or edit it; a long body comes in parts. |
| `create_draft_article` | create | Saves an unpublished draft: title, Markdown body, up to 4 tags, cover image, canonical URL, series, organization, and the AI disclosure dev.to asks for (the connection's setting, when it has one). Nothing becomes public. |
| `update_article` | update | Publishes a draft, turns an article back into a draft, or changes its fields. Only the fields given change, plus the AI disclosure when the connection's setting is `some_ai` or `fully_autonomous`. |
| `get_analytics` | read | Page views, reactions, comments, new followers and average read time per day over a range, with totals; or lifetime totals. For one article or an organization too. |
| `api_get` | read | Any other GET of the dev.to API under `/api/`: followers, comments, reading list, an organization's id and more. |
| `api_request` | write | A POST, PUT or DELETE to the dev.to API under `/api/`. Sent once, never retried. With the AI disclosure setting at `some_ai` or `fully_autonomous`, it leaves articles to `create_draft_article` and `update_article`. |

## Limits

- Writes: about one per second per key. New articles: about 10 per 30 seconds, far fewer for accounts a few days old (about one per 5 minutes). Edits: 30 per 30 seconds. Reads with the key: 4 per second, 40 per minute.
- dev.to refuses a title the account used in the last 5 minutes; the error points at the drafts, since an earlier attempt may have saved it.
- Titles up to 128 characters, up to 4 tags of letters and digits. A body must not start with a YAML front matter block (dev.to would read it as settings, even `published: true`).
- Analytics: days older than 180 days come grouped by week. A 404 means the account has no analytics yet.
- The API cannot delete articles: delete them on dev.to.

<!--
Rows for the main README.

Connectors table:
| `devto` | [dev.to](https://dev.to) articles: list your articles with their stats, read an article's Markdown, save drafts, publish and edit, analytics by date, and call the rest of the dev.to API | dev.to API key | Available |

Quick start table:
| `devto` | `DEVTO_APIKEY`, optional `DEVTO_AIDISCLOSURE` | dev.to → Settings → Extensions → DEV Community API Keys → Generate API Key. `DEVTO_AIDISCLOSURE` set to `some_ai` or `fully_autonomous` gives every article that AI disclosure; `no_ai` gives it to a new article whose call names none; without it, each article gets its own. |

Tools: the table above.
-->
