// LinkedIn, through the versioned LinkedIn REST API on https://api.linkedin.com
// (Posts, Images and Videos APIs) and the member's profile on /v2/me or
// /v2/userinfo.
//
// Credentials:
// - `access_token`: the current OAuth access token of the member who signed
//   in. The host refreshes it; this module never does. Posting as an
//   organization needs the w_organization_social permission and an
//   administrator or content admin role on the Page; posting as the member
//   needs w_member_social. Reading the member (get_profile, posting as the
//   member) takes r_basicprofile through /v2/me, or openid and profile
//   through /v2/userinfo on an app with Sign In with LinkedIn using OpenID
//   Connect. A Community Management API app has w_organization_social,
//   r_organization_social, w_member_social and r_basicprofile.
// - `organizationid` (optional): the numeric id of the LinkedIn Page posts go
//   to, from the Page's admin URL (linkedin.com/company/<id>/admin/).
// - `linkedinname` (optional): the connected member's name, as the host
//   wrote it after the sign-in. Only shown back.
//
// Image uploads go to the address LinkedIn's initializeUpload returns, on
// https://www.linkedin.com (or https://api.linkedin.com), with the same token.
// Videos go up in parts of about 4 MB to the signed addresses the Videos API
// returns, without the token, each part read from the video URL by byte range,
// across calls with a cursor (video.ts); a post carries a video once LinkedIn
// has processed it.

import { apiTools, defineConnector, formatNumber, OutcomeUnknown, ToolFailure, truncate, type ApiRequest, type ToolHelpers } from '../../core/index.js';
import { sniffImage } from './image.js';
import { fromLittle, toLittle } from './little.js';
import { readPart, SourceProblem, type SourcePart } from './source.js';
import {
  awaitProcessing,
  exclusive,
  finalize,
  FIRST_READ_BYTES,
  forget,
  keepUntil,
  MAX_VIDEO_BYTES,
  MIN_VIDEO_BYTES,
  processingFailed,
  recall,
  remember,
  sendParts,
  sniffVideo,
  sourceKey,
  START_AGAIN,
  strongEtag,
  uploadPlan,
  unreadableNext,
  videoStatus,
  videoStatusIfShown,
  type SendOutcome,
  type VideoStatus,
  type VideoUpload,
} from './video.js';

/** The LinkedIn-Version every /rest/ request names. LinkedIn retires each version about a year after its release. */
const LINKEDIN_VERSION = '202611';
const MAX_TEXT = 3000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const POST_ID = '^urn:li:(share|ugcPost):[0-9]{1,30}$';
const VIDEO_URN = '^urn:li:video:[A-Za-z0-9_-]{1,200}$';
const HTTPS_URL = { type: 'string' as const, format: 'uri' as const, pattern: '^https://', maxLength: 2000 };

type AuthorKind = 'organization' | 'member';

interface Author {
  kind: AuthorKind;
  urn: string;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null));
}

function postUrl(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

function isoTime(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : undefined;
}

/** The organization id from the credential, or a plain reason why there is none. */
function organizationId(h: ToolHelpers): string {
  const id = h.credentials['organizationid'];
  if (!id) {
    throw new ToolFailure(
      'Posting as an organization needs the LinkedIn organization ID (the number in the Page\'s admin URL, linkedin.com/company/<id>/admin/), '
        + 'and none is set for this connection. Set it, or use author: "member". Nothing was sent to LinkedIn.',
    );
  }
  if (!/^[0-9]{1,20}$/.test(id)) {
    throw new ToolFailure(
      'The LinkedIn organization ID must be the number in the Page\'s admin URL (linkedin.com/company/<id>/admin/), such as 12345678. Nothing was sent to LinkedIn.',
    );
  }
  return id;
}

/** The member who signed in, from whichever of LinkedIn's two profile endpoints the connection may read. */
interface Member {
  id: string;
  name?: string;
  givenName?: string;
  familyName?: string;
  headline?: string;
  profileUrl?: string;
  picture?: string;
  locale?: string;
  email?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A locale as LinkedIn sends it, a string or { language, country }, as one string such as en_US. */
function localeOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!value || typeof value !== 'object') return undefined;
  const { language, country } = value as { language?: unknown; country?: unknown };
  return [text(language), text(country)].filter(Boolean).join('_') || undefined;
}

function memberId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) {
    throw new ToolFailure('LinkedIn answered without the member\'s id, so the member could not be identified.');
  }
  return value;
}

/**
 * The member who signed in. /v2/me needs r_basicprofile, which the Community
 * Management API gives; LinkedIn grants that product only to an app with no
 * other product, so such an app has no OpenID Connect. An app with Sign In
 * with LinkedIn using OpenID Connect has no r_basicprofile: LinkedIn refuses
 * /v2/me with 403, and the member comes from /v2/userinfo (openid, profile).
 */
