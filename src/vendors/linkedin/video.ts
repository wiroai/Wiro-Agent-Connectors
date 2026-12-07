import { formatNumber, OutcomeUnknown, sha256Hex, ToolFailure, type ToolHelpers } from '../../core/index.js';
import { readPart, SourceProblem, type SourcePart } from './source.js';

// Video uploads through LinkedIn's Videos API
// (https://learn.microsoft.com/linkedin/marketing/community-management/shares/videos-api).
// initializeUpload gives the video's URN and one signed upload address for
// each part of about 4 MB. Each part is read from the video URL by byte range
// just before it is sent, and LinkedIn answers each with an ETag;
// finalizeUpload, with the ETags in order, hands the video to LinkedIn's
// processing, after which a post can carry it.
//
// A call sends parts for about 35 seconds; the next one, with the cursor,
// goes on from the first part not sent. LinkedIn cannot say which parts it
// has, so the addresses and ETags stay in this module's memory, keyed by the
// video URN, for a day at most; without them (a restarted host) an unfinished
// upload starts again. The addresses are signed: no token goes with a part.

/** The first read covers LinkedIn's first part, which is 4 MiB. */
export const FIRST_READ_BYTES = 4 * 1024 * 1024;
/** LinkedIn's video specifications: MP4, 75 KB to 500 MB, 3 seconds to 30 minutes. */
export const MIN_VIDEO_BYTES = 75_000;
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
/** The largest part this module sends in one request; LinkedIn's are about 4 MB. */
const MAX_PART_BYTES = 32 * 1024 * 1024;
/** How long a call starts parts for, leaving the rest of the host's minute for the last one. */
export const CALL_BUDGET_MS = 35_000;
/** How long a call that finished the upload asks whether LinkedIn has processed the video. */
const PROCESS_WAIT_MS = 42_000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_KEPT = 32;
const PART_ID = /^[\x21-\x7e]{1,2000}$/;
const STRONG_ETAG = /^(?!W\/)[\x21-\x7e]{1,200}$/;

export const START_AGAIN = 'Upload the video again without cursor; the unfinished one stays unused on LinkedIn.';

/** A refusal's words without the core's "Nothing was changed.", which a call in the middle of an upload cannot say. */
function said(error: ToolFailure): string {
  return error.message.replace(/ ?Nothing was changed\./, '').trim();
}

export interface PartAddress {
  url: string;
  first: number;
  last: number;
}

export interface VideoUpload {
  video: string;
  owner: string;
  total: number;
  /** A digest of the video URL, so a cursor goes on only with its own file. */
  source: string;
  /** The file's strong ETag when the upload started, to notice a changed file. */
  etag?: string;
  token: string;
  parts: PartAddress[];
  /** The ETags LinkedIn gave the parts sent so far, in order. */
  ids: string[];
  keepUntil: number;
}

const uploads = new Map<string, VideoUpload>();
const sending = new Set<string>();

function sweep(now: number): void {
  for (const [video, upload] of uploads) if (upload.keepUntil <= now && !sending.has(video)) uploads.delete(video);
  while (uploads.size >= MAX_KEPT) {
    const oldest = [...uploads.keys()].find((video) => !sending.has(video));
    if (oldest === undefined) break;
    uploads.delete(oldest);
  }
}

export function remember(upload: VideoUpload): void {
  sweep(Date.now());
  uploads.set(upload.video, upload);
}

export function recall(video: string): VideoUpload | undefined {
  const upload = uploads.get(video);
  if (upload && upload.keepUntil <= Date.now()) {
    uploads.delete(video);
    return undefined;
  }
  return upload;
}

export function forget(video: string): void {
  uploads.delete(video);
}

/** Runs `run` as the only sender of an upload: a second call at the same time is refused. */
export async function exclusive<T>(video: string, run: () => Promise<T>): Promise<T> {
  if (sending.has(video)) {
    throw new ToolFailure('Another call is sending this upload right now: wait for its result, then go on with the cursor. Nothing was sent.');
  }
  sending.add(video);
  try {
    return await run();
  } finally {
    sending.delete(video);
  }
}

