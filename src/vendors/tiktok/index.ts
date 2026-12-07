// TikTok, through the TikTok Content Posting API and the Display API (user
// info and videos) on https://open.tiktokapis.com/v2/.
//
// Credentials:
// - `access_token`: the current OAuth access token of the creator who signed
//   in (permissions user.info.basic and video.publish; video.upload for inbox
//   drafts, video.list to read videos). The host refreshes it; this module
//   never does.
// - `tiktokusername` and `openid` (optional): the creator's display name and
//   open id, as the host wrote them after the sign-in. Only shown back.
//
// Publishing follows TikTok's Content Sharing Guidelines ("Required UX
// Implementation in Your App",
// https://developers.tiktok.com/doc/content-sharing-guidelines). post_video
// and post_photos publish at once (Direct Post), and only with what the person
// chose for that post, checked against the creator's info as TikTok gives it
// at the time of the call:
// - the account: creator_nickname must be the nickname TikTok gives now, so
//   the person saw which account the post goes to;
// - nothing when TikTok says the creator cannot post now (try again later);
// - no video longer than the creator may post (max_video_post_duration_sec);
// - a privacy level from the creator's options, which the person chose: there
//   is no default;
// - comments, duets and stitches stay off unless the person turned them on,
//   and cannot be turned on where the creator turned them off;
// - commercial content: off unless disclosed, and then "Your brand",
//   "Branded content" or both; branded content is never private.
// The host shows the call to the person and sends it only once they agree,
// which is TikTok's consent step; get_creator_info gives the consent line to
// show with it. Results say that TikTok may take a few minutes to process the
// post, and get_post_status follows it. send_video_to_inbox and
// send_photos_to_inbox publish nothing: they send a draft to the creator's
// TikTok inbox, and the creator makes every choice in the TikTok app.
//
// A video goes to TikTok either by PULL_FROM_URL (TikTok downloads it; the
// URL's domain or prefix must be verified in the app's URL properties) or by
// FILE_UPLOAD (this module reads it from a public https URL and sends it in
// chunks to the upload address TikTok returns). A FILE_UPLOAD reads each
// chunk by byte range just before it sends it, and goes on across calls with
// a cursor when one call cannot send them all (upload.ts), so no call holds
// more than about one chunk, whatever the size of the video.
// TikTok has no upload for photos: they are always PULL_FROM_URL, so photo
// URLs must be on a verified domain or prefix too, and TikTok refuses others.
//
// Hosts end a tool call after about a minute and drop a late result, so a
// call sends chunks and follows TikTok's status only until 35 seconds into
// the call, then returns its cursor or publish_id; the next call, or
// get_post_status, goes on from there.

import { andList, apiTools, cleanVendorText, defineConnector, formatNumber, OutcomeUnknown, ToolFailure, truncate, utf8Bytes, type ApiRequest, type ToolHelpers } from '../../core/index.js';
import { chunkAt, CHUNK_BYTES, chunkPlan, HEADER_READ_BYTES, MAX_VIDEO_BYTES, planFor, probeDuration, sniffVideo } from './media.js';
import { readPart, SourceProblem, type SourcePart } from './source.js';
import {
  cursorState,
  exclusive,
  sourceKey,
  stateFromCursor,
  transfer,
  UPLOAD_LIFETIME_MS,
  UPLOAD_ORIGINS,
  uploadAddress,
  type TransferRun,
  type UploadState,
} from './upload.js';

const PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'] as const;
const POLL_SECONDS = 5;
/** No status read starts later than this into a call: hosts end a call after about a minute and drop a late result. */
const STATUS_BUDGET_MS = 35_000;
const MAX_WAIT_SECONDS = 30;
const DONE = new Set(['PUBLISH_COMPLETE', 'FAILED', 'SEND_TO_USER_INBOX']);
const PUBLISH_ID = '^[A-Za-z0-9._~-]{1,64}$';
const PUBLISH_PATTERN = new RegExp(PUBLISH_ID);
const HTTPS_URL = { type: 'string' as const, format: 'uri' as const, pattern: '^https://', maxLength: 2000 };
const JSON_TYPE = 'application/json; charset=UTF-8';
const READ_TOOLS = new Set(['get_creator_info', 'get_profile', 'get_post_status', 'list_videos', 'get_videos', 'api_get']);
const VIDEO_FIELDS = [
  'id', 'title', 'video_description', 'create_time', 'share_url', 'duration', 'height', 'width', 'cover_image_url',
  'embed_link', 'embed_html', 'view_count', 'like_count', 'comment_count', 'share_count', 'is_aigc',
] as const;
const DEFAULT_VIDEO_FIELDS = ['id', 'title', 'video_description', 'create_time', 'share_url', 'duration', 'view_count', 'like_count', 'comment_count', 'share_count'];
/** How much of a video PULL_FROM_URL reads to check its type and length; TikTok downloads the video itself. */
const PULL_HEAD_BYTES = 1024 * 1024;
/** Reads after the first one to reach a movie header that is further on (after the media data, usually). */
const MAX_HEADER_READS = 2;

const MUSIC_USAGE_CONFIRMATION = 'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en';
const BRANDED_CONTENT_POLICY = 'https://www.tiktok.com/legal/page/global/bc-policy/en';
/** TikTok's consent line, shown with a post before the person agrees to it. */
const CONSENT = `By posting, you agree to TikTok's Music Usage Confirmation (${MUSIC_USAGE_CONFIRMATION}).`;
/** The consent line of a post with branded content (alone, or with "Your brand"). */
const BRANDED_CONSENT = `By posting, you agree to TikTok's Branded Content Policy (${BRANDED_CONTENT_POLICY}) and Music Usage Confirmation (${MUSIC_USAGE_CONFIRMATION}).`;
/** What to tell the person once a post is sent (TikTok asks apps to say so). */
const PROCESSING_NOTICE = 'It may take a few minutes for TikTok to process the post and show it on the profile.';
const INBOX_NOTICE =
  'TikTok sends the creator a notification: they open it in the TikTok app\'s inbox and finish the post there, with their own caption, '
  + 'privacy and settings. Nothing is published until they do.';

/** creator_info codes that mean the creator cannot post now: TikTok asks apps to stop and say to try again later. */
const CANNOT_POST: Record<string, string> = {
  spam_risk_too_many_posts: 'it has reached TikTok\'s daily limit of posts made through apps',
  spam_risk_user_banned_from_posting: 'TikTok does not let it post right now',
  reached_active_user_cap: 'the TikTok app this connection uses has reached its daily number of accounts posting through it',
};

type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];
/** TikTok's label for disclosed commercial content. */
type ContentLabel = 'Promotional content' | 'Paid partnership';

const FAIL_REASONS: Record<string, string> = {
  file_format_check_failed: 'TikTok does not support the file format',
  duration_check_failed: 'the video is too short or too long for this creator',
  frame_rate_check_failed: 'the frame rate is not supported (23 to 60 FPS)',
  picture_size_check_failed: 'the picture size is not supported',
  internal: 'TikTok had an internal error',
  video_pull_failed: 'TikTok could not download the video from the URL within an hour',
  photo_pull_failed: 'TikTok could not download a photo from its URL within an hour',
  publish_cancelled: 'the upload was cancelled',
  auth_removed: 'the creator removed the app\'s access while it was processing',
  spam_risk_too_many_posts: 'the creator posted too many times through the API in 24 hours',
  spam_risk_user_banned_from_posting: 'the creator is banned from posting',
  spam_risk_text: 'TikTok flagged the text as risky',
  spam_risk: 'TikTok flagged the post as risky',
};

/** Why TikTok refuses a post with HTTP 403, whatever its source. */
const REFUSAL_CAUSES =
  'an app TikTok has not audited may post only with privacy_level SELF_ONLY to a private account; the creator may have reached '
  + 'the daily post limit, be barred from posting, or not allow that privacy level; the app may have reached its cap of active '
  + 'creators; the inbox takes at most 5 pending drafts a day';