async function member(h: ToolHelpers): Promise<Member> {
  let data: any;
  try {
    ({ data } = await h.api({ path: '/v2/me' }));
  } catch (error) {
    if (!(error instanceof ToolFailure) || error.details.status !== 403) throw error;
    return openIdMember(h);
  }
  const givenName = text(data?.localizedFirstName);
  const familyName = text(data?.localizedLastName);
  const vanityName = text(data?.vanityName);
  return {
    id: memberId(data?.id),
    name: [givenName, familyName].filter(Boolean).join(' ') || undefined,
    givenName,
    familyName,
    headline: text(data?.localizedHeadline),
    profileUrl: vanityName ? `https://www.linkedin.com/in/${encodeURIComponent(vanityName)}/` : undefined,
    locale: localeOf(data?.firstName?.preferredLocale),
  };
}

async function openIdMember(h: ToolHelpers): Promise<Member> {
  const { data } = await h.api({
    path: '/v2/userinfo',
    errors: {
      403: 'LinkedIn did not share the member\'s profile: the connection needs the r_basicprofile permission (Community Management API) '
        + 'or the openid and profile permissions (Sign In with LinkedIn using OpenID Connect)',
    },
  });
  return {
    id: memberId(data?.sub),
    name: text(data?.name),
    givenName: text(data?.given_name),
    familyName: text(data?.family_name),
    picture: text(data?.picture),
    locale: localeOf(data?.locale),
    email: text(data?.email),
  };
}

async function resolveAuthor(h: ToolHelpers, wanted: AuthorKind | undefined): Promise<Author> {
  const kind: AuthorKind = wanted ?? (h.credentials['organizationid'] ? 'organization' : 'member');
  if (kind === 'organization') return { kind, urn: `urn:li:organization:${organizationId(h)}` };
  const me = await member(h);
  return { kind, urn: `urn:li:person:${me.id}` };
}

function refusedPost(kind: AuthorKind, what = 'post'): string {
  return kind === 'organization'
    ? `LinkedIn refused to ${what} for the organization: the connection needs the w_organization_social permission, and the member an administrator or content admin role on that Page`
    : `LinkedIn refused to ${what} for the member: the connection needs the w_member_social permission (from the Community Management API or the Share on LinkedIn product)`;
}

function contentKind(content: any): string {
  if (!content || typeof content !== 'object') return 'text';
  if (content.multiImage) return 'images';
  if (content.article) return 'article';
  if (content.poll) return 'poll';
  if (content.media) {
    const id = typeof content.media.id === 'string' ? content.media.id : '';
    return id.startsWith('urn:li:video:') ? 'video' : id.startsWith('urn:li:document:') ? 'document' : 'image';
  }
  return Object.keys(content)[0] ?? 'text';
}

function trimPost(post: any): Record<string, unknown> {
  const id = typeof post?.id === 'string' ? post.id : undefined;
  const article = post?.content?.article;
  const images = post?.content?.multiImage?.images;
  return compact({
    id,
    url: id ? postUrl(id) : undefined,
    author: post?.author,
    text: typeof post?.commentary === 'string' && post.commentary ? truncate(fromLittle(post.commentary), 1000) : undefined,
    content: contentKind(post?.content),
    images: Array.isArray(images) ? images.length : undefined,
    article: article ? compact({ url: article.source, title: article.title, description: typeof article.description === 'string' ? truncate(article.description, 300) : undefined }) : undefined,
    reshareOf: post?.reshareContext?.parent,
    visibility: post?.visibility,
    state: post?.lifecycleState,
    edited: post?.lifecycleStateInfo?.isEditedByAuthor === true ? true : undefined,
    createdAt: isoTime(post?.createdAt),
    publishedAt: isoTime(post?.publishedAt),
    lastModifiedAt: isoTime(post?.lastModifiedAt),
  });
}

/**
 * Uploads one image from a public https URL through LinkedIn's Images API and
 * returns its urn:li:image URN. LinkedIn takes JPEG, PNG and GIF.
 */
async function uploadImage(h: ToolHelpers, author: Author, url: string, what: string): Promise<string> {
  const { bytes } = await h.media(url, { what, maxBytes: MAX_IMAGE_BYTES, accept: 'image/jpeg,image/png,image/gif' });
  const type = sniffImage(bytes);
  if (type === 'image/webp') throw new ToolFailure(`The ${what} is a WebP image, which LinkedIn does not take: use a JPEG, PNG or GIF. Nothing was posted.`);
  if (!type) throw new ToolFailure(`The ${what} URL did not return a JPEG, PNG or GIF image. Nothing was posted.`);

  const { data } = await h.api({
    method: 'POST',
    path: '/rest/images',
    query: { action: 'initializeUpload' },
    json: { initializeUploadRequest: { owner: author.urn } },
    errors: { 403: refusedPost(author.kind) },
  });
  const uploadUrl = data?.value?.uploadUrl;
  const image = data?.value?.image;
  if (typeof uploadUrl !== 'string' || typeof image !== 'string' || !image.startsWith('urn:li:image:')) {
    throw new ToolFailure(`LinkedIn did not return an upload address for the ${what}. Nothing was posted.`);
  }
  let target: URL;
  try {
    target = new URL(uploadUrl);
  } catch {
    throw new ToolFailure(`LinkedIn returned an upload address for the ${what} that is not a valid URL. Nothing was posted.`);
  }
  if (!h.origins.includes(target.origin)) {
    throw new ToolFailure(`LinkedIn asked for the ${what} to be uploaded to ${target.host}, an address this connector does not send files to. Nothing was posted.`);
  }
  await h.api({ method: 'PUT', origin: target.origin, path: `${target.pathname}${target.search}`, body: bytes, contentType: type });
  return image;
}