/** A short digest of the video URL, for the cursor. */
export async function sourceKey(videoUrl: string): Promise<string> {
  let normal = videoUrl;
  try {
    normal = new URL(videoUrl).toString();
  } catch {
    // compared as given
  }
  return (await sha256Hex(normal)).slice(0, 16);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** What the file's first bytes say: an MP4 video, a QuickTime (MOV) one, or something else. */
export function sniffVideo(bytes: Uint8Array): 'mp4' | 'mov' | undefined {
  if (bytes.length < 12 || ascii(bytes, 4, 4) !== 'ftyp') return undefined;
  const brand = ascii(bytes, 8, 4);
  if (brand === 'qt  ') return 'mov';
  if (['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1', 'M4A ', 'M4B ', 'M4P '].includes(brand)) return undefined;
  return 'mp4';
}

/** The strong ETag of a part read, if any. */
export function strongEtag(part: SourcePart): string | undefined {
  return part.etag && STRONG_ETAG.test(part.etag) ? part.etag : undefined;
}

/**
 * The upload plan from initializeUpload's answer: the video URN, the token
 * and the part addresses, checked to cover the file from its first byte to
 * its last, in order, on LinkedIn's own hosts. A string says what is wrong.
 */
export function uploadPlan(value: any, total: number, origins: readonly string[]): { video: string; token: string; parts: PartAddress[]; expiresAt?: number } | string {
  const video = value?.video;
  if (typeof video !== 'string' || !/^urn:li:video:[A-Za-z0-9_-]{1,200}$/.test(video)) return 'LinkedIn did not return the new video\'s URN.';
  const token = value?.uploadToken ?? '';
  if (typeof token !== 'string' || token.length > 4000) return 'LinkedIn returned an upload token this connector cannot use.';
  const instructions: unknown[] = Array.isArray(value?.uploadInstructions) ? value.uploadInstructions : [];
  if (!instructions.length || instructions.length > 2000) return 'LinkedIn returned no upload addresses for the video.';
  const parts: PartAddress[] = [];
  let next = 0;
  for (const item of instructions) {
    const { uploadUrl, firstByte, lastByte } = (item ?? {}) as { uploadUrl?: unknown; firstByte?: unknown; lastByte?: unknown };
    if (typeof firstByte !== 'number' || typeof lastByte !== 'number' || !Number.isSafeInteger(firstByte) || !Number.isSafeInteger(lastByte)) {
      return 'LinkedIn returned an upload address without its byte range.';
    }
    if (firstByte !== next || lastByte < firstByte || lastByte >= total || lastByte - firstByte + 1 > MAX_PART_BYTES) {
      return 'LinkedIn returned upload addresses whose byte ranges do not cover the file in order.';
    }
    let target: URL;
    try {
      target = new URL(String(uploadUrl));
    } catch {
      return 'LinkedIn returned an upload address that is not a valid URL.';
    }
    if (target.protocol !== 'https:' || !origins.includes(target.origin)) {
      return `LinkedIn asked for the video to be uploaded to ${target.host || 'an unknown host'}, an address this connector does not send files to.`;
    }
    parts.push({ url: target.toString(), first: firstByte, last: lastByte });
    next = lastByte + 1;
  }
  if (next !== total) return 'LinkedIn returned upload addresses whose byte ranges do not cover the whole file.';
  const expires = value?.uploadUrlsExpireAt;
  return { video, token, parts, ...(typeof expires === 'number' && Number.isFinite(expires) ? { expiresAt: expires } : {}) };
}

/** How long the module keeps an upload: a day, or until LinkedIn's addresses expire if that is sooner. */
export function keepUntil(now: number, expiresAt: number | undefined): number {
  return expiresAt !== undefined && expiresAt > now ? Math.min(now + KEEP_MS, expiresAt) : now + KEEP_MS;
}

function changedSince(upload: VideoUpload, part: SourcePart): string | undefined {
  if (part.total !== upload.total) {
    return `The file at video_url is ${formatNumber(part.total)} bytes now, not the ${formatNumber(upload.total)} it had when the upload started.`;
  }
  const etag = strongEtag(part);
  if (upload.etag && etag && upload.etag !== etag) return 'The file at video_url changed since the upload started (its ETag is different).';
  return undefined;
}

export type SendOutcome =
  /** Every part is on LinkedIn. */
  | { kind: 'sent' }
  /** Parts remain: the call's time ran out, or `stopped` says what stopped it. */
  | { kind: 'more'; stopped?: string; retryAfter?: number };

export interface SendRun {
  upload: VideoUpload;
  videoUrl: string;
  /** When the call started. */
  started: number;
  /** A read already made, from the first byte: the first part comes from it. */
  held?: SourcePart;
  heldSince?: number;
}

/**
 * Sends the parts not sent yet, in order, each read just before it goes. A
 * part starts only while the time spent plus 1.5 times the last part's stays
 * within CALL_BUDGET_MS. A part LinkedIn did not take is sent again by the
 * next call: its address takes the same bytes again.
 */
export async function sendParts(h: ToolHelpers, run: SendRun): Promise<SendOutcome> {
  const { upload, videoUrl, started } = run;
  let held = run.held;
  let partStarted = run.heldSince ?? Date.now();
  let lastMs = 0;
  let sent = 0;
  while (upload.ids.length < upload.parts.length) {
    if (sent > 0) {
      if (h.ctx.signal?.aborted) return { kind: 'more', stopped: 'The call was cancelled.' };
      if (Date.now() - started + lastMs * 1.5 > CALL_BUDGET_MS) return { kind: 'more' };
      partStarted = Date.now();
    }
    const index = upload.ids.length;
    const part = upload.parts[index] as PartAddress;
    const name = `part ${index + 1} of ${upload.parts.length}`;
    if (!held || held.start > part.first || held.start + held.bytes.length <= part.last) {
      try {
        held = await readPart(h, videoUrl, part.first, part.last);
      } catch (error) {
        if (error instanceof SourceProblem) return { kind: 'more', stopped: `Reading ${name} of the video failed. ${error.message}` };
        throw error;
      }
      const changed = changedSince(upload, held);
      if (changed) {
        forget(upload.video);
        throw new ToolFailure(`${changed} ${START_AGAIN}`);
      }
    }
    const target = new URL(part.url);
    let id: string | undefined;
    try {
      const response = await h.api({
        method: 'PUT',
        origin: target.origin,
        path: `${target.pathname}${target.search}`,
        body: held.bytes.subarray(part.first - held.start, part.last - held.start + 1),
        contentType: 'application/octet-stream',
        // The address is signed: the token stays home.
        auth: false,
        errors: {
          400: `LinkedIn refused ${name} of the video (its upload addresses may have expired)`,
          401: `LinkedIn refused ${name} of the video: its upload addresses have expired`,
          403: `LinkedIn refused ${name} of the video`,
        },
      });
      id = response.headers.get('etag')?.trim() || undefined;
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error;
      const status = error.details.status;
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        forget(upload.video);
        throw new ToolFailure(`${said(error)} ${START_AGAIN}`, error.details);
      }
      return {
        kind: 'more',
        stopped: `LinkedIn did not take ${name} of the video: ${said(error)}`,
        ...(error.details.retryAfter !== undefined ? { retryAfter: error.details.retryAfter } : {}),
      };
    }
    if (!id || !PART_ID.test(id)) {
      return { kind: 'more', stopped: `LinkedIn answered ${name} of the video without the ETag that finishing the upload needs, so the next call sends that part again.` };
    }
    upload.ids.push(id);
    sent += 1;
    lastMs = Date.now() - partStarted;
  }
  return { kind: 'sent' };
}