const POST_REFUSED = `TikTok refused the post (${REFUSAL_CAUSES})`;
// TikTok answers HTTP 403 (url_ownership_unverified) to a URL whose host is not verified for the app, the
// usual reason it refuses a post it would download itself, so those refusals say that first.
const PULL_REFUSED =
  'TikTok refused the post (with PULL_FROM_URL, TikTok downloads the video itself, only from a domain or URL prefix verified in the '
  + 'TikTok app\'s URL properties: use a URL on such a host, or source FILE_UPLOAD, which needs no verification; other causes: '
  + `${REFUSAL_CAUSES})`;
const PHOTO_REFUSED =
  'TikTok refused the photo post (TikTok downloads photos itself, only from a domain or URL prefix verified in the TikTok app\'s URL '
  + 'properties: use photo URLs on such a host, such as the creator\'s own website, or make a video of the photos and post it with '
  + `post_video, whose FILE_UPLOAD needs no verification; other causes: ${REFUSAL_CAUSES})`;
/** How to go on with a FILE_UPLOAD that is not all sent, in the tool that started it (a cursor works only there). */
const goOnWith = (tool: string): string =>
  `call ${tool} again with the same video_url and cursor set to nextCursor, until done is true. Each call sends the next chunks: `
  + 'no chunk goes twice, and the cursor belongs to this one post, so no second post is made. Go on soon: the upload must be finished '
  + 'by uploadExpiresAt, an hour after the post was started (TikTok\'s limit).';
const INBOX_REFUSED =
  'TikTok refused the inbox upload: it needs the video.upload permission, which this connection may not have '
  + '(sign in to TikTok again with it, or publish with post_video or post_photos), or the token is no longer valid';
const VIDEO_LIST_REFUSED = 'TikTok refused to read videos: the connection needs the video.list permission, or its token is no longer valid';

/** Profile fields that need more than user.info.basic, with the permission TikTok's user info reference gives for each. */
const PROFILE_FIELD_SCOPES: Readonly<Record<string, string>> = {
  username: 'user.info.profile',
  bio_description: 'user.info.profile',
  profile_deep_link: 'user.info.profile',
  is_verified: 'user.info.profile',
  follower_count: 'user.info.stats',
  following_count: 'user.info.stats',
  likes_count: 'user.info.stats',
  video_count: 'user.info.stats',
};

/** What a refused profile read says when some of its fields need another permission; undefined when none do. */
function profileRefusal(fields: readonly string[]): string | undefined {
  const extra = fields.filter((field) => Object.hasOwn(PROFILE_FIELD_SCOPES, field));
  if (!extra.length) return undefined;
  const scopes = [...new Set(extra.map((field) => PROFILE_FIELD_SCOPES[field]!))];
  const several = extra.length > 1;
  return `TikTok refused to read ${andList(extra)}: ${several ? 'they need' : 'it needs'} the ${andList(scopes)} permission${scopes.length > 1 ? 's' : ''}, `
    + `which this connection may not have (leave ${several ? 'them' : 'it'} out to read the open id, union id, display name and avatar`
    + `${extra.includes('username') ? '; get_creator_info gives the username too' : ''}), or the token is no longer valid`;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null));
}

function jsonBody(value: unknown): Pick<ApiRequest, 'body' | 'contentType'> {
  return { body: utf8Bytes(JSON.stringify(value)), contentType: JSON_TYPE };
}

/**
 * One request to the TikTok API. TikTok can answer HTTP 200 with an error
 * (error.code other than "ok"); that is a failure too, and for a write it
 * means nothing was changed.
 */
async function tiktok(h: ToolHelpers, request: ApiRequest): Promise<any> {
  const response = await h.api(request);
  const error = response.data?.error;
  if (error && typeof error.code === 'string' && error.code !== 'ok') {
    const message = cleanVendorText(error.message);
    throw new ToolFailure(
      `TikTok refused the request (${error.code})${message ? `: ${message.replace(/[.!?]+$/, '')}` : ''}.${READ_TOOLS.has(h.tool) ? '' : ' Nothing was changed.'}`,
      { status: response.status, vendorCode: error.code },
    );
  }
  return response.data?.data ?? {};
}

interface CreatorInfo {
  username?: string;
  nickname?: string;
  avatarUrl?: string;
  privacyLevelOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoPostDurationSec?: number;
  /** Set when TikTok says the creator cannot post now: its code, and why in words. */
  cannotPost?: { code: string; reason: string };
}

/** The creator's posting options as TikTok gives them now; a creator who cannot post now comes back with cannotPost. */
async function creatorInfo(h: ToolHelpers): Promise<CreatorInfo> {
  let data: any;
  try {
    data = await tiktok(h, {
      method: 'POST',
      path: '/v2/post/publish/creator_info/query/',
      headers: { 'content-type': JSON_TYPE },
      safe: true,
    });
  } catch (error) {
    const code = error instanceof ToolFailure ? error.details.vendorCode : undefined;
    if (code === undefined || !Object.hasOwn(CANNOT_POST, code)) throw error;
    return { privacyLevelOptions: [], commentDisabled: false, duetDisabled: false, stitchDisabled: false, cannotPost: { code, reason: CANNOT_POST[code]! } };
  }
  return {
    username: typeof data?.creator_username === 'string' ? data.creator_username : undefined,
    nickname: typeof data?.creator_nickname === 'string' ? data.creator_nickname : undefined,
    avatarUrl: typeof data?.creator_avatar_url === 'string' ? data.creator_avatar_url : undefined,
    privacyLevelOptions: Array.isArray(data?.privacy_level_options) ? data.privacy_level_options.map(String) : [],
    commentDisabled: data?.comment_disabled === true,
    duetDisabled: data?.duet_disabled === true,
    stitchDisabled: data?.stitch_disabled === true,
    maxVideoPostDurationSec: typeof data?.max_video_post_duration_sec === 'number' ? data.max_video_post_duration_sec : undefined,
  };
}

interface PublishStatus {
  status: string;
  failReason?: string;
  postIds?: string[];
  /** TikTok sent post ids as numbers too long for JSON to keep exact, so they are left out rather than given wrong. */
  postIdsInexact?: boolean;
  uploadedBytes?: number;
  downloadedBytes?: number;
}

async function fetchStatus(h: ToolHelpers, publishId: string): Promise<PublishStatus> {
  const data = await tiktok(h, {
    method: 'POST',
    path: '/v2/post/publish/status/fetch/',
    ...jsonBody({ publish_id: publishId }),
    safe: true,
    errors: { 400: 'TikTok knows no such publish_id for this account' },
  });
  // TikTok spells the field "publicaly_available_post_id", and sends int64 numbers: an id
  // beyond 2^53 cannot be read exactly from JSON, so only exact ones are passed on.
  const ids: unknown[] = Array.isArray(data?.publicaly_available_post_id ?? data?.publicly_available_post_id)
    ? (data?.publicaly_available_post_id ?? data?.publicly_available_post_id)
    : [];
  const exact = ids.filter((id) => (typeof id === 'string' && /^[0-9]{1,30}$/.test(id)) || Number.isSafeInteger(id)).map(String);
  return compact({
    status: typeof data?.status === 'string' ? data.status : 'UNKNOWN',
    failReason: typeof data?.fail_reason === 'string' && data.fail_reason ? data.fail_reason : undefined,
    postIds: exact.length ? exact : undefined,
    postIdsInexact: exact.length < ids.length ? true : undefined,
    uploadedBytes: typeof data?.uploaded_bytes === 'number' ? data.uploaded_bytes : undefined,
    downloadedBytes: typeof data?.downloaded_bytes === 'number' ? data.downloaded_bytes : undefined,
  }) as unknown as PublishStatus;
}

/** Waits `ms`, or less when the call is cancelled; resolves false when it was. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function explainFailure(reason: string | undefined): string {
  return (reason && FAIL_REASONS[reason]) || (reason ? `TikTok reported ${reason}` : 'TikTok gave no reason');
}

interface Followed {
  status: PublishStatus;
  /** Why the wait ended before TikTok was done: the call's time ran out, or it was cancelled. */
  stopped?: 'time' | 'cancelled';
}