/** A video as get_video shows it: status, owner, length and shape, and what to do next. */
function trimVideo(video: any): Record<string, unknown> {
  const width = video?.aspectRatioWidth;
  const height = video?.aspectRatioHeight;
  const status = typeof video?.status === 'string' ? video.status : undefined;
  return compact({
    id: video?.id,
    status,
    owner: video?.owner,
    duration_seconds: typeof video?.duration === 'number' && video.duration > 0 ? Math.round(video.duration / 100) / 10 : undefined,
    aspect_ratio: typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? `${width}:${height}` : undefined,
    failure_reason: video?.processingFailureReason,
    next: status ? VIDEO_NEXT[status] : undefined,
  });
}

const VIDEO_NEXT: Record<string, string> = {
  WAITING_UPLOAD: 'The upload is not finished: go on with upload_video and its cursor.',
  PROCESSING: 'LinkedIn is processing the video, usually for a minute or two: ask again with get_video until status is AVAILABLE.',
  AVAILABLE: 'Ready: publish it with create_post, video.id set to this id.',
  PROCESSING_FAILED: 'LinkedIn could not process the video: check the file (MP4, 3 seconds to 30 minutes, 75 KB to 500 MB) and upload it again.',
};

/** A refused post with a video whose status could not be read first. */
const VIDEO_NOT_TAKEN =
  'LinkedIn did not accept the post: its video may not be ready yet (still processing: wait a minute and post again; or its upload '
  + 'not finished: finish it with upload_video), or it was uploaded for another author';

const UPLOAD_GO_ON =
  'call upload_video again with the same video_url and author and cursor set to nextCursor, until done is true. Each call sends the '
  + 'parts not sent yet, none twice. Go on soon: the upload is kept for a day at most.';

function uploadCursor(upload: VideoUpload): Record<string, string | number> {
  return { v: upload.video, n: upload.total, u: upload.source, o: upload.owner };
}

/** An upload with parts still to send: how far it got, and the cursor to go on with. */
function uploadProgress(upload: VideoUpload, cursor: string, outcome: Extract<SendOutcome, { kind: 'more' }>): Record<string, unknown> {
  // A call that stopped for a problem says so first: going on before it is dealt with would stop the same way.
  const first = outcome.stopped
    ? `Deal with what stopped says first${outcome.retryAfter !== undefined ? ` (wait ${outcome.retryAfter} seconds)` : ''}, then `
    : 'To go on, ';
  const last = upload.parts[upload.ids.length - 1];
  return compact({
    done: false,
    video_id: upload.video,
    parts_sent: upload.ids.length,
    parts_total: upload.parts.length,
    bytes_sent: last ? last.last + 1 : 0,
    bytes_total: upload.total,
    stopped: outcome.stopped,
    retryAfter: outcome.retryAfter,
    nextCursor: cursor,
    next: `${first}${UPLOAD_GO_ON}`,
  });
}

/** A finished upload: the video URN, LinkedIn's status of it, and what to do next. */
function uploadDone(video: string, status: VideoStatus | undefined, total: number | undefined): Record<string, unknown> {
  const available = status?.status === 'AVAILABLE';
  let next = 'LinkedIn is processing the video, usually for a minute or two: call get_video until status is AVAILABLE, then publish it '
    + 'with create_post, video.id set to video_id.';
  if (available) next = 'The video is ready: publish it with create_post, video.id set to video_id.';
  else if (status?.unreadable) next = unreadableNext(video);
  return compact({ done: true, video_id: video, status: status?.status, bytes: total, next });
}

/**
 * Sends the parts still missing, then finishes the upload and waits a little
 * for LinkedIn's processing. Call it as the upload's only sender (exclusive).
 */