export interface VideoStatus {
  status?: string;
  owner?: string;
  reason?: string;
  /** LinkedIn refused to show the video (HTTP 403), as it may for a connection with only w_member_social. */
  unreadable?: true;
  data: any;
}

/** The video as LinkedIn has it: its status (WAITING_UPLOAD, PROCESSING, AVAILABLE or PROCESSING_FAILED) and owner. */
export async function videoStatus(h: ToolHelpers, video: string): Promise<VideoStatus> {
  const { data } = await h.api({
    path: `/rest/videos/${encodeURIComponent(video)}`,
    errors: {
      403: 'LinkedIn refused to show the video: it shows a connection only its own member\'s or Page\'s videos, and may show a member '
        + 'connection none, as it keeps a member\'s images to apps it approved for reading them',
      404: `LinkedIn found no video ${video}`,
    },
  });
  return {
    ...(typeof data?.status === 'string' ? { status: data.status } : {}),
    ...(typeof data?.owner === 'string' ? { owner: data.owner } : {}),
    ...(typeof data?.processingFailureReason === 'string' ? { reason: data.processingFailureReason } : {}),
    data,
  };
}

/**
 * The video's status, or `unreadable` when LinkedIn refuses to show it. LinkedIn
 * keeps a member's images from GET for a token with only w_member_social, and
 * may keep its videos too: uploads and posts then go on without the status.
 */