/**
 * Reads a post's status (unless `known` is one just read), then again every 5
 * seconds until TikTok is done, `waitSeconds` pass, or the next read would
 * start after `deadline` (a time from Date.now()). A failed read throws.
 */
async function follow(h: ToolHelpers, publishId: string, waitSeconds: number, deadline: number, known?: PublishStatus): Promise<Followed> {
  let status = known ?? await fetchStatus(h, publishId);
  let waited = 0;
  while (!DONE.has(status.status) && waited < waitSeconds) {
    const step = Math.min(POLL_SECONDS, waitSeconds - waited);
    if (Date.now() + step * 1000 > deadline) return { status, stopped: 'time' };
    if (!(await pause(step * 1000, h.ctx.signal))) return { status, stopped: 'cancelled' };
    waited += step;
    status = await fetchStatus(h, publishId);
  }
  return { status };
}

/**
 * Follows a started post until it is done, `waitSeconds` pass or the call's
 * status budget (`deadline`) runs out, from `known` when its status was just
 * read. The post is already under way, so a failed status read is reported,
 * never thrown: the caller must not post again because of it.
 */
async function finish(
  h: ToolHelpers,
  publishId: string,
  waitSeconds: number,
  deadline: number,
  extra: Record<string, unknown>,
  notes: string[] = [],
  known?: PublishStatus,
): Promise<Record<string, unknown>> {
  let status: PublishStatus | undefined;
  let note: string | undefined;
  if (Date.now() >= deadline && !known) {
    note = 'Sending it took most of the call, so its status was not read.';
  } else {
    try {
      const followed = await follow(h, publishId, waitSeconds, deadline, known);
      status = followed.status;
      if (followed.stopped === 'cancelled') note = 'Stopped waiting because the call was cancelled.';
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error;
      note = `The post was sent, but its status could not be read (${error.message.replace(/ Nothing was changed\.$/, '')}).`;
    }
  }
  if (status?.status === 'FAILED') {
    throw new ToolFailure(`TikTok did not publish it: ${explainFailure(status.failReason)} (publish_id ${publishId}). Nothing was posted.`, status.failReason ? { vendorCode: status.failReason } : {});
  }
  const state = status?.status ?? 'UNKNOWN';
  const all = [...notes, ...(note ? [note] : [])];
  if (status?.postIdsInexact) all.push('TikTok\'s post id is too long to pass on exactly; the post is on the creator\'s profile.');
  if (!status) {
    all.push(`Call get_post_status with publish_id ${publishId} to see whether TikTok published it; do not post it again.`);
  } else if (!DONE.has(state)) {
    all.push(`TikTok is still processing it, which often takes a minute or more. Call get_post_status with publish_id ${publishId} (it can wait up to ${MAX_WAIT_SECONDS} seconds) to follow it; do not post it again.`);
  }
  return compact({
    publishId,
    status: state,
    published: state === 'PUBLISH_COMPLETE',
    sentToInbox: state === 'SEND_TO_USER_INBOX' ? true : undefined,
    postIds: status?.postIds,
    ...extra,
    note: all.length ? all.join(' ') : undefined,
  });
}

/**
 * An unclear post init: TikTok may have started the post, but sent back no
 * publish_id to follow it with, so the only check is the TikTok app.
 */
function withoutPublishId(error: OutcomeUnknown, inbox: boolean): OutcomeUnknown {
  const where = inbox ? 'among the drafts TikTok sends to the creator\'s inbox' : 'on the creator\'s TikTok profile';
  return new OutcomeUnknown(
    `${error.message} TikTok sent back no publish_id, so get_post_status has nothing to look up: before posting again, `
      + `look for the post ${where} in the TikTok app, where it can take a few minutes to appear.`,
  );
}

function videoTime(value: unknown): string | undefined {
  const seconds = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]{1,12}$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
}

/** One video of the Display API, with the requested fields in camelCase. */
function trimVideo(video: any, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = video?.[field];
    if (value === undefined || value === null || value === '') continue;
    if (field === 'create_time') {
      out['createdAt'] = videoTime(value);
      continue;
    }
    const name = field.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
    out[name] = typeof value === 'string' ? truncate(value, field === 'embed_html' ? 2000 : 1000) : value;
  }
  return compact(out);
}

const VIDEO_FIELDS_SCHEMA = {
  type: 'array' as const,
  uniqueItems: true,
  minItems: 1,
  maxItems: VIDEO_FIELDS.length,
  items: { type: 'string' as const, enum: [...VIDEO_FIELDS] },
  description: `The fields to read (default ${DEFAULT_VIDEO_FIELDS.join(', ')}).`,
};

/** What the person chose for a direct post (allow_duet and allow_stitch for a video only). */
interface Choices {
  creator_nickname?: string;
  privacy_level?: PrivacyLevel;
  allow_comment: boolean;
  allow_duet?: boolean;
  allow_stitch?: boolean;
  disclose_commercial_content: boolean;
  your_brand: boolean;
  branded_content: boolean;
}

interface Checked {
  privacy: PrivacyLevel;
  /** The account's nickname as TikTok gives it now. */
  nickname?: string;
  label?: ContentLabel;
}

function sameName(a: string, b: string): boolean {
  return a.normalize('NFC').trim() === b.normalize('NFC').trim();
}

/**
 * Checks a direct post's choices against the creator's info as TikTok gave it
 * for this call, in the order of TikTok's guidelines: whether the creator can
 * post, the account, privacy, interactions, then commercial content. Throws
 * before anything is sent.
 */
function checkPost(creator: CreatorInfo, choices: Choices): Checked {
  if (creator.cannotPost) {
    throw new ToolFailure(
      `This TikTok account cannot post right now: ${creator.cannotPost.reason}. Try again later. Nothing was posted.`,
      { vendorCode: creator.cannotPost.code },
    );
  }
  const nickname = creator.nickname?.trim() || creator.username?.trim() || undefined;
  const shown = choices.creator_nickname?.trim();
  if (!shown) {
    throw new ToolFailure(
      `creator_nickname is required: call get_creator_info, show the person the account the post goes to${nickname ? ` ("${nickname}")` : ''} `
        + 'and pass its nickname. Nothing was posted.',
    );
  }
  // The nickname the person saw, or the account's username (with or without its @): either names this account.
  const names = [creator.nickname, creator.username].map((name) => name?.trim()).filter((name): name is string => Boolean(name));
  if (nickname && !names.some((name) => sameName(shown, name) || sameName(shown.replace(/^@/, ''), name))) {
    throw new ToolFailure(`The connected TikTok account is "${nickname}" now, not "${shown}": show the person this account before posting. Nothing was posted.`);
  }
  const options = creator.privacyLevelOptions;
  const privacy = choices.privacy_level;
  if (!privacy) {
    throw new ToolFailure(
      `privacy_level is required and has no default: ask the person to choose one of ${options.join(', ') || 'the privacyLevelOptions get_creator_info returns'}. `
        + 'Nothing was posted.',
    );
  }
  if (options.length && !options.includes(privacy)) {
    throw new ToolFailure(`This creator cannot post with privacy_level ${privacy}: ask the person to choose one of ${options.join(', ')}. Nothing was posted.`);
  }
  const off: Array<[string, string]> = [];
  if (choices.allow_comment && creator.commentDisabled) off.push(['comments', 'allow_comment']);
  if (choices.allow_duet && creator.duetDisabled) off.push(['duets', 'allow_duet']);
  if (choices.allow_stitch && creator.stitchDisabled) off.push(['stitches', 'allow_stitch']);
  if (off.length) {
    throw new ToolFailure(
      `The creator has ${andList(off.map(([what]) => what))} turned off in their TikTok settings, so this post cannot allow `
        + `${off.length > 1 ? 'them' : 'it'}: leave ${andList(off.map(([, name]) => name))} out. Nothing was posted.`,
    );
  }
  const { disclose_commercial_content: disclose, your_brand: yours, branded_content: branded } = choices;
  if (!disclose && (yours || branded)) {
    throw new ToolFailure(
      'your_brand and branded_content go with disclose_commercial_content: set it to true when the person says the post promotes '
        + 'something, or leave them out. Nothing was posted.',
    );
  }
  if (disclose && !yours && !branded) {
    throw new ToolFailure(
      'You need to indicate if your content promotes yourself, a third party, or both: set your_brand, branded_content or both as the '
        + 'person says, or turn disclose_commercial_content off. Nothing was posted.',
    );
  }
  if (branded && privacy === 'SELF_ONLY') {
    throw new ToolFailure('Branded content visibility cannot be set to private: ask the person for another privacy_level, or leave branded_content out. Nothing was posted.');
  }
  return { privacy, ...(nickname ? { nickname } : {}), ...(branded ? { label: 'Paid partnership' } : yours ? { label: 'Promotional content' } : {}) };
}

