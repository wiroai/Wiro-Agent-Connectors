# LinkedIn connector (`linkedin`)

Publishes and manages posts on [LinkedIn](https://www.linkedin.com) through the LinkedIn REST API (Posts, Images and Videos APIs, `LinkedIn-Version: 202611`): as a company Page (organization) or as the member who signed in. Text posts with hashtags and mentions, posts with one image or 2 to 20 images (alt text included), article link cards with their own title, description and thumbnail, and video posts, with the video uploaded from a URL in parts across calls. It also lists, reads and deletes posts, and reaches the rest of the API with `api_get` and `api_request`.

Post text is sent in LinkedIn's "little" format: characters LinkedIn reserves, such as `( ) * _ < >`, are escaped, so a post reads exactly as written and is never cut at a parenthesis. `#hashtags` stay hashtags and `@[Name](urn:li:organization:123)` stays a mention.

## Credentials

| Credential | Environment variable | Required |
| --- | --- | --- |
| `access_token` | `LINKEDIN_ACCESS_TOKEN` | yes |
| `organizationid` | `LINKEDIN_ORGANIZATIONID` | to post as a Page |
| `linkedinname` | `LINKEDIN_LINKEDINNAME` | no |

**`access_token`**: an OAuth 2.0 access token of the member, from your own LinkedIn app. A host that connects LinkedIn for you runs this sign-in and refreshes the token; the connector never refreshes or stores it. To get one yourself:

1. Open [LinkedIn Developers → My apps](https://www.linkedin.com/developers/apps) and create a **new** app linked to your LinkedIn Page (an admin of the Page verifies the app).
2. To post as the Page, request the **Community Management API** under **Products** first, before adding any other product: LinkedIn offers it only to an app that has no other product yet, reviews the request, and grants it to registered organizations. It brings `w_organization_social` and `r_organization_social` (posting and reading as the Page), `w_member_social` (posting as the member) and `r_basicprofile` (the member's id and name, which `get_profile` and posting as the member read from `/v2/me`).
3. To post only as yourself, no review is needed: an app with **Share on LinkedIn** (`w_member_social`) and **Sign In with LinkedIn using OpenID Connect** (`openid`, `profile`) is enough. Such an app has no `r_basicprofile`, so when LinkedIn refuses `/v2/me` the connector reads the member from `/v2/userinfo` instead.
4. On the **Auth** tab, add your redirect URL and copy the client ID and secret.
5. Send the member to `https://www.linkedin.com/oauth/v2/authorization` with the scopes the app has (a Community Management API app: `w_organization_social r_organization_social w_member_social r_basicprofile`; Share on LinkedIn with OpenID Connect: `w_member_social openid profile`), and exchange the returned code at `https://www.linkedin.com/oauth/v2/accessToken`. Access tokens last 60 days. Asking for a scope the app does not have makes LinkedIn refuse the sign-in.

To revoke it, the member removes the app at LinkedIn → **Settings & Privacy** → **Data privacy** → **Permitted services**. The app owner can also reset the client secret on the app's **Auth** tab, which ends every token of the app.

**`organizationid`**: the numeric id of the Page to post for. Open the Page in admin view; the id is the number after `/company/` in the address, such as `linkedin.com/company/12345678/admin/` → `12345678` (a pasted admin URL or `urn:li:organization:12345678` works too). The member must be an administrator or content admin of that Page. Without it, posts go out as the member. To stop posting for the Page, clear the value or remove the member's Page role.

**`linkedinname`**: the connected member's name, which a host writes after the sign-in. It is only shown back.

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `get_profile` | read | The member who signed in: id, person URN and name, with the headline, profile URL, photo, locale and email where LinkedIn shares them (`/v2/me` with `r_basicprofile`, or `/v2/userinfo` with OpenID Connect), and the Page the connection posts for. |
| `list_posts` | read | The Page's posts, newest first, with URN, link, text, content type, visibility and times; the member's own posts with `author: "member"` (LinkedIn allows that only to apps approved for `r_member_social`, a closed permission it takes no requests for). Paged with a cursor, where LinkedIn's next link says: a page can hold fewer posts than asked while more follow. |
| `get_post` | read | One post by its URN, as its author sees it. |
| `create_post` | create | Publishes right away, as the Page or the member (`w_member_social`): text up to 3,000 characters, optionally up to 20 images (JPEG, PNG or GIF from public https URLs, with alt text), an article card, or a video from `upload_video` once LinkedIn has processed it. Every image is uploaded before the post is made. Returns the post URN and link. |
| `upload_video` | create | Uploads an MP4 video from a public https URL for a post by the Page or the member, through the Videos API in parts of about 4 MB, each read by byte range just before it is sent. A larger video takes several calls: pass `nextCursor` back as `cursor` until `done` is true. Returns the video URN and LinkedIn's status of it. |
| `get_video` | read | A video's status (`WAITING_UPLOAD`, `PROCESSING`, `AVAILABLE` or `PROCESSING_FAILED` with the reason), owner, length and aspect ratio. |
| `delete_post` | delete | Deletes one post by its URN, for good. |
| `api_get` | read | Any other GET under `/rest/` or `/v2/`, with the version headers, such as `/rest/organizationAcls?q=roleAssignee`. |
| `api_request` | write | A POST, PUT, PATCH or DELETE under `/rest/` or `/v2/`; PATCH is sent as a Rest.li partial update, and a create returns the new id from LinkedIn's `x-restli-id` header. Sent once, never retried. |

## Limits

- Images: JPEG, PNG or GIF (no WebP), under 36,152,320 pixels, up to 20 MB each as downloaded here, and within the host's own download limit (25 MiB in the CLI). Document posts are not covered.
- Videos: MP4, 75 KB to 500 MB and 3 seconds to 30 minutes, as LinkedIn's [Videos API](https://learn.microsoft.com/linkedin/marketing/community-management/shares/videos-api) takes them; a MOV file is refused before anything is sent. `upload_video` opens the upload with the file's size, then sends the parts LinkedIn names (about 4 MB each) to their signed addresses, without the token, each read from the video URL with a byte-range request (the `Range` header) just before it is sent. A call starts parts for about 35 seconds, then returns `done: false` and a `nextCursor`: call again with the same `video_url`, `author` and that `cursor` until `done` is true. The last call finishes the upload and waits a little for LinkedIn's processing; a post can carry the video once its status is `AVAILABLE` (`get_video`), and only for the author it was uploaded for. LinkedIn may not show a member connection its videos, as it keeps a member's images from apps it has not approved for reading them: then `upload_video` finishes without a status, `create_post` posts the video without that check, and LinkedIn itself refuses a video that is not ready, with nothing posted.
- Through a host that does not pass the `Range` header on, or from a server that ignores it, the download comes back whole and must fit the host's download limit. LinkedIn cannot say which parts of an upload it has, so the part addresses and LinkedIn's receipts for them stay in the connector's memory for a day at most: after a restart of the host, an unfinished upload starts again without `cursor` (a finished one is still found). A part LinkedIn did not take, for a rate limit or an error on its side, is sent again by the next call; an expired upload address ends the upload.
- A post goes live at once; LinkedIn's API has no drafts. `CONNECTIONS` visibility is for member posts only.
- LinkedIn retires each API version about a year after its release; `202611` is supported until late 2027.
- LinkedIn's daily rate limits apply per member and per app; a 429 comes back with `retryAfter` when LinkedIn sends one. Reading the member (`get_profile`, and posting or listing as the member) takes one request on a Community Management API app and two on an app with OpenID Connect (`/v2/me`, refused, then `/v2/userinfo`).
- Writes are never retried: an unclear outcome comes back as unknown, with `list_posts` (or `get_post`, or `get_video` for an upload) to check. When the finish of an upload gets no clear answer, `upload_video` asks LinkedIn whether it has the video first. A member post cannot be listed on most apps, so its unclear outcome points to the Activity section of the member's LinkedIn profile instead.

## README rows

For the repository README: the Tools table above goes under `### linkedin` in its Tools section, and these rows go in the Connectors and Quick start tables.

```markdown
| `linkedin` | [LinkedIn](https://www.linkedin.com): publish text, image, multi-image, article and video posts as a company Page or as the member, list, read and delete posts, and call the rest of the REST API | OAuth access token | Available |
```

```markdown
| `linkedin` | `LINKEDIN_ACCESS_TOKEN`, optional `LINKEDIN_ORGANIZATIONID` (to post as a Page) and `LINKEDIN_LINKEDINNAME` | An OAuth access token from your own LinkedIn app (see `src/vendors/linkedin/README.md`), and the number in your Page's admin URL. |
```