async function carryOn(h: ToolHelpers, upload: VideoUpload, videoUrl: string, started: number, held?: SourcePart, heldSince?: number): Promise<Record<string, unknown>> {
  const cursor = h.makeCursor(uploadCursor(upload));
  if (upload.ids.length < upload.parts.length) {
    const outcome = await sendParts(h, { upload, videoUrl, started, ...(held ? { held } : {}), ...(heldSince !== undefined ? { heldSince } : {}) });
    if (outcome.kind === 'more') return uploadProgress(upload, cursor, outcome);
  } else {
    // Every part went in an earlier call, whose finish had no clear answer: finish only if LinkedIn still waits for it.
    const status = await videoStatusIfShown(h, upload.video);
    if (status.unreadable) {
      throw new ToolFailure(
        'Every part was sent, but LinkedIn does not show this connection its videos, so whether the upload was finished cannot be '
          + `told here: publish the video with create_post, video.id set to ${upload.video}. If LinkedIn answers that its upload is not `
          + `finished, ${START_AGAIN.charAt(0).toLowerCase()}${START_AGAIN.slice(1)}`,
      );
    }
    if (status.status === 'PROCESSING' || status.status === 'AVAILABLE') {
      forget(upload.video);
      return uploadDone(upload.video, status, upload.total);
    }
    if (status.status === 'PROCESSING_FAILED') {
      forget(upload.video);
      throw processingFailed(upload.video, status.reason);
    }
  }
  await finalize(h, upload, cursor);
  forget(upload.video);
  const status = await awaitProcessing(h, upload.video, started);
  if (status?.status === 'PROCESSING_FAILED') throw processingFailed(upload.video, status.reason);
  return uploadDone(upload.video, status, upload.total);
}

interface ImageArg {
  url: string;
  alt_text?: string;
}

interface PostArgs {
  text: string;
  author?: AuthorKind;
  images?: ImageArg[];
  image_title?: string;
  article?: { url: string; title: string; description?: string; thumbnail_url?: string };
  video?: { id: string; title?: string };
  visibility: 'PUBLIC' | 'CONNECTIONS' | 'LOGGED_IN';
  disable_reshare: boolean;
}

const AUTHOR_SCHEMA = {
  type: 'string' as const,
  enum: ['organization', 'member'],
  description:
    'organization posts as the LinkedIn Page of the connection\'s organization ID; member posts as the member who signed in, which '
    + 'needs the w_member_social permission (a connection may have only the Page permissions). Default: organization when an '
    + 'organization ID is set, otherwise member.',
};

/** Where to look for a member's own posts: LinkedIn shows them to an app only with r_member_social, which it grants to few. */
const MEMBER_POSTS_WHERE = 'look at the Activity section of the member\'s LinkedIn profile';

/** The start of the next page, from the "next" link LinkedIn sends with a page. */
function nextLinkStart(links: unknown[]): number | undefined {
  const next = links.find((link) => (link as { rel?: unknown } | null)?.rel === 'next') as { href?: unknown } | undefined;
  if (typeof next?.href !== 'string') return undefined;
  try {
    const value = new URL(next.href, 'https://api.linkedin.com').searchParams.get('start');
    const start = Number(value);
    return value !== null && value !== '' && Number.isSafeInteger(start) && start >= 0 ? start : undefined;
  } catch {
    return undefined;
  }
}

/** LinkedIn's Rest.li methods for the generic tools: PATCH becomes a partial update, DELETE names itself. */
function restliRequest(request: ApiRequest): ApiRequest {
  if (request.method === 'PATCH') return { ...request, method: 'POST', headers: { ...request.headers, 'x-restli-method': 'PARTIAL_UPDATE' } };
  if (request.method === 'DELETE') return { ...request, headers: { ...request.headers, 'x-restli-method': 'DELETE' } };
  return request;
}