/**
 * The video's length in seconds, from the part read first (`head`), reading
 * on to its movie header when it is further on, checked against the longest
 * video the creator may post. Throws before anything is posted.
 */
async function checkLength(h: ToolHelpers, videoUrl: string, head: SourcePart, creator: CreatorInfo): Promise<number> {
  let probe = probeDuration(head.bytes, head.start, head.total);
  for (let reads = 0; 'readAt' in probe && reads < MAX_HEADER_READS; reads++) {
    const at = probe.readAt;
    let part: SourcePart;
    try {
      part = await readPart(h, videoUrl, at, Math.min(at + HEADER_READ_BYTES, head.total) - 1);
    } catch (error) {
      if (error instanceof SourceProblem) throw new ToolFailure(`${error.message} The video's length could not be checked, so nothing was posted.`);
      throw error;
    }
    probe = probeDuration(part.bytes, part.start, part.total);
  }
  const limit = creator.maxVideoPostDurationSec;
  if (!('seconds' in probe)) {
    const why = 'unknown' in probe ? probe.unknown : 'its movie header is too far into the file';
    throw new ToolFailure(
      `The video's length could not be read (${why}), and TikTok asks for it to be checked against the longest video this account may `
        + `post${limit ? ` (${formatNumber(limit)} seconds)` : ''} first. Make it an MP4 with its movie header (moov), then post it again. `
        + 'Nothing was posted.',
    );
  }
  // Tenths of a second: a container's rounding is no reason to refuse.
  const seconds = Math.round(probe.seconds * 10) / 10;
  if (limit !== undefined && seconds > limit) {
    throw new ToolFailure(
      `The video is ${seconds} seconds long, and this TikTok account may post videos of up to ${formatNumber(limit)} seconds: shorten it `
        + 'first. Nothing was posted.',
    );
  }
  return seconds;
}

/** The upload address TikTok returned, refused unless it is on one of TikTok's own upload hosts. */
function checkedUploadUrl(value: unknown): string {
  let target: URL;
  try {
    target = new URL(String(value));
  } catch {
    throw new ToolFailure('TikTok returned no valid upload address. Nothing was posted.');
  }
  const address = uploadAddress(value);
  if (!address) {
    throw new ToolFailure(`TikTok asked for the video to be uploaded to ${target.host}, an address this connector does not send files to. Nothing was posted.`);
  }
  return address;
}

/** A FILE_UPLOAD that is not finished yet: how far it got, and the cursor to go on with. */
function pending(
  tool: string,
  outcome: { uploaded: number; stopped?: string; retryAfter?: number },
  state: UploadState,
  cursor: string,
  extra: Record<string, unknown>,
  notes: string[],
): Record<string, unknown> {
  // A call that stopped for a problem says so first: going on before it is dealt with would stop the same way.
  const first = outcome.stopped
    ? `Deal with what stopped says first${outcome.retryAfter !== undefined ? ` (wait ${outcome.retryAfter} seconds)` : ''}, then `
    : 'To go on, ';
  return compact({
    done: false,
    publishId: state.publishId,
    uploadedBytes: outcome.uploaded,
    totalBytes: state.total,
    stopped: outcome.stopped,
    retryAfter: outcome.retryAfter,
    uploadExpiresAt: new Date(state.startedAt + UPLOAD_LIFETIME_MS).toISOString(),
    nextCursor: cursor,
    next: `${first}${goOnWith(tool)}`,
    ...extra,
    note: notes.length ? notes.join(' ') : undefined,
  });
}

/**
 * Sends a FILE_UPLOAD's chunks from `run.offset` while the call has time,
 * then follows the post once every chunk is in, or returns the cursor to go
 * on with. Call it as the post's only sender (exclusive).
 */
async function sendVideo(
  h: ToolHelpers,
  run: Omit<TransferRun, 'cursor' | 'readStatus'>,
  waitSeconds: number,
  extra: Record<string, unknown>,
  notes: string[],
): Promise<Record<string, unknown>> {
  const { state } = run;
  const cursorAt = (offset: number): string => h.makeCursor(cursorState(state, offset));
  const outcome = await transfer(h, { ...run, cursor: cursorAt, readStatus: () => fetchStatus(h, state.publishId) });
  if (!outcome.done) return pending(h.tool, outcome, state, cursorAt(outcome.uploaded), extra, notes);
  return finish(h, state.publishId, waitSeconds, run.started + STATUS_BUDGET_MS, { done: true, ...extra, bytes: state.total }, notes);
}

/**
 * Goes on with a FILE_UPLOAD a cursor holds: asks TikTok's status first (the
 * post may be done, or further along than the cursor says), then sends the
 * rest. The status read and the chunks after it go together (exclusive).
 */
async function goOn(h: ToolHelpers, args: InboxVideoArgs, carried: Record<string, unknown>, started: number): Promise<Record<string, unknown>> {
  const parsed = stateFromCursor(carried);
  if (!parsed) throw new ToolFailure('The cursor holds no upload: pass nextCursor unchanged, or leave cursor out to start a new post. Nothing was changed.');
  if (args.source === 'PULL_FROM_URL') {
    throw new ToolFailure('A cursor goes on with a FILE_UPLOAD: leave source out, or set it to FILE_UPLOAD, when you pass cursor. Nothing was changed.');
  }
  const { state } = parsed;
  if (state.source !== (await sourceKey(args.video_url))) {
    throw new ToolFailure('The cursor belongs to a post of another video_url: give the video_url it started with, or leave cursor out to start a new post. Nothing was changed.');
  }
  // Going on: the caption and settings were sent when the post started.
  const extra = {
    mode: state.inbox ? 'MEDIA_UPLOAD' : 'DIRECT_POST',
    source: 'FILE_UPLOAD',
    account: h.credentials['tiktokusername'],
    notice: state.inbox ? INBOX_NOTICE : PROCESSING_NOTICE,
  };
  return exclusive(state.publishId, async () => {
    let status: PublishStatus;
    try {
      status = await fetchStatus(h, state.publishId);
    } catch (error) {
      if (error instanceof ToolFailure) throw new ToolFailure(`${error.message} Go on later with the same cursor.`, error.details);
      throw error;
    }
    if (DONE.has(status.status) || status.uploadedBytes === state.total) {
      // Every chunk is in (an earlier call's last answer may have been unclear), or TikTok ended the post: follow it.
      return finish(h, state.publishId, args.wait_seconds, started + STATUS_BUDGET_MS, { done: true, ...extra, bytes: state.total }, [], status);
    }
    // TikTok may be further along than the cursor (an unclear answer that got through, or an older cursor).
    const told = status.uploadedBytes;
    const plan = planFor(state.total, state.chunkSize);
    const offset = told !== undefined && told > parsed.offset && chunkAt(plan, told) !== -1 ? told : parsed.offset;
    return sendVideo(h, { state, videoUrl: args.video_url, offset, started }, args.wait_seconds, extra, []);
  });
}