export async function videoStatusIfShown(h: ToolHelpers, video: string): Promise<VideoStatus> {
  try {
    return await videoStatus(h, video);
  } catch (error) {
    if (error instanceof ToolFailure && error.details.status === 403) return { unreadable: true, data: undefined };
    throw error;
  }
}

/** What to do with a finished upload whose status LinkedIn does not show. */
export function unreadableNext(video: string): string {
  return `LinkedIn does not show this connection its videos, so the processing cannot be followed here: in a minute or two, publish it with `
    + `create_post, video.id set to ${video}. If LinkedIn answers that the video is not ready, wait a little and post again.`;
}

export function processingFailed(video: string, reason: string | undefined): ToolFailure {
  return new ToolFailure(
    `LinkedIn could not process the video ${video}${reason ? ` (${reason})` : ''}. LinkedIn takes MP4 videos of 3 seconds to 30 minutes and `
      + '75 KB to 500 MB: check the file, then upload it again without cursor.',
  );
}

/**
 * Hands the parts to LinkedIn's processing. finalizeUpload goes once; when
 * its answer is unclear, LinkedIn is asked whether it has the video, and a
 * video still waiting for its parts is left to the next call.
 */
export async function finalize(h: ToolHelpers, upload: VideoUpload, cursor: string): Promise<void> {
  try {
    await h.api({
      method: 'POST',
      path: '/rest/videos',
      query: { action: 'finalizeUpload' },
      json: { finalizeUploadRequest: { video: upload.video, uploadToken: upload.token, uploadedPartIds: upload.ids } },
      write: true,
      errors: {
        400: 'LinkedIn did not accept the finished upload',
        403: 'LinkedIn refused to finish the upload',
        404: `LinkedIn found no upload for the video ${upload.video}`,
      },
    });
  } catch (error) {
    if (error instanceof ToolFailure) {
      // A rate limit leaves the upload as it is: the next call finishes it.
      if (error.details.status === 429) throw new ToolFailure(`${said(error)} Then go on with the same cursor: it finishes the upload.`, error.details);
      forget(upload.video);
      throw new ToolFailure(`${said(error)} ${START_AGAIN}`, error.details);
    }
    if (!(error instanceof OutcomeUnknown)) throw error;
    let status: VideoStatus;
    try {
      status = await videoStatusIfShown(h, upload.video);
    } catch {
      throw new OutcomeUnknown(`${error.message} Call upload_video again with cursor ${cursor}: it asks LinkedIn first and finishes the upload only if it is not.`);
    }
    if (status.unreadable) {
      // Finishing again could finish twice: the post that carries the video tells whether the finish went through.
      throw new OutcomeUnknown(
        `${error.message} LinkedIn does not show this connection its videos, so it cannot be asked: in a minute or two, publish the video `
          + `with create_post, video.id set to ${upload.video}. If LinkedIn answers that the video's upload is not finished, upload the video again without cursor.`,
      );
    }
    if (status.status === 'PROCESSING' || status.status === 'AVAILABLE') return;
    if (status.status === 'PROCESSING_FAILED') throw processingFailed(upload.video, status.reason);
    throw new ToolFailure(
      `LinkedIn did not answer clearly when the upload was finished, and still waits for it. Call upload_video again with the same video_url and cursor ${cursor} to finish it.`,
    );
  }
}

/** Waits `ms`, or less when the call is cancelled. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * After the upload is finished: asks LinkedIn whether it has processed the
 * video, until it is no longer processing or the call's time runs out. The
 * last status seen, or none when LinkedIn could not be asked (the upload is
 * finished either way).
 */
export async function awaitProcessing(h: ToolHelpers, video: string, started: number): Promise<VideoStatus | undefined> {
  let status: VideoStatus | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      status = await videoStatusIfShown(h, video);
    } catch (error) {
      if (error instanceof ToolFailure) return status;
      throw error;
    }
    if (status.unreadable || (status.status !== 'PROCESSING' && status.status !== 'WAITING_UPLOAD')) return status;
    const wait = Math.min(2000 * (attempt + 1), 6000);
    if (h.ctx.signal?.aborted || Date.now() - started + wait > PROCESS_WAIT_MS) return status;
    await pause(wait, h.ctx.signal);
  }
}