const connector = defineConnector({
  vendor: 'linkedin',
  label: 'LinkedIn',
  origins: ['https://api.linkedin.com', 'https://www.linkedin.com'],
  credentials: ['access_token', 'organizationid', 'linkedinname'],
  requiredCredentials: [['access_token']],
  credentialLabels: {
    access_token: 'LinkedIn access token',
    organizationid: 'LinkedIn organization ID',
    linkedinname: 'LinkedIn account name',
  },
  normalizeCredentials: (credentials) => {
    const raw = credentials['organizationid'];
    if (raw) {
      const match = /^(?:urn:li:organization:)?([0-9]+)$/.exec(raw) ?? /linkedin\.com\/company\/([0-9]+)/.exec(raw);
      if (match) credentials['organizationid'] = match[1] as string;
    }
    return credentials;
  },
  authHeaders: (credentials) => ({
    authorization: `Bearer ${credentials['access_token']}`,
    'linkedin-version': LINKEDIN_VERSION,
    'x-restli-protocol-version': '2.0.0',
  }),
  tools: [
    {
      name: 'get_profile',
      kind: 'read',
      title: 'Get the connected LinkedIn member',
      description:
        'Returns the member who signed in to LinkedIn: id, person URN (urn:li:person:...) and name, with the headline, profile URL, photo, '
        + 'locale and email where LinkedIn shares them, plus the organization (Page) this connection posts for, when an organization ID is set.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args: Record<string, never>, h) {
        const me = await member(h);
        const organization = h.credentials['organizationid'];
        return compact({
          id: me.id,
          personUrn: `urn:li:person:${me.id}`,
          name: me.name ?? h.credentials['linkedinname'],
          givenName: me.givenName,
          familyName: me.familyName,
          headline: me.headline,
          profileUrl: me.profileUrl,
          picture: me.picture,
          locale: me.locale,
          email: me.email,
          organization: organization
            ? compact({ id: organization, urn: /^[0-9]+$/.test(organization) ? `urn:li:organization:${organization}` : undefined, url: /^[0-9]+$/.test(organization) ? `https://www.linkedin.com/company/${organization}/` : undefined })
            : undefined,
        });
      },
    },
    {
      name: 'list_posts',
      kind: 'read',
      title: 'List LinkedIn posts',
      description:
        "Lists the posts of the connection's organization (Page), newest first, with each post's URN, link, text, content type, "
        + 'visibility and times. author: member lists the member\'s own posts instead, which LinkedIn allows only to apps it approved '
        + 'for r_member_social. A page can hold fewer posts than count while more follow: pass nextCursor back as cursor for more.',
      inputSchema: {
        type: 'object',
        properties: {
          author: AUTHOR_SCHEMA,
          count: { type: 'integer', minimum: 1, maximum: 100, default: 10, description: 'Posts per page, 1 to 100 (default 10).' },
          sort_by: { type: 'string', enum: ['LAST_MODIFIED', 'CREATED'], default: 'LAST_MODIFIED', description: 'LAST_MODIFIED (default) or CREATED, newest first.' },
          cursor: { type: 'string', description: 'nextCursor from the previous result.' },
        },
        additionalProperties: false,
      },
      async run(args: { author?: AuthorKind; count: number; sort_by: string; cursor?: string }, h) {
        const state = h.cursor(args.cursor);
        const start = typeof state?.['s'] === 'number' ? state['s'] : 0;
        const skip = typeof state?.['o'] === 'number' ? state['o'] : 0;
        const count = typeof state?.['n'] === 'number' ? state['n'] : args.count;
        const sortBy = typeof state?.['b'] === 'string' ? state['b'] : args.sort_by;
        const author: Author = typeof state?.['u'] === 'string'
          ? { kind: String(state['u']).startsWith('urn:li:organization:') ? 'organization' : 'member', urn: String(state['u']) }
          : await resolveAuthor(h, args.author);
        const { data } = await h.api({
          path: '/rest/posts',
          query: { q: 'author', author: author.urn, count, start, sortBy },
          headers: { 'x-restli-method': 'FINDER' },
          errors: {
            403: author.kind === 'organization'
              ? 'LinkedIn refused to list the organization\'s posts: the connection needs the r_organization_social permission and a role on that Page'
              : `LinkedIn lists a member's own posts only to apps it approved for the r_member_social permission. To see whether a member post went out, ${MEMBER_POSTS_WHERE}`,
          },
        });
        const elements: unknown[] = Array.isArray(data?.elements) ? data.elements : [];
        const links: unknown[] = Array.isArray(data?.paging?.links) ? data.paging.links : [];
        // LinkedIn may send fewer posts than count while more follow; its "next" link says where the next page starts.
        const hasNext = links.some((link) => (link as { rel?: unknown } | null)?.rel === 'next');
        const following = nextLinkStart(links) ?? (hasNext || elements.length >= count ? start + count : undefined);
        const here = (offset: number) => h.makeCursor({ u: author.urn, s: start, n: count, b: sortBy, o: offset });
        return h.page({
          key: 'posts',
          items: elements.map(trimPost).slice(skip),
          extra: compact({
            author: author.urn,
            note: !elements.length && following !== undefined && following > start ? 'LinkedIn sent no posts on this page but says more follow: pass nextCursor to go on.' : undefined,
          }),
          resumeAt: (index) => here(skip + index),
          ...(following !== undefined && following > start ? { nextPage: h.makeCursor({ u: author.urn, s: following, n: count, b: sortBy, o: 0 }) } : {}),
        });
      },
    },
    {
      name: 'get_post',
      kind: 'read',
      title: 'Get a LinkedIn post',
      description: 'Returns one LinkedIn post by its URN (urn:li:share:... or urn:li:ugcPost:...), as its author sees it: text, content type, visibility, state and times.',
      inputSchema: {
        type: 'object',
        properties: { post_id: { type: 'string', pattern: POST_ID, description: 'The post URN, such as urn:li:share:7212345678901234567.' } },
        required: ['post_id'],
        additionalProperties: false,
      },
      async run(args: { post_id: string }, h) {
        const { data } = await h.api({
          path: `/rest/posts/${encodeURIComponent(args.post_id)}`,
          query: { viewContext: 'AUTHOR' },
          errors: { 404: 'LinkedIn found no post with that URN' },
        });
        return trimPost(data);
      },
    },
    {
      name: 'create_post',
      kind: 'create',
      check: 'list_posts',
      title: 'Publish a LinkedIn post',
      description:
        'Publishes a post on LinkedIn right away, as the organization (Page) or as the member: text up to 3,000 characters, '
        + 'with #hashtags and @[Name](urn:li:organization:123) mentions; optionally up to 20 images from public https URLs '
        + '(JPEG, PNG or GIF, with alt text), an article link with its title, description and thumbnail image (LinkedIn does not read the page for them), '
        + 'or a video uploaded with upload_video once get_video says AVAILABLE. Returns the post URN and its link. LinkedIn has no drafts here: the post goes live. A member post whose outcome is unclear '
        + 'cannot be checked with list_posts on most apps: look at the member\'s LinkedIn profile instead.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: MAX_TEXT, description: 'The post text, up to 3,000 characters. Written as is: characters such as ( ) and * are kept.' },
          author: AUTHOR_SCHEMA,
          images: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            description: 'Images to attach, in order: one image, or 2 to 20 for a multi-image post. Not with article or video.',
            items: {
              type: 'object',
              properties: {
                url: { ...HTTPS_URL, description: 'A public https URL of a JPEG, PNG or GIF image.' },
                alt_text: { type: 'string', maxLength: 4086, description: 'Alt text describing the image.' },
              },
              required: ['url'],
              additionalProperties: false,
            },
          },
          image_title: { type: 'string', maxLength: 200, description: 'A title for a single image.' },
          article: {
            type: 'object',
            description: 'A link to share as an article card. Not with images or video.',
            properties: {
              url: { ...HTTPS_URL, description: 'The article URL.' },
              title: { type: 'string', minLength: 1, maxLength: 400, description: 'The title shown on the card.' },
              description: { type: 'string', maxLength: 4086, description: 'The description shown on the card.' },
              thumbnail_url: { ...HTTPS_URL, description: 'A public https URL of a JPEG, PNG or GIF thumbnail for the card.' },
            },
            required: ['url', 'title'],
            additionalProperties: false,
          },
          video: {
            type: 'object',
            description: 'A video to post, uploaded with upload_video for the same author, once get_video says AVAILABLE. Not with images or article.',
            properties: {
              id: { type: 'string', pattern: VIDEO_URN, description: 'The video URN from upload_video, such as urn:li:video:C5F10AQGKQg_6y2a4sQ.' },
              title: { type: 'string', maxLength: 200, description: 'A title for the video.' },
            },
            required: ['id'],
            additionalProperties: false,
          },
          visibility: {
            type: 'string',
            enum: ['PUBLIC', 'CONNECTIONS', 'LOGGED_IN'],
            default: 'PUBLIC',
            description: 'PUBLIC (default), LOGGED_IN (signed-in members only), or CONNECTIONS (the member\'s connections; member posts only).',
          },
          disable_reshare: { type: 'boolean', default: false, description: 'true stops others from resharing the post.' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async run(args: PostArgs, h) {
        if ([args.images, args.article, args.video].filter(Boolean).length > 1) throw new ToolFailure('Give one of images, article or video, not more. Nothing was posted.');
        if (args.image_title !== undefined && args.images?.length !== 1) throw new ToolFailure('image_title is for a post with exactly one image. Nothing was posted.');
        const author = await resolveAuthor(h, args.author);
        if (author.kind === 'organization' && args.visibility === 'CONNECTIONS') {
          throw new ToolFailure('An organization post cannot be limited to connections: use PUBLIC or LOGGED_IN. Nothing was posted.');
        }

        // Every image is on LinkedIn before the post is made, so a bad image posts nothing.
        let content: Record<string, unknown> | undefined;
        let unchecked = false;
        if (args.images) {
          const images = args.images;
          const uploaded: Array<{ id: string; altText?: string }> = [];
          for (const [index, image] of images.entries()) {
            const id = await uploadImage(h, author, image.url, images.length > 1 ? `image ${index + 1}` : 'image');
            uploaded.push(compact({ id, altText: image.alt_text }) as { id: string; altText?: string });
          }
          content = uploaded.length === 1
            ? { media: compact({ id: uploaded[0]?.id, title: args.image_title, altText: uploaded[0]?.altText }) }
            : { multiImage: { images: uploaded } };
        } else if (args.article) {
          const thumbnail = args.article.thumbnail_url ? await uploadImage(h, author, args.article.thumbnail_url, 'thumbnail image') : undefined;
          content = { article: compact({ source: args.article.url, title: args.article.title, description: args.article.description, thumbnail }) };
        } else if (args.video) {
          // A post carries only a processed video of its own author: anything else would fail or post a broken video.
          // When LinkedIn does not show the connection its videos, the post goes as it is, and LinkedIn checks the video itself.
          const video = await videoStatusIfShown(h, args.video.id);
          unchecked = video.unreadable === true;
          if (video.owner && video.owner !== author.urn) {
            throw new ToolFailure(
              `The video was uploaded for ${video.owner}, and only that author can post it: give that author, or upload the video again for ${author.urn}. Nothing was posted.`,
            );
          }
          if (!unchecked && video.status !== 'AVAILABLE') {
            if (video.status === 'PROCESSING_FAILED') throw processingFailed(args.video.id, video.reason);
            throw new ToolFailure(
              video.status === 'WAITING_UPLOAD'
                ? 'The video\'s upload is not finished: go on with upload_video and its cursor first. Nothing was posted.'
                : `LinkedIn is still processing the video${video.status ? ` (${video.status})` : ''}: call get_video until status is AVAILABLE, usually a minute or two, then post. Nothing was posted.`,
            );
          }
          content = { media: compact({ id: args.video.id, title: args.video.title }) };
        }

        let response: Awaited<ReturnType<ToolHelpers['api']>>;
        try {
          response = await h.api({
            method: 'POST',
            path: '/rest/posts',
            json: compact({
              author: author.urn,
              commentary: toLittle(args.text),
              visibility: args.visibility,
              distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
              content,
              lifecycleState: 'PUBLISHED',
              isReshareDisabledByAuthor: args.disable_reshare,
            }),
            write: true,
            errors: {
              403: refusedPost(author.kind),
              422: 'LinkedIn did not accept the post',
              ...(unchecked ? { 400: VIDEO_NOT_TAKEN, 422: VIDEO_NOT_TAKEN } : {}),
            },
          });
        } catch (error) {
          if (error instanceof OutcomeUnknown && author.kind === 'member') {
            throw new OutcomeUnknown(
              `${error.message} LinkedIn lists a member's posts only to apps it approved for r_member_social, so list_posts may not show it: `
                + `before posting again, ${MEMBER_POSTS_WHERE}.`,
            );
          }
          throw error;
        }
        const header = response.headers.get('x-restli-id') ?? response.headers.get('x-linkedin-id');
        let id: string | undefined;
        try {
          id = header ? decodeURIComponent(header) : typeof response.data?.id === 'string' ? response.data.id : undefined;
        } catch {
          id = header ?? undefined;
        }
        return compact({
          id,
          url: id ? postUrl(id) : undefined,
          author: author.urn,
          authorType: author.kind,
          content: content ? contentKind(content) : 'text',
          images: args.images?.length,
          note: id ? undefined : 'LinkedIn created the post but sent back no post URN, so there is no link to it. Find it with list_posts.',
        });
      },
    },
    {
      name: 'upload_video',
      kind: 'create',
      check: 'get_video',
      title: 'Upload a video to LinkedIn',
      description:
        'Uploads an MP4 video (75 KB to 500 MB, 3 seconds to 30 minutes) from a public https URL to LinkedIn, for a post by the '
        + 'organization (Page) or the member. It goes up in parts of about 4 MB, each read from the URL by byte range just before it is '
        + 'sent, for about 35 seconds a call: while done is false, call again with the same video_url and author and cursor set to '
        + 'nextCursor. When done is true, LinkedIn processes the video: once its status is AVAILABLE (here or from get_video), publish it '
        + 'with create_post and video.id; a connection LinkedIn does not show its videos gets no status, and posts after a minute or two. '
        + 'The video shows nowhere until a post carries it. Upload each video once: when the outcome is unclear, ask get_video about '
        + 'video_id first.',
      inputSchema: {
        type: 'object',
        properties: {
          video_url: { ...HTTPS_URL, description: 'A public https URL of the MP4 video.' },
          author: {
            ...AUTHOR_SCHEMA,
            description:
              'Who will post the video, which only that author can: organization (the connection\'s Page) or member (the member who '
              + 'signed in, which needs w_member_social). Default: organization when an organization ID is set, otherwise member.',
          },
          cursor: {
            type: 'string',
            maxLength: 2000,
            description: 'nextCursor from the previous result, while done is false: goes on with that upload. Give the same video_url and author with it. Leave out to start an upload.',
          },
        },
        required: ['video_url'],
        additionalProperties: false,
      },
      async run(args: { video_url: string; author?: AuthorKind; cursor?: string }, h) {
        const started = Date.now();
        const carried = h.cursor(args.cursor);
        const author = await resolveAuthor(h, args.author);
        if (carried) {
          const { v: video, n: total, u: source, o: owner } = carried;
          if (typeof video !== 'string' || !new RegExp(VIDEO_URN).test(video) || typeof total !== 'number' || typeof source !== 'string' || typeof owner !== 'string') {
            throw new ToolFailure('The cursor holds no upload: pass nextCursor unchanged, or leave cursor out to start a new upload. Nothing was changed.');
          }
          if (source !== (await sourceKey(args.video_url))) {
            throw new ToolFailure('The cursor belongs to an upload of another video_url: give the video_url it started with, or leave cursor out to start a new upload. Nothing was changed.');
          }
          if (owner !== author.urn) {
            throw new ToolFailure(`The cursor belongs to an upload for ${owner}: give the author it started with. Nothing was changed.`);
          }
          return exclusive(video, async () => {
            const upload = recall(video);
            if (upload && upload.owner === owner && upload.source === source) return carryOn(h, upload, args.video_url, started);
            // Without the part addresses, LinkedIn can still say whether the upload was finished.
            const status = await videoStatusIfShown(h, video);
            if (status.status === 'PROCESSING' || status.status === 'AVAILABLE') return uploadDone(video, status, total);
            if (status.status === 'PROCESSING_FAILED') throw processingFailed(video, status.reason);
            throw new ToolFailure(
              'This host no longer holds the upload\'s part addresses (it restarted, or the upload is more than a day old), and LinkedIn '
                + `${status.unreadable ? 'does not show this connection its videos' : 'cannot say which parts it has'}. ${START_AGAIN}`,
            );
          });
        }

        const readStarted = Date.now();
        let first: SourcePart;
        try {
          first = await readPart(h, args.video_url, 0, FIRST_READ_BYTES - 1);
        } catch (error) {
          if (error instanceof SourceProblem) throw new ToolFailure(`${error.message} Nothing was changed.`);
          throw error;
        }
        const kind = sniffVideo(first.bytes);
        if (kind === 'mov') throw new ToolFailure('The video is a MOV file, and LinkedIn takes MP4 videos: convert it to MP4 first. Nothing was changed.');
        if (!kind) throw new ToolFailure('The video URL did not return an MP4 video, the format LinkedIn takes. Nothing was changed.');
        if (first.total < MIN_VIDEO_BYTES || first.total > MAX_VIDEO_BYTES) {
          throw new ToolFailure(`The video is ${formatNumber(first.total)} bytes; LinkedIn takes videos of 75 KB to 500 MB. Nothing was changed.`);
        }
        // Opening the upload only reserves the video's URN: nothing shows until a post carries the video.
        const { data } = await h.api({
          method: 'POST',
          path: '/rest/videos',
          query: { action: 'initializeUpload' },
          json: { initializeUploadRequest: { owner: author.urn, fileSizeBytes: first.total, uploadCaptions: false, uploadThumbnail: false } },
          errors: { 403: refusedPost(author.kind, 'upload a video') },
        });
        const plan = uploadPlan(data?.value, first.total, h.origins);
        if (typeof plan === 'string') throw new ToolFailure(`${plan} Nothing was changed.`);
        const etag = strongEtag(first);
        const upload: VideoUpload = {
          video: plan.video,
          owner: author.urn,
          total: first.total,
          source: await sourceKey(args.video_url),
          ...(etag ? { etag } : {}),
          token: plan.token,
          parts: plan.parts,
          ids: [],
          keepUntil: keepUntil(Date.now(), plan.expiresAt),
        };
        remember(upload);
        return exclusive(upload.video, () => carryOn(h, upload, args.video_url, started, first, readStarted));
      },
    },
    {
      name: 'get_video',
      kind: 'read',
      title: 'Get a LinkedIn video',
      description:
        'Returns a video uploaded with upload_video, by its URN (urn:li:video:...): its status (WAITING_UPLOAD while the upload is not '
        + 'finished, PROCESSING, AVAILABLE once a post can carry it, or PROCESSING_FAILED with the reason), owner, length and aspect ratio.',
      inputSchema: {
        type: 'object',
        properties: { video_id: { type: 'string', pattern: VIDEO_URN, description: 'The video URN from upload_video, such as urn:li:video:C5F10AQGKQg_6y2a4sQ.' } },
        required: ['video_id'],
        additionalProperties: false,
      },
      async run(args: { video_id: string }, h) {
        const { data } = await videoStatus(h, args.video_id);
        return trimVideo(data);
      },
    },
    {
      name: 'delete_post',
      kind: 'delete',
      check: 'get_post',
      title: 'Delete a LinkedIn post',
      description: 'Deletes one LinkedIn post by its URN, for good. Deleting a post that is already gone succeeds too.',
      inputSchema: {
        type: 'object',
        properties: { post_id: { type: 'string', pattern: POST_ID, description: 'The post URN, such as urn:li:share:7212345678901234567.' } },
        required: ['post_id'],
        additionalProperties: false,
      },
      async run(args: { post_id: string }, h) {
        await h.api({
          method: 'DELETE',
          path: `/rest/posts/${encodeURIComponent(args.post_id)}`,
          headers: { 'x-restli-method': 'DELETE' },
          write: true,
          errors: { 403: 'LinkedIn refused to delete the post: the connection may delete only posts it is allowed to manage', 404: 'LinkedIn found no post with that URN' },
        });
        return { deleted: true, id: args.post_id };
      },
    },
    ...apiTools({
      label: 'LinkedIn',
      description:
        'The LinkedIn REST API on https://api.linkedin.com, with the connection\'s token and the LinkedIn-Version and Rest.li 2.0 headers: '
        + 'paths start with /rest/ (such as /rest/organizationAcls with q=roleAssignee, or /rest/socialActions/{post URN}/comments) or /v2/ '
        + '(such as /v2/me), with URNs URL-encoded in the path. PATCH is sent as a Rest.li partial update (POST with '
        + 'X-RestLi-Method: PARTIAL_UPDATE and a {"patch": {"$set": {...}}} body). A create answers 201 with the new id in the '
        + 'x-restli-id header, which the result returns. Reference: https://learn.microsoft.com/linkedin/.',
      guard: (request) => {
        if (!/^\/(rest|v2)\//.test(request.path)) throw new ToolFailure('LinkedIn API paths start with /rest/ or /v2/. Nothing was sent.');
      },
      send: (request, h) => h.api(restliRequest(request)),
      responseHeaders: ['x-restli-id', 'x-linkedin-id'],
    }),
  ],
});

export = connector;