/** A video for the inbox: the file only. */
interface InboxVideoArgs {
  video_url: string;
  source: 'FILE_UPLOAD' | 'PULL_FROM_URL';
  wait_seconds: number;
  cursor?: string;
}

interface VideoArgs extends InboxVideoArgs, Choices {
  caption?: string;
  allow_duet: boolean;
  allow_stitch: boolean;
  cover_timestamp_ms?: number;
  is_aigc?: boolean;
}

/** A photo post for the inbox: the photos, their cover and texts. */
interface InboxPhotoArgs {
  image_urls: string[];
  title?: string;
  description?: string;
  cover_index: number;
  is_aigc?: boolean;
  wait_seconds: number;
}

interface PhotoArgs extends InboxPhotoArgs, Choices {
  auto_add_music: boolean;
}

/** How a video goes to TikTok: published (with its post settings) or to the inbox, and what its result carries. */
interface VideoRun {
  direct: boolean;
  /** A direct post's post_info. */
  postInfo?: Record<string, unknown>;
  /** A direct post's creator, whose longest video the video is checked against. */
  creator?: CreatorInfo;
  extra: Record<string, unknown>;
  started: number;
}

/** The person's choices for a direct post: TikTok asks that each is theirs, with no value chosen for them. */
const CHOICE_SCHEMAS = {
  creator_nickname: {
    type: 'string' as const,
    minLength: 1,
    maxLength: 200,
    description:
      'The nickname of the account the post goes to, as get_creator_info returned it and as the person saw it (its username works too). '
      + 'The post is refused when the connected account is another one now.',
  },
  privacy_level: {
    type: 'string' as const,
    enum: [...PRIVACY_LEVELS],
    description:
      'Who can see the post, as the person chose it from the privacyLevelOptions get_creator_info returned: required, with no default, '
      + 'so never choose it for them. Branded content cannot be SELF_ONLY. An app TikTok has not audited may only use SELF_ONLY.',
  },
  allow_comment: {
    type: 'boolean' as const,
    default: false,
    description: 'true only when the person turns comments on for this post (off by default); not when get_creator_info says commentDisabled.',
  },
  disclose_commercial_content: {
    type: 'boolean' as const,
    default: false,
    description:
      'true when the person says the post promotes themselves, a brand, a product or a service (off by default); then your_brand, '
      + 'branded_content or both must be true.',
  },
  your_brand: {
    type: 'boolean' as const,
    default: false,
    description: 'With disclose_commercial_content: the post promotes the creator or their own business. TikTok labels it "Promotional content".',
  },
  branded_content: {
    type: 'boolean' as const,
    default: false,
    description:
      'With disclose_commercial_content: the post promotes another brand or a third party. TikTok labels it "Paid partnership" (also '
      + 'with your_brand), and it cannot be private (SELF_ONLY).',
  },
};
const WAIT_SCHEMA = {
  type: 'integer' as const,
  minimum: 0,
  maximum: MAX_WAIT_SECONDS,
  default: 20,
  description:
    `Seconds to wait for TikTok to finish, checking every 5 seconds (default 20, at most ${MAX_WAIT_SECONDS}, 0 to return at once); `
    + 'the wait also ends 35 seconds into the call. TikTok often takes a minute or more: if it is still processing, follow it with '
    + 'get_post_status and the publish_id. The post goes on either way.',
};
const VIDEO_URL_SCHEMA = { ...HTTPS_URL, description: 'A public https URL of the video (MP4 recommended, H.264, 23 to 60 FPS).' };
const SOURCE_SCHEMA = {
  type: 'string' as const,
  enum: ['FILE_UPLOAD', 'PULL_FROM_URL'],
  default: 'FILE_UPLOAD',
  description: 'FILE_UPLOAD (default; sent in chunks, across calls with cursor when one call is not enough) or PULL_FROM_URL (only from a domain or URL prefix verified for the TikTok app).',
};
const CURSOR_SCHEMA = {
  type: 'string' as const,
  maxLength: 4096,
  description:
    'nextCursor from the previous result, while done is false: goes on with that FILE_UPLOAD where TikTok stopped. Give the same '
    + 'video_url with it (the caption and settings were sent when the post started and are not sent again). Leave out to start a post.',
};
const IMAGE_URLS_SCHEMA = {
  type: 'array' as const,
  minItems: 1,
  maxItems: 35,
  items: HTTPS_URL,
  description: 'Public https URLs of the photos, in order, on a domain or URL prefix verified for the TikTok app.',
};
const PHOTO_TEXT_SCHEMAS = {
  title: { type: 'string' as const, maxLength: 90, description: 'A short title, up to 90 characters.' },
  description: { type: 'string' as const, maxLength: 4000, description: 'The post text, up to 4,000 characters, with hashtags.' },
  cover_index: { type: 'integer' as const, minimum: 0, maximum: 34, default: 0, description: 'The photo used as the cover, counted from 0 (default the first).' },
};
const AIGC_SCHEMA = { type: 'boolean' as const, description: 'true labels the post as AI-generated.' };

/** A video read for its type: the first part of the file (a FILE_UPLOAD's first chunk). Refuses anything but MP4, MOV or WebM. */
async function readVideoStart(h: ToolHelpers, videoUrl: string, bytes: number): Promise<SourcePart> {
  let first: SourcePart;
  try {
    first = await readPart(h, videoUrl, 0, bytes - 1);
  } catch (error) {
    if (error instanceof SourceProblem) throw new ToolFailure(`${error.message} Nothing was posted.`);
    throw error;
  }
  if (!sniffVideo(first.bytes)) throw new ToolFailure('The video URL did not return an MP4, MOV or WebM video. Nothing was posted.');
  return first;
}

/**
 * Starts a video post, published or to the inbox. A direct post's video is
 * read first to check its length against the creator's limit; a PULL_FROM_URL
 * then goes to TikTok, which downloads the video itself, and a FILE_UPLOAD
 * sends its chunks.
 */
async function startVideo(h: ToolHelpers, args: InboxVideoArgs, run: VideoRun): Promise<Record<string, unknown>> {
  const { direct, postInfo, started } = run;
  const deadline = started + STATUS_BUDGET_MS;
  let extra = run.extra;
  const init = (sourceInfo: Record<string, unknown>, refused: string, write: boolean): Promise<any> => tiktok(h, {
    method: 'POST',
    path: direct ? '/v2/post/publish/video/init/' : '/v2/post/publish/inbox/video/init/',
    ...jsonBody(postInfo ? { post_info: postInfo, source_info: sourceInfo } : { source_info: sourceInfo }),
    write,
    errors: direct ? { 403: refused } : { 401: INBOX_REFUSED, 403: refused },
  });

  if (args.source === 'PULL_FROM_URL') {
    // TikTok downloads the video itself: a direct post reads only its start, for its length.
    if (direct && run.creator) {
      const head = await readVideoStart(h, args.video_url, PULL_HEAD_BYTES);
      extra = { ...extra, durationSeconds: await checkLength(h, args.video_url, head, run.creator) };
    }
    let data: any;
    try {
      // PULL_FROM_URL starts the post right here.
      data = await init({ source: 'PULL_FROM_URL', video_url: args.video_url }, PULL_REFUSED, true);
    } catch (error) {
      if (error instanceof OutcomeUnknown) throw withoutPublishId(error, !direct);
      throw error;
    }
    const publishId = typeof data?.publish_id === 'string' ? data.publish_id : undefined;
    if (!publishId) throw new ToolFailure('TikTok accepted the request but sent back no publish_id. Check the TikTok app before posting again.');
    return finish(h, publishId, args.wait_seconds, deadline, { done: true, ...extra }, []);
  }

  // FILE_UPLOAD: the first read tells the size (from its Content-Range) and the type, before the post is started.
  const readStarted = Date.now();
  const first = await readVideoStart(h, args.video_url, CHUNK_BYTES);
  const type = sniffVideo(first.bytes)!;
  if (first.total > MAX_VIDEO_BYTES) {
    throw new ToolFailure(`The video is ${formatNumber(first.total)} bytes; TikTok takes files up to 4 GB (${formatNumber(MAX_VIDEO_BYTES)} bytes). Nothing was posted.`);
  }
  if (direct && run.creator) extra = { ...extra, durationSeconds: await checkLength(h, args.video_url, first, run.creator) };
  const plan = chunkPlan(first.total);
  // A FILE_UPLOAD posts only after its last chunk: starting it makes nothing yet.
  const data = await init({ source: 'FILE_UPLOAD', video_size: first.total, chunk_size: plan.chunkSize, total_chunk_count: plan.count }, POST_REFUSED, false);
  const publishId = typeof data?.publish_id === 'string' && PUBLISH_PATTERN.test(data.publish_id) ? data.publish_id : undefined;
  if (!publishId) throw new ToolFailure('TikTok sent back no usable publish_id. Nothing was posted.');
  const state: UploadState = {
    uploadUrl: checkedUploadUrl(data?.upload_url),
    publishId,
    total: first.total,
    chunkSize: plan.chunkSize,
    type,
    source: await sourceKey(args.video_url),
    ...(first.etag ? { etag: first.etag } : {}),
    inbox: !direct,
    startedAt: Date.now(),
  };
  return exclusive(publishId, () => sendVideo(h, { state, videoUrl: args.video_url, offset: 0, started, held: first, heldSince: readStarted }, args.wait_seconds, extra, []));
}

/** Sends a photo post, published (with its post settings) or to the inbox (with its texts only). */
async function sendPhotos(h: ToolHelpers, args: InboxPhotoArgs, direct: boolean, postInfo: Record<string, unknown>, extra: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (args.cover_index >= args.image_urls.length) {
    throw new ToolFailure(`cover_index ${args.cover_index} points past the last photo (there are ${args.image_urls.length}). Nothing was posted.`);
  }
  const deadline = Date.now() + STATUS_BUDGET_MS;
  let data: any;
  try {
    data = await tiktok(h, {
      method: 'POST',
      path: '/v2/post/publish/content/init/',
      ...jsonBody(compact({
        media_type: 'PHOTO',
        post_mode: direct ? 'DIRECT_POST' : 'MEDIA_UPLOAD',
        post_info: postInfo,
        source_info: { source: 'PULL_FROM_URL', photo_cover_index: args.cover_index, photo_images: args.image_urls },
        is_aigc: args.is_aigc,
      })),
      write: true,
      errors: direct ? { 403: PHOTO_REFUSED } : { 401: INBOX_REFUSED, 403: PHOTO_REFUSED },
    });
  } catch (error) {
    if (error instanceof OutcomeUnknown) throw withoutPublishId(error, !direct);
    throw error;
  }
  const publishId = typeof data?.publish_id === 'string' ? data.publish_id : undefined;
  if (!publishId) throw new ToolFailure('TikTok accepted the request but sent back no publish_id. Check the TikTok app before posting again.');
  return finish(h, publishId, args.wait_seconds, deadline, { ...extra, photos: args.image_urls.length });
}

/**
 * Whether an api_request goes to TikTok's posting endpoints, which only the
 * posting tools may use. The path is read as a server may read it: in any
 * case, with escaped slashes, backslashes, empty and dot segments and
 * ";parameters" folded, so none of them leads around the posting tools.
 */
function isPublishRequest(segments: readonly string[]): boolean {
  const parts: string[] = [];
  for (const raw of segments.join('/').replace(/\\/g, '/').split('/')) {
    const part = raw.replace(/;.*$/s, '').replace(/[\u0000- \u007f]/g, '').toLowerCase();
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts[0] === 'v2' && parts[1] === 'post' && parts[2] === 'publish';
}

const connector = defineConnector({
  vendor: 'tiktok',
  label: 'TikTok',
  origins: ['https://open.tiktokapis.com', ...UPLOAD_ORIGINS],
  credentials: ['access_token', 'tiktokusername', 'openid'],
  requiredCredentials: [['access_token']],
  credentialLabels: {
    access_token: 'TikTok access token',
    tiktokusername: 'TikTok account name',
    openid: 'TikTok open ID',
  },
  authHeaders: (credentials) => ({ authorization: `Bearer ${credentials['access_token']}` }),
  tools: [
    {
      name: 'get_creator_info',
      kind: 'read',
      title: 'Get the TikTok creator\'s posting options',
      description:
        'Returns what the connected creator can post right now, as TikTok asks apps to show it before every post: canPost (false: say why '
        + 'and to try again later, and post nothing), the account\'s nickname and avatar, the privacy levels the person may choose from, '
        + 'whether comments, duets and stitches are turned off on the account, the longest video it may post, and TikTok\'s consent line '
        + 'to show with the post (consentWithBrandedContent for branded content). Call it right before asking the person about a post.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args: Record<string, never>, h) {
        const creator = await creatorInfo(h);
        if (creator.cannotPost) {
          return compact({
            canPost: false,
            cannotPost: `This TikTok account cannot post right now: ${creator.cannotPost.reason}. Try again later.`,
            vendorCode: creator.cannotPost.code,
            account: h.credentials['tiktokusername'],
          });
        }
        return compact({
          canPost: true,
          ...creator,
          account: creator.username ?? h.credentials['tiktokusername'],
          consent: CONSENT,
          consentWithBrandedContent: BRANDED_CONSENT,
        });
      },
    },
    {
      name: 'get_profile',
      kind: 'read',
      title: 'Get the TikTok profile',
      description:
        'Returns the connected TikTok account: open id, union id, display name and avatar. username, bio_description, profile_deep_link '
        + 'and is_verified need the user.info.profile permission, and the follower, following, likes and video counts user.info.stats. '
        + 'A connection may not have them, and TikTok then refuses the whole read: ask for them only when needed (get_creator_info '
        + 'gives the username too).',
      inputSchema: {
        type: 'object',
        properties: {
          fields: {
            type: 'array',
            uniqueItems: true,
            maxItems: 14,
            items: {
              type: 'string',
              enum: ['open_id', 'union_id', 'avatar_url', 'display_name', 'username', 'bio_description', 'profile_deep_link', 'is_verified', 'follower_count', 'following_count', 'likes_count', 'video_count', 'avatar_url_100', 'avatar_large_url'],
            },
            description: 'The fields to read (default open_id, union_id, avatar_url, display_name).',
          },
        },
        additionalProperties: false,
      },
      async run(args: { fields?: string[] }, h) {
        const fields = args.fields?.length ? args.fields : ['open_id', 'union_id', 'avatar_url', 'display_name'];
        // TikTok answers a field the token's permissions do not cover with 401 (scope_not_authorized) or 400
        // (scope_permission_missed), so those say which fields need what; with basic fields only, a 401 is about the token.
        const refused = profileRefusal(fields);
        const data = await tiktok(h, { path: '/v2/user/info/', query: { fields: fields.join(',') }, ...(refused ? { errors: { 400: refused, 401: refused } } : {}) });
        const user: Record<string, unknown> = data?.user && typeof data.user === 'object' ? data.user : {};
        const camel = (name: string): string => name.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
        const profile: Record<string, unknown> = {};
        for (const field of fields) if (user[field] !== undefined && user[field] !== null && user[field] !== '') profile[camel(field)] = user[field];
        if (profile['openId'] === undefined && h.credentials['openid']) profile['openId'] = h.credentials['openid'];
        if (profile['displayName'] === undefined && h.credentials['tiktokusername']) profile['displayName'] = h.credentials['tiktokusername'];
        return profile;
      },
    },
    {
      name: 'post_video',
      kind: 'create',
      check: 'get_post_status',
      title: 'Post a video to TikTok',
      description:
        'Publishes one video (MP4, MOV or WebM up to 4 GB) from a public https URL to the connected TikTok account now. First call '
        + 'get_creator_info and show the person the account, the video and the caption (theirs to edit). The person chooses privacy_level '
        + '(no default), which interactions to allow (all off unless they turn them on) and whether it promotes their own business or '
        + 'another brand; show TikTok\'s consent line, and call only once they agree. Refuses a video longer than the account may post. '
        + 'FILE_UPLOAD (default) sends it in 10 MB chunks read by byte range, for about 35 seconds a call: while done is false, call again '
        + 'with the same video_url and cursor set to nextCursor, within an hour. PULL_FROM_URL lets TikTok download it, only from a host '
        + 'verified for the TikTok app. Caption up to 2,200 characters. Tell the person processing may take a few minutes; follow it with '
        + 'get_post_status. send_video_to_inbox leaves the post to the creator.',
      inputSchema: {
        type: 'object',
        properties: {
          video_url: VIDEO_URL_SCHEMA,
          source: SOURCE_SCHEMA,
          creator_nickname: CHOICE_SCHEMAS.creator_nickname,
          caption: { type: 'string', maxLength: 2200, description: 'The caption, up to 2,200 characters, with hashtags and mentions, as the person approved it (they may edit it).' },
          privacy_level: CHOICE_SCHEMAS.privacy_level,
          allow_comment: CHOICE_SCHEMAS.allow_comment,
          allow_duet: {
            type: 'boolean',
            default: false,
            description: 'true only when the person turns duets on for this video (off by default); not when get_creator_info says duetDisabled.',
          },
          allow_stitch: {
            type: 'boolean',
            default: false,
            description: 'true only when the person turns stitches on for this video (off by default); not when get_creator_info says stitchDisabled.',
          },
          disclose_commercial_content: CHOICE_SCHEMAS.disclose_commercial_content,
          your_brand: CHOICE_SCHEMAS.your_brand,
          branded_content: CHOICE_SCHEMAS.branded_content,
          cover_timestamp_ms: { type: 'integer', minimum: 0, description: 'The frame used as the cover, in milliseconds from the start (default the first frame).' },
          is_aigc: { type: 'boolean', description: 'true labels the video as AI-generated.' },
          wait_seconds: WAIT_SCHEMA,
          cursor: CURSOR_SCHEMA,
        },
        required: ['video_url'],
        additionalProperties: false,
      },
      async run(args: VideoArgs, h) {
        const started = Date.now();
        const carried = h.cursor(args.cursor);
        if (carried) return goOn(h, args, carried, started);
        const creator = await creatorInfo(h);
        const checked = checkPost(creator, args);
        return startVideo(h, args, {
          direct: true,
          creator,
          started,
          postInfo: compact({
            title: args.caption,
            privacy_level: checked.privacy,
            disable_comment: !args.allow_comment,
            disable_duet: !args.allow_duet,
            disable_stitch: !args.allow_stitch,
            video_cover_timestamp_ms: args.cover_timestamp_ms,
            brand_content_toggle: args.branded_content,
            brand_organic_toggle: args.your_brand,
            is_aigc: args.is_aigc,
          }),
          extra: compact({
            mode: 'DIRECT_POST',
            source: args.source,
            account: creator.username ?? h.credentials['tiktokusername'],
            nickname: checked.nickname,
            privacyLevel: checked.privacy,
            label: checked.label,
            notice: PROCESSING_NOTICE,
          }),
        });
      },
    },
    {
      name: 'send_video_to_inbox',
      kind: 'create',
      check: 'get_post_status',
      title: 'Send a video to the TikTok inbox',
      description:
        'Sends one video (MP4, MOV or WebM up to 4 GB) from a public https URL to the connected creator\'s TikTok inbox as a draft, and '
        + 'publishes nothing: TikTok notifies the creator, who finishes the post in the TikTok app with their own caption, privacy, '
        + 'settings and labels (AI-generated included). Needs the video.upload permission; TikTok keeps at most 5 pending drafts a day. FILE_UPLOAD (default) sends it in 10 MB '
        + 'chunks read by byte range, for about 35 seconds a call: while done is false, call again with the same video_url and cursor set '
        + 'to nextCursor, within an hour. PULL_FROM_URL lets TikTok download it, only from a host verified for the TikTok app. Tell the '
        + 'person to open the notification in the TikTok app to finish the post.',
      inputSchema: {
        type: 'object',
        properties: {
          video_url: VIDEO_URL_SCHEMA,
          source: SOURCE_SCHEMA,
          wait_seconds: WAIT_SCHEMA,
          cursor: CURSOR_SCHEMA,
        },
        required: ['video_url'],
        additionalProperties: false,
      },
      async run(args: InboxVideoArgs, h) {
        const started = Date.now();
        const carried = h.cursor(args.cursor);
        if (carried) return goOn(h, args, carried, started);
        return startVideo(h, args, {
          direct: false,
          started,
          extra: compact({ mode: 'MEDIA_UPLOAD', source: args.source, account: h.credentials['tiktokusername'], notice: INBOX_NOTICE }),
        });
      },
    },
    {
      name: 'post_photos',
      kind: 'create',
      check: 'get_post_status',
      title: 'Post photos to TikTok',
      description:
        'Publishes a photo post (1 to 35 photos) to the connected TikTok account now. First call get_creator_info and show the person the '
        + 'account, the photos and the texts (theirs to edit). The person chooses privacy_level (no default), whether to allow comments '
        + '(off unless they turn them on) and whether it promotes their own business or another brand; show TikTok\'s consent line, and '
        + 'call only once they agree. TikTok downloads the photos itself, only from a domain or URL prefix verified for the TikTok app, and '
        + 'refuses other hosts: without one, post a video of the photos with post_video. JPEG or WebP, up to 1080p and 20 MB each. Title '
        + 'up to 90 characters, description up to 4,000. Tell the person processing may take a few minutes; follow it with '
        + 'get_post_status. send_photos_to_inbox leaves the post to the creator.',
      inputSchema: {
        type: 'object',
        properties: {
          image_urls: IMAGE_URLS_SCHEMA,
          creator_nickname: CHOICE_SCHEMAS.creator_nickname,
          ...PHOTO_TEXT_SCHEMAS,
          privacy_level: CHOICE_SCHEMAS.privacy_level,
          allow_comment: CHOICE_SCHEMAS.allow_comment,
          auto_add_music: { type: 'boolean', default: true, description: 'Let TikTok add recommended music, which the creator can change in TikTok later (default true).' },
          disclose_commercial_content: CHOICE_SCHEMAS.disclose_commercial_content,
          your_brand: CHOICE_SCHEMAS.your_brand,
          branded_content: CHOICE_SCHEMAS.branded_content,
          is_aigc: AIGC_SCHEMA,
          wait_seconds: WAIT_SCHEMA,
        },
        required: ['image_urls'],
        additionalProperties: false,
      },
      async run(args: PhotoArgs, h) {
        if (args.cover_index >= args.image_urls.length) {
          throw new ToolFailure(`cover_index ${args.cover_index} points past the last photo (there are ${args.image_urls.length}). Nothing was posted.`);
        }
        const creator = await creatorInfo(h);
        const checked = checkPost(creator, args);
        return sendPhotos(h, args, true, compact({
          title: args.title,
          description: args.description,
          privacy_level: checked.privacy,
          disable_comment: !args.allow_comment,
          auto_add_music: args.auto_add_music,
          brand_content_toggle: args.branded_content,
          brand_organic_toggle: args.your_brand,
        }), compact({
          mode: 'DIRECT_POST',
          account: creator.username ?? h.credentials['tiktokusername'],
          nickname: checked.nickname,
          privacyLevel: checked.privacy,
          label: checked.label,
          notice: PROCESSING_NOTICE,
        }));
      },
    },
    {
      name: 'send_photos_to_inbox',
      kind: 'create',
      check: 'get_post_status',
      title: 'Send photos to the TikTok inbox',
      description:
        'Sends a photo post (1 to 35 photos) with its title and description to the connected creator\'s TikTok inbox as a draft, and '
        + 'publishes nothing: TikTok notifies the creator, who finishes the post in the TikTok app with their own privacy and settings. '
        + 'Needs the video.upload permission; TikTok keeps at most 5 pending drafts a day. TikTok downloads the photos itself, only from a '
        + 'domain or URL prefix verified for the TikTok app, and refuses other hosts. JPEG or WebP, up to 1080p and 20 MB each. Tell the '
        + 'person to open the notification in the TikTok app to finish the post.',
      inputSchema: {
        type: 'object',
        properties: {
          image_urls: IMAGE_URLS_SCHEMA,
          ...PHOTO_TEXT_SCHEMAS,
          is_aigc: AIGC_SCHEMA,
          wait_seconds: WAIT_SCHEMA,
        },
        required: ['image_urls'],
        additionalProperties: false,
      },
      async run(args: InboxPhotoArgs, h) {
        return sendPhotos(h, args, false, compact({ title: args.title, description: args.description }), compact({
          mode: 'MEDIA_UPLOAD',
          account: h.credentials['tiktokusername'],
          notice: INBOX_NOTICE,
        }));
      },
    },
    {
      name: 'get_post_status',
      kind: 'read',
      title: 'Get a TikTok post\'s status',
      description:
        'Returns where a TikTok post stands by its publish_id: PROCESSING_UPLOAD, PROCESSING_DOWNLOAD, SEND_TO_USER_INBOX, '
        + 'PUBLISH_COMPLETE or FAILED (with the reason), and the public post ids once it is public and moderated. With wait_seconds it '
        + `checks every 5 seconds until TikTok is done or the time is up (at most ${MAX_WAIT_SECONDS} seconds).`,
      inputSchema: {
        type: 'object',
        properties: {
          publish_id: { type: 'string', pattern: PUBLISH_ID, description: 'The publish_id post_video or post_photos returned.' },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            default: 0,
            description: `Seconds to wait for TikTok to finish, checking every 5 seconds (default 0: one read; at most ${MAX_WAIT_SECONDS}).`,
          },
        },
        required: ['publish_id'],
        additionalProperties: false,
      },
      async run(args: { publish_id: string; wait_seconds: number }, h) {
        const { status, stopped } = await follow(h, args.publish_id, args.wait_seconds, Date.now() + STATUS_BUDGET_MS);
        const notes: string[] = [];
        if (status.postIdsInexact) notes.push('TikTok\'s post id is too long to pass on exactly; the post is on the creator\'s profile.');
        if (stopped === 'cancelled') notes.push('Stopped waiting because the call was cancelled.');
        if (!DONE.has(status.status) && status.status !== 'UNKNOWN') notes.push('TikTok is still processing it: check again in a little while; do not post it again.');
        return compact({
          publishId: args.publish_id,
          ...status,
          note: notes.length ? notes.join(' ') : undefined,
          failReasonText: status.status === 'FAILED' ? explainFailure(status.failReason) : undefined,
          published: status.status === 'PUBLISH_COMPLETE',
        });
      },
    },
    {
      name: 'list_videos',
      kind: 'read',
      title: 'List the TikTok creator\'s videos',
      description:
        'Lists the connected creator\'s public TikTok videos, newest first: id, title, description, time, link, length, and view, like, '
        + 'comment and share counts (choose others with fields). Private posts are not listed. Needs the video.list permission. Pass '
        + 'nextCursor back as cursor for older ones.',
      inputSchema: {
        type: 'object',
        properties: {
          fields: VIDEO_FIELDS_SCHEMA,
          max_count: { type: 'integer', minimum: 1, maximum: 20, default: 10, description: 'Videos per page, 1 to 20 (default 10).' },
          cursor: { type: 'string', description: 'nextCursor from the previous result.' },
        },
        additionalProperties: false,
      },
      async run(args: { fields?: string[]; max_count: number; cursor?: string }, h) {
        const state = h.cursor(args.cursor);
        const before = typeof state?.['c'] === 'number' ? state['c'] : undefined;
        const skip = typeof state?.['o'] === 'number' ? state['o'] : 0;
        const max = typeof state?.['n'] === 'number' ? state['n'] : args.max_count;
        const fields = typeof state?.['f'] === 'string' ? state['f'].split(',') : [...new Set(['id', ...(args.fields?.length ? args.fields : DEFAULT_VIDEO_FIELDS)])];
        const data = await tiktok(h, {
          method: 'POST',
          path: '/v2/video/list/',
          query: { fields: fields.join(',') },
          ...jsonBody(compact({ max_count: max, cursor: before })),
          safe: true,
          errors: { 401: VIDEO_LIST_REFUSED },
        });
        const videos: unknown[] = Array.isArray(data?.videos) ? data.videos : [];
        const cursor = typeof data?.cursor === 'number' ? data.cursor : typeof data?.cursor === 'string' && /^[0-9]{1,15}$/.test(data.cursor) ? Number(data.cursor) : undefined;
        const next = data?.has_more === true && cursor !== undefined && cursor !== before ? cursor : undefined;
        const f = fields.join(',');
        return h.page({
          key: 'videos',
          items: videos.map((video) => trimVideo(video, fields)).slice(skip),
          resumeAt: (index) => h.makeCursor({ ...(before !== undefined ? { c: before } : {}), o: skip + index, n: max, f }),
          ...(next !== undefined ? { nextPage: h.makeCursor({ c: next, o: 0, n: max, f }) } : {}),
        });
      },
    },
    {
      name: 'get_videos',
      kind: 'read',
      title: 'Get TikTok videos by id',
      description:
        'Returns up to 20 of the connected creator\'s videos by their ids, such as the post ids get_post_status returns: title, '
        + 'description, time, link, length, and view, like, comment and share counts (choose others with fields). Ids that are not the '
        + 'creator\'s come back as missing. Needs the video.list permission.',
      inputSchema: {
        type: 'object',
        properties: {
          video_ids: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: { type: 'string', pattern: '^[0-9]{1,30}$' }, description: 'The video ids.' },
          fields: VIDEO_FIELDS_SCHEMA,
        },
        required: ['video_ids'],
        additionalProperties: false,
      },
      async run(args: { video_ids: string[]; fields?: string[] }, h) {
        const fields = [...new Set(['id', ...(args.fields?.length ? args.fields : DEFAULT_VIDEO_FIELDS)])];
        const data = await tiktok(h, {
          method: 'POST',
          path: '/v2/video/query/',
          query: { fields: fields.join(',') },
          ...jsonBody({ filters: { video_ids: args.video_ids } }),
          safe: true,
          errors: { 401: VIDEO_LIST_REFUSED },
        });
        const videos: any[] = Array.isArray(data?.videos) ? data.videos : [];
        const found = new Set(videos.map((video) => String(video?.id)));
        const missing = args.video_ids.filter((id) => !found.has(id));
        return compact({ videos: videos.map((video) => trimVideo(video, fields)), missing: missing.length ? missing : undefined });
      },
    },
    ...apiTools({
      label: 'TikTok',
      description:
        'The TikTok API v2 at https://open.tiktokapis.com/v2/, with the connection\'s token: paths start with /v2/, such as /v2/user/info/ '
        + '(GET, with fields in query). api_request sends POST requests, which TikTok uses for its writes; the reads TikTok takes by POST '
        + 'have their own tools (get_creator_info, get_post_status, list_videos, get_videos). It does not post: posts go through post_video, '
        + 'post_photos, send_video_to_inbox and send_photos_to_inbox. Reference: https://developers.tiktok.com/doc/overview.',
      basePath: '/v2/',
      methods: ['POST'],
      guard(request) {
        if (request.method === 'GET' || !isPublishRequest(request.segments)) return;
        throw new ToolFailure(
          'TikTok\'s posting endpoints (/v2/post/publish/) are reached only through their own tools: post_video and post_photos, which '
            + 'check a post against TikTok\'s posting rules and the person\'s choices, send_video_to_inbox and send_photos_to_inbox for '
            + 'drafts, and get_creator_info and get_post_status. Nothing was sent to TikTok.',
        );
      },
    }),
  ],
});

export = connector;
