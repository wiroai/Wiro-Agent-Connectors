import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesResponse, callTool, controlClock, fakeFetch, fixture, jsonResponse, loadModuleFor, makeContext, textResponse } from '../../../tests/helpers.mjs';

const TOKEN = 'AQXexampleLinkedInToken123';
const ORG = '12345678';
const credentials = { access_token: TOKEN, organizationid: ORG, linkedinname: 'Alex Example' };
const me = fixture(import.meta.url, 'me.json');
const userinfo = fixture(import.meta.url, 'userinfo.json');
const byAuthor = fixture(import.meta.url, 'posts-by-author.json');
const onePost = fixture(import.meta.url, 'post.json');
const initialize = fixture(import.meta.url, 'image-initialize.json');
const POST_URN = 'urn:li:share:7300000000000000009';

// Tiny files with the right first bytes.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

function setup(handler, { creds = credentials, accounts = {} } = {}) {
  const { module } = loadModuleFor(import.meta.url);
  const fetch = fakeFetch(handler);
  const { ctx, logs } = makeContext({ credentials: creds, accounts, fetch });
  return { module, fetch, ctx, logs };
}

/** A LinkedIn that answers each request by its method and path. */
function linkedin(overrides = {}) {
  return (request) => {
    const key = `${request.method} ${request.origin}${request.path}`;
    if (overrides[key]) return overrides[key](request);
    if (key === 'GET https://api.linkedin.com/v2/me') return jsonResponse(200, me);
    if (key === 'GET https://api.linkedin.com/v2/userinfo') return jsonResponse(200, userinfo);
    if (key === 'POST https://api.linkedin.com/rest/images') return jsonResponse(200, initialize);
    if (key === 'PUT https://www.linkedin.com/dms-uploads/sp/v2/C4E10AQFexample/uploaded-image/0') return new Response(null, { status: 201 });
    if (key === 'POST https://api.linkedin.com/rest/posts') return new Response(null, { status: 201, headers: { 'x-restli-id': POST_URN } });
    if (request.origin === 'https://images.example.com') {
      if (request.path.endsWith('.png')) return bytesResponse(200, PNG, { 'content-type': 'image/png' });
      if (request.path.endsWith('.jpg')) return bytesResponse(200, JPEG, { 'content-type': 'image/jpeg' });
      if (request.path.endsWith('.webp')) return bytesResponse(200, WEBP, { 'content-type': 'image/png' });
    }
    throw new Error(`unexpected request ${key}`);
  };
}

test('get_profile reads /v2/me (r_basicprofile, a Community Management API app) with the token and LinkedIn\'s version headers, and names the organization', async () => {
  const { module, fetch, ctx } = setup(linkedin());
  const { payload, isError } = await callTool(module, 'get_profile', {}, ctx);
  assert.equal(isError, false, payload.error);
  assert.equal(fetch.calls.length, 1);
  const [request] = fetch.calls;
  assert.equal(request.url, 'https://api.linkedin.com/v2/me');
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(request.headers['linkedin-version'], /^20\d{4}$/);
  assert.equal(request.headers['x-restli-protocol-version'], '2.0.0');
  assert.deepEqual(payload, {
    id: '782bbtaQ',
    personUrn: 'urn:li:person:782bbtaQ',
    name: 'Alex Example',
    givenName: 'Alex',
    familyName: 'Example',
    headline: 'Head of Marketing at Example Co',
    profileUrl: 'https://www.linkedin.com/in/alex-example/',
    locale: 'en_US',
    organization: { id: ORG, urn: `urn:li:organization:${ORG}`, url: `https://www.linkedin.com/company/${ORG}/` },
  });
});

test('on an app with OpenID Connect, which LinkedIn refuses /v2/me, the member comes from /v2/userinfo', async () => {
  const refusesMe = { 'GET https://api.linkedin.com/v2/me': () => jsonResponse(403, fixture(import.meta.url, 'error-403-me.json')) };
  const profile = setup(linkedin(refusesMe));
  const { payload, isError } = await callTool(profile.module, 'get_profile', {}, profile.ctx);
  assert.equal(isError, false, payload.error);
  assert.deepEqual(profile.fetch.calls.map((call) => `${call.method} ${call.path}`), ['GET /v2/me', 'GET /v2/userinfo']);
  assert.equal(profile.fetch.calls[1].headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(payload, {
    id: '782bbtaQ',
    personUrn: 'urn:li:person:782bbtaQ',
    name: 'Alex Example',
    givenName: 'Alex',
    familyName: 'Example',
    picture: userinfo.picture,
    locale: 'en_US',
    email: 'alex@example.com',
    organization: { id: ORG, urn: `urn:li:organization:${ORG}`, url: `https://www.linkedin.com/company/${ORG}/` },
  });

  const post = setup(linkedin(refusesMe));
  const posted = await callTool(post.module, 'create_post', { text: 'Hello', author: 'member' }, post.ctx);
  assert.equal(posted.isError, false, posted.payload.error);
  assert.deepEqual(post.fetch.calls.map((call) => `${call.method} ${call.path}`), ['GET /v2/me', 'GET /v2/userinfo', 'POST /rest/posts']);
  assert.equal(post.fetch.calls[2].json.author, 'urn:li:person:782bbtaQ');
});

test('a connection that may read neither profile is told both permissions, and nothing is posted as the member', async () => {
  const neither = setup(linkedin({
    'GET https://api.linkedin.com/v2/me': () => jsonResponse(403, fixture(import.meta.url, 'error-403-me.json')),
    'GET https://api.linkedin.com/v2/userinfo': () => jsonResponse(403, fixture(import.meta.url, 'error-403-userinfo.json')),
  }));
  const refused = await callTool(neither.module, 'get_profile', {}, neither.ctx);
  assert.equal(refused.isError, true);
  assert.equal(refused.payload.status, 403);
  assert.match(
    refused.payload.error,
    /^LinkedIn did not share the member's profile: the connection needs the r_basicprofile permission \(Community Management API\) or the openid and profile permissions \(Sign In with LinkedIn using OpenID Connect\) \(HTTP 403\)\. LinkedIn said: "Not enough permissions to access: GET \/userinfo"\.$/,
  );
  assert.equal(neither.fetch.calls.length, 2);

  const post = await callTool(neither.module, 'create_post', { text: 'Hi', author: 'member' }, neither.ctx);
  assert.equal(post.isError, true);
  assert.equal(post.payload.outcome, undefined);
  assert.match(post.payload.error, /needs the r_basicprofile permission .*\(HTTP 403\)\..* Nothing was changed\.$/);
  assert.equal(neither.fetch.calls.some((call) => call.path === '/rest/posts' || call.path === '/rest/images'), false);
});

test('create_post posts text as the organization, in little format so reserved characters stay text', async () => {
  const { module, fetch, ctx } = setup(linkedin());
  const text = 'New (beta) release: 50% off *today* for C# fans #launch #AI2026 — thanks @[Acme Corp](urn:li:organization:2414183) <3';
  const { payload, isError } = await callTool(module, 'create_post', { text }, ctx);
  assert.equal(isError, false, payload.error);
  assert.equal(fetch.calls.length, 1, 'a text post is one request');
  const [request] = fetch.calls;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.linkedin.com/rest/posts');
  assert.deepEqual(request.json, {
    author: `urn:li:organization:${ORG}`,
    commentary: 'New \\(beta\\) release: 50% off \\*today\\* for C\\# fans #launch #AI2026 — thanks @[Acme Corp](urn:li:organization:2414183) \\<3',
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  });
  assert.deepEqual(payload, {
    id: POST_URN,
    url: `https://www.linkedin.com/feed/update/${POST_URN}/`,
    author: `urn:li:organization:${ORG}`,
    authorType: 'organization',
    content: 'text',
  });
});

test('create_post with one image downloads it, uploads it through the Images API, then posts it', async () => {
  const { module, fetch, ctx } = setup(linkedin());
  const { payload, isError } = await callTool(module, 'create_post', {
    text: 'Launch day',
    images: [{ url: 'https://images.example.com/cover.png', alt_text: 'The product box' }],
    image_title: 'Launch',
  }, ctx);
  assert.equal(isError, false, payload.error);
  assert.deepEqual(fetch.calls.map((call) => `${call.method} ${call.origin}${call.path}`), [
    'GET https://images.example.com/cover.png',
    'POST https://api.linkedin.com/rest/images',
    'PUT https://www.linkedin.com/dms-uploads/sp/v2/C4E10AQFexample/uploaded-image/0',
    'POST https://api.linkedin.com/rest/posts',
  ]);
  const [download, init, upload, post] = fetch.calls;
  assert.equal(download.headers.authorization, undefined, 'no token goes with a media download');
  assert.equal(init.url, 'https://api.linkedin.com/rest/images?action=initializeUpload');
  assert.deepEqual(init.json, { initializeUploadRequest: { owner: `urn:li:organization:${ORG}` } });
  assert.equal(upload.url, initialize.value.uploadUrl);
  assert.equal(upload.headers['content-type'], 'image/png');
  assert.equal(upload.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual([...upload.body], [...PNG]);
  assert.deepEqual(post.json.content, { media: { id: 'urn:li:image:C4E10AQFexample', title: 'Launch', altText: 'The product box' } });
  assert.equal(payload.content, 'image');
  assert.equal(payload.images, 1);
});

test('create_post with several images makes a multi-image post, and an article carries its own card', async () => {
  const many = setup(linkedin());
  const multi = await callTool(many.module, 'create_post', {
    text: 'Event photos',
    images: [{ url: 'https://images.example.com/a.png', alt_text: 'Stage' }, { url: 'https://images.example.com/b.jpg' }],
  }, many.ctx);
  assert.equal(multi.isError, false, multi.payload.error);
  const post = many.fetch.calls.at(-1);
  assert.deepEqual(post.json.content, {
    multiImage: { images: [{ id: 'urn:li:image:C4E10AQFexample', altText: 'Stage' }, { id: 'urn:li:image:C4E10AQFexample' }] },
  });
  assert.equal(many.fetch.calls.filter((call) => call.method === 'PUT')[1].headers['content-type'], 'image/jpeg');
  assert.equal(multi.payload.content, 'images');

  const article = setup(linkedin());
  const shared = await callTool(article.module, 'create_post', {
    text: 'Read the notes',
    article: { url: 'https://blog.example.com/notes', title: 'Release notes', description: 'What changed', thumbnail_url: 'https://images.example.com/thumb.png' },
  }, article.ctx);
  assert.equal(shared.isError, false, shared.payload.error);
  assert.deepEqual(article.fetch.calls.at(-1).json.content, {
    article: { source: 'https://blog.example.com/notes', title: 'Release notes', description: 'What changed', thumbnail: 'urn:li:image:C4E10AQFexample' },
  });
  assert.equal(shared.payload.content, 'article');
});

test('create_post as the member names the member\'s person URN, and without an organization ID that is the default', async () => {
  const member = setup(linkedin());
  const asMember = await callTool(member.module, 'create_post', { text: 'Hello', author: 'member', visibility: 'CONNECTIONS' }, member.ctx);
  assert.equal(asMember.isError, false, asMember.payload.error);
  assert.deepEqual(member.fetch.calls.map((call) => `${call.method} ${call.path}`), ['GET /v2/me', 'POST /rest/posts']);
  assert.equal(member.fetch.calls[1].json.author, 'urn:li:person:782bbtaQ');
  assert.equal(member.fetch.calls[1].json.visibility, 'CONNECTIONS');
  assert.equal(asMember.payload.authorType, 'member');

  const noOrg = setup(linkedin(), { creds: { access_token: TOKEN } });
  const fallback = await callTool(noOrg.module, 'create_post', { text: 'Hello' }, noOrg.ctx);
  assert.equal(fallback.payload.author, 'urn:li:person:782bbtaQ');
});

test('the organization ID may be pasted as a URN or an admin URL; a missing or odd one is refused before anything is sent', async () => {
  const pasted = setup(linkedin(), { creds: { access_token: TOKEN, organizationid: 'https://www.linkedin.com/company/12345678/admin/dashboard/' } });
  await callTool(pasted.module, 'create_post', { text: 'Hi' }, pasted.ctx);
  assert.equal(pasted.fetch.calls[0].json.author, 'urn:li:organization:12345678');

  const urn = setup(linkedin(), { creds: { access_token: TOKEN, organizationid: 'urn:li:organization:12345678' } });
  await callTool(urn.module, 'create_post', { text: 'Hi' }, urn.ctx);
  assert.equal(urn.fetch.calls[0].json.author, 'urn:li:organization:12345678');

  const missing = setup(linkedin(), { creds: { access_token: TOKEN } });
  const refused = await callTool(missing.module, 'create_post', { text: 'Hi', author: 'organization' }, missing.ctx);
  assert.equal(refused.isError, true);
  assert.match(refused.payload.error, /needs the LinkedIn organization ID/);

  const odd = setup(linkedin(), { creds: { access_token: TOKEN, organizationid: 'acme-inc' } });
  const wrong = await callTool(odd.module, 'create_post', { text: 'Hi' }, odd.ctx);
  assert.match(wrong.payload.error, /must be the number in the Page's admin URL/);
  assert.equal(missing.fetch.calls.length + odd.fetch.calls.length, 0);
});

test('bad combinations, a WebP image and an unknown upload host are refused before the post', async () => {
  const both = setup(linkedin());
  const mixed = await callTool(both.module, 'create_post', { text: 'x', images: [{ url: 'https://images.example.com/a.png' }], article: { url: 'https://blog.example.com/a', title: 'A' } }, both.ctx);
  assert.match(mixed.payload.error, /Give one of images, article or video, not more/);
  const withVideo = await callTool(both.module, 'create_post', { text: 'x', article: { url: 'https://blog.example.com/a', title: 'A' }, video: { id: 'urn:li:video:C5F10AQexampleVideo' } }, both.ctx);
  assert.match(withVideo.payload.error, /Give one of images, article or video, not more/);
  const connections = await callTool(both.module, 'create_post', { text: 'x', visibility: 'CONNECTIONS' }, both.ctx);
  assert.match(connections.payload.error, /cannot be limited to connections/);
  const title = await callTool(both.module, 'create_post', { text: 'x', image_title: 'T' }, both.ctx);
  assert.match(title.payload.error, /image_title is for a post with exactly one image/);
  assert.equal(both.fetch.calls.length, 0);

  const webp = setup(linkedin());
  const refused = await callTool(webp.module, 'create_post', { text: 'x', images: [{ url: 'https://images.example.com/photo.webp' }] }, webp.ctx);
  assert.match(refused.payload.error, /is a WebP image, which LinkedIn does not take/);
  assert.deepEqual(webp.fetch.calls.map((call) => call.origin), ['https://images.example.com'], 'only the download happened');

  const elsewhere = setup(linkedin({
    'POST https://api.linkedin.com/rest/images': () => jsonResponse(200, { value: { ...initialize.value, uploadUrl: 'https://uploads.example.net/put' } }),
  }));
  const host = await callTool(elsewhere.module, 'create_post', { text: 'x', images: [{ url: 'https://images.example.com/a.png' }] }, elsewhere.ctx);
  assert.match(host.payload.error, /uploaded to uploads\.example\.net, an address this connector does not send files to\. Nothing was posted\./);
  assert.equal(elsewhere.fetch.calls.some((call) => call.method === 'PUT' || call.path === '/rest/posts'), false);
});

test('a post LinkedIn created without sending its URN back says so instead of inventing a link', async () => {
  const { module, ctx } = setup(linkedin({ 'POST https://api.linkedin.com/rest/posts': () => new Response(null, { status: 201 }) }));
  const { payload, isError } = await callTool(module, 'create_post', { text: 'Hello' }, ctx);
  assert.equal(isError, false);
  assert.equal(payload.id, undefined);
  assert.equal(payload.url, undefined);
  assert.match(payload.note, /no post URN, so there is no link to it/);
});

test('list_posts finds the organization\'s posts, turns little text back into plain text, and pages on', async () => {
  const { module, fetch, ctx } = setup(linkedin({ 'GET https://api.linkedin.com/rest/posts': () => jsonResponse(200, byAuthor) }));
  const first = await callTool(module, 'list_posts', { count: 2 }, ctx);
  assert.equal(first.isError, false, first.payload.error);
  const [request] = fetch.calls;
  assert.equal(request.url, 'https://api.linkedin.com/rest/posts?q=author&author=urn%3Ali%3Aorganization%3A12345678&count=2&start=0&sortBy=LAST_MODIFIED');
  assert.equal(request.headers['x-restli-method'], 'FINDER');
  assert.equal(first.payload.author, `urn:li:organization:${ORG}`);
  assert.deepEqual(first.payload.posts[0], {
    id: 'urn:li:share:7300000000000000001',
    url: 'https://www.linkedin.com/feed/update/urn:li:share:7300000000000000001/',
    author: `urn:li:organization:${ORG}`,
    text: 'Our new release is out (finally) #launch',
    content: 'image',
    visibility: 'PUBLIC',
    state: 'PUBLISHED',
    createdAt: new Date(1795299990000).toISOString(),
    publishedAt: new Date(1795299990000).toISOString(),
    lastModifiedAt: new Date(1795300000000).toISOString(),
  });
  assert.deepEqual(first.payload.posts[1].article, { url: 'https://blog.example.com/release-notes', title: 'Release notes', description: 'Everything that changed this month.' });
  assert.equal(first.payload.posts[1].edited, true);

  await callTool(module, 'list_posts', { cursor: first.payload.nextCursor }, ctx);
  assert.equal(fetch.calls.length, 2, 'the cursor keeps the author: no second profile read');
  assert.equal(fetch.calls[1].query.start, '2');
  assert.equal(fetch.calls[1].query.count, '2');
});

test('list_posts pages where LinkedIn\'s next link says, even after a short or empty page', async () => {
  const page = (elements, href) => ({ paging: { start: 0, count: 10, links: href ? [{ type: 'application/json', rel: 'next', href }] : [] }, elements });
  const replies = [
    // Fewer posts than count while more follow: the next page starts at 10, not 2.
    page(byAuthor.elements, '/rest/posts?author=urn%3Ali%3Aorganization%3A12345678&count=10&q=author&sortBy=LAST_MODIFIED&start=10'),
    // An empty page that still has a next link goes on.
    page([], '/rest/posts?author=urn%3Ali%3Aorganization%3A12345678&count=10&q=author&sortBy=LAST_MODIFIED&start=20'),
    // A short page without a next link is the last one.
    page(byAuthor.elements.slice(0, 1)),
  ];
  const { module, fetch, ctx } = setup(linkedin({ 'GET https://api.linkedin.com/rest/posts': () => jsonResponse(200, replies[fetch.calls.length - 1]) }));
  const first = await callTool(module, 'list_posts', {}, ctx);
  assert.equal(first.payload.posts.length, 2);
  const second = await callTool(module, 'list_posts', { cursor: first.payload.nextCursor }, ctx);
  assert.equal(fetch.calls[1].query.start, '10');
  assert.deepEqual(second.payload.posts, []);
  assert.match(second.payload.note, /LinkedIn sent no posts on this page but says more follow: pass nextCursor to go on\./);
  const third = await callTool(module, 'list_posts', { cursor: second.payload.nextCursor }, ctx);
  assert.equal(fetch.calls[2].query.start, '20');
  assert.equal(third.payload.posts.length, 1);
  assert.equal(third.payload.nextCursor, undefined);
  assert.equal(third.payload.note, undefined);
});

test('get_post reads one post as its author, and delete_post deletes it', async () => {
  const read = setup(linkedin({ 'GET https://api.linkedin.com/rest/posts/urn%3Ali%3AugcPost%3A7300000000000000003': () => jsonResponse(200, onePost) }));
  const got = await callTool(read.module, 'get_post', { post_id: 'urn:li:ugcPost:7300000000000000003' }, read.ctx);
  assert.equal(got.isError, false, got.payload.error);
  assert.equal(read.fetch.calls[0].url, 'https://api.linkedin.com/rest/posts/urn%3Ali%3AugcPost%3A7300000000000000003?viewContext=AUTHOR');
  assert.equal(got.payload.content, 'images');
  assert.equal(got.payload.images, 2);

  const gone = setup(linkedin({ 'DELETE https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A7300000000000000009': () => new Response(null, { status: 204 }) }));
  const deleted = await callTool(gone.module, 'delete_post', { post_id: POST_URN }, gone.ctx);
  assert.deepEqual(deleted.payload, { deleted: true, id: POST_URN });
  assert.equal(gone.fetch.calls[0].headers['x-restli-method'], 'DELETE');

  const bad = await callTool(gone.module, 'get_post', { post_id: 'https://www.linkedin.com/feed/update/1' }, gone.ctx);
  assert.match(bad.payload.error, /`post_id` does not have the expected format/);
});

test('LinkedIn\'s refusals keep its words: a missing permission, a revoked token, a long text, a rate limit', async () => {
  const forbidden = setup(linkedin({ 'POST https://api.linkedin.com/rest/posts': () => jsonResponse(403, fixture(import.meta.url, 'error-403.json')) }));
  const denied = await callTool(forbidden.module, 'create_post', { text: 'Hi' }, forbidden.ctx);
  assert.equal(denied.payload.status, 403);
  assert.equal(denied.payload.vendorCode, 'ACCESS_DENIED');
  assert.match(denied.payload.error, /needs the w_organization_social permission.*\(HTTP 403\)\. LinkedIn said: "Not enough permissions to access: partnerApiPostsExternal\.CREATE\.20261101"\. Nothing was changed\./);

  const memberForbidden = setup(linkedin({ 'POST https://api.linkedin.com/rest/posts': () => jsonResponse(403, fixture(import.meta.url, 'error-403.json')) }));
  const memberDenied = await callTool(memberForbidden.module, 'create_post', { text: 'Hi', author: 'member' }, memberForbidden.ctx);
  assert.match(memberDenied.payload.error, /^LinkedIn refused to post for the member: the connection needs the w_member_social permission \(from the Community Management API or the Share on LinkedIn product\) \(HTTP 403\)\./);

  const revoked = setup(() => jsonResponse(401, fixture(import.meta.url, 'error-401.json')));
  const auth = await callTool(revoked.module, 'get_profile', {}, revoked.ctx);
  assert.match(auth.payload.error, /LinkedIn rejected the credentials \(HTTP 401\): The token used in the request has been revoked by the user\. Check that the LinkedIn access token is correct and still active\./);
  assert.equal(revoked.fetch.calls.length, 1, 'a rejected token is not tried on /v2/userinfo too');

  const long = setup(linkedin({ 'POST https://api.linkedin.com/rest/posts': () => jsonResponse(422, fixture(import.meta.url, 'error-422.json')) }));
  const tooLong = await callTool(long.module, 'create_post', { text: 'Hi' }, long.ctx);
  assert.match(tooLong.payload.error, /LinkedIn did not accept the post \(HTTP 422\)\. LinkedIn said: "ERROR :: \/commentary :: is too long/);

  const limited = setup(() => textResponse(429, 'Too Many Requests', { 'retry-after': '30' }));
  const rate = await callTool(limited.module, 'list_posts', {}, limited.ctx);
  assert.equal(rate.payload.retryAfter, 30);
  assert.match(rate.payload.error, /LinkedIn rate limit reached \(HTTP 429\)\. Retry after 30 seconds\./);
});

test('a post or delete without a clear answer is reported as unknown, sent once, with the read tool to check', async () => {
  const outcomes = [
    () => {
      throw new TypeError('fetch failed');
    },
    () => {
      throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    },
    () => jsonResponse(504, { message: 'Gateway timeout' }),
  ];
  for (const respond of outcomes) {
    for (const [tool, args, check] of [['create_post', { text: 'Hi' }, 'list_posts'], ['delete_post', { post_id: POST_URN }, 'get_post']]) {
      const { module, fetch, ctx } = setup(respond);
      const { payload, isError } = await callTool(module, tool, args, ctx);
      assert.equal(isError, true);
      assert.equal(payload.outcome, 'unknown', `${tool}: ${payload.error}`);
      assert.equal(payload.check, check);
      assert.equal(fetch.calls.length, 1, `${tool} is sent once`);
    }
  }
});

test('a member post without a clear answer points to the member\'s profile, since list_posts cannot list it on most apps', async () => {
  const { module, fetch, ctx } = setup(linkedin({ 'POST https://api.linkedin.com/rest/posts': () => jsonResponse(504, { message: 'Gateway timeout' }) }));
  const { payload } = await callTool(module, 'create_post', { text: 'Hi', author: 'member' }, ctx);
  assert.equal(payload.outcome, 'unknown');
  assert.match(payload.error, /LinkedIn lists a member's posts only to apps it approved for r_member_social, so list_posts may not show it: before posting again, look at the Activity section of the member's LinkedIn profile\./);
  assert.equal(fetch.calls.filter((call) => call.path === '/rest/posts').length, 1);

  const closed = setup(linkedin({ 'GET https://api.linkedin.com/rest/posts': () => jsonResponse(403, fixture(import.meta.url, 'error-403.json')) }));
  const listed = await callTool(closed.module, 'list_posts', { author: 'member' }, closed.ctx);
  assert.match(listed.payload.error, /^LinkedIn lists a member's own posts only to apps it approved for the r_member_social permission\. To see whether a member post went out, look at the Activity section of the member's LinkedIn profile \(HTTP 403\)/);
});

test('a failed image upload posts nothing and says so', async () => {
  const { module, fetch, ctx } = setup(linkedin({ 'PUT https://www.linkedin.com/dms-uploads/sp/v2/C4E10AQFexample/uploaded-image/0': () => jsonResponse(500, { message: 'upload failed' }) }));
  const { payload, isError } = await callTool(module, 'create_post', { text: 'x', images: [{ url: 'https://images.example.com/a.png' }] }, ctx);
  assert.equal(isError, true);
  assert.equal(payload.outcome, undefined, 'the post itself was never sent');
  assert.match(payload.error, /server error \(HTTP 500\).*Nothing was changed\./);
  assert.equal(fetch.calls.some((call) => call.path === '/rest/posts'), false);
});

test('api_get and api_request reach /rest/ and /v2/ only, with Rest.li methods for PATCH and DELETE', async () => {
  const { module, fetch, ctx } = setup(() => jsonResponse(200, { elements: [] }));
  const read = await callTool(module, 'api_get', { path: '/rest/organizationAcls', query: { q: 'roleAssignee', state: 'APPROVED' } }, ctx);
  assert.equal(read.isError, false, read.payload.error);
  assert.equal(fetch.calls[0].url, 'https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED');
  assert.equal(fetch.calls[0].headers['linkedin-version'].length, 6);

  await callTool(module, 'api_request', { method: 'PATCH', path: `/rest/posts/${encodeURIComponent(POST_URN)}`, json: { patch: { $set: { commentary: 'Edited' } } } }, ctx);
  assert.equal(fetch.calls[1].method, 'POST');
  assert.equal(fetch.calls[1].headers['x-restli-method'], 'PARTIAL_UPDATE');
  assert.deepEqual(fetch.calls[1].json, { patch: { $set: { commentary: 'Edited' } } });

  await callTool(module, 'api_request', { method: 'DELETE', path: '/rest/socialActions/urn%3Ali%3Ashare%3A1/comments/2' }, ctx);
  assert.equal(fetch.calls[2].headers['x-restli-method'], 'DELETE');

  // A Rest.li create answers 201 with an empty body: the new id is in x-restli-id, and the result carries it.
  const comments = setup(() => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:comment:(urn:li:activity:7300000000000000009,7300000000000000123)' } }));
  const created = await callTool(comments.module, 'api_request', { method: 'POST', path: '/rest/socialActions/urn%3Ali%3Ashare%3A7300000000000000009/comments', json: { actor: `urn:li:organization:${ORG}`, message: { text: 'Thanks!' } } }, comments.ctx);
  assert.deepEqual(created.payload, { status: 201, headers: { 'x-restli-id': 'urn:li:comment:(urn:li:activity:7300000000000000009,7300000000000000123)' } });

  const outside = await callTool(module, 'api_get', { path: '/oauth/v2/accessToken' }, ctx);
  assert.match(outside.payload.error, /LinkedIn API paths start with \/rest\/ or \/v2\/\. Nothing was sent\./);
  assert.equal(fetch.calls.length, 3);
});

test('log lines carry no token, text or URL', async () => {
  const { module, ctx, logs } = setup(linkedin());
  await callTool(module, 'create_post', { text: 'Secret launch plan', images: [{ url: 'https://images.example.com/a.png' }] }, ctx);
  assert.ok(logs.length >= 4);
  for (const line of logs) {
    assert.doesNotMatch(line, new RegExp(TOKEN));
    assert.doesNotMatch(line, /Secret|images\.example|dms-uploads/);
    assert.match(line, /^linkedin create_post (media )?(GET|POST|PUT) \d+ \d+ms$/);
  }
});

// ─── Videos ─────────────────────────────────────────────────────

const MIB = 1024 * 1024;
const PART = 4 * MIB;
const VIDEO = 'urn:li:video:C5F10AQexampleVideo';
const VIDEO_PATH = `/rest/videos/${encodeURIComponent(VIDEO)}`;
const VIDEO_URL = 'https://media.example.com/launch.mp4';
const videoInitialize = fixture(import.meta.url, 'video-initialize.json');
const videoResource = fixture(import.meta.url, 'video.json');
const PART_IDS = [0, 1, 2].map((index) => `/ambry-video/signedId/part-${index}.bin`);

/** An MP4 file of `size` bytes: an ftyp box, then a pattern each part can be checked by. */
function videoFile(size, brand = 'isom') {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = index % 251;
  bytes.set([0, 0, 0, 0x18, ...new TextEncoder().encode(`ftyp${brand}`)], 0);
  return bytes;
}

/** A file server that honours byte ranges and records them. */
function mediaServer(file) {
  const reads = [];
  const handler = (request) => {
    reads.push(request.headers.range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    if (!match) return bytesResponse(200, file, { 'content-type': 'video/mp4', etag: '"v1"' });
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), file.length - 1);
    return bytesResponse(206, file.slice(start, end + 1), { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-${end}/${file.length}`, etag: '"v1"' });
  };
  return { reads, handler };
}

/**
 * LinkedIn's Videos API for the 9 MiB upload of the fixture: initializeUpload,
 * the three signed part addresses (each answering with an ETag), finalizeUpload
 * and the video's status, which `status(n)` gives for the nth question.
 */
function videoLinkedIn(file, { status = () => 'AVAILABLE', part, finalize, onPart, extra = {} } = {}) {
  const server = mediaServer(file);
  const parts = [];
  const asked = [];
  const routes = {
    'POST https://api.linkedin.com/rest/videos': (request) => {
      if (request.query.action === 'initializeUpload') return jsonResponse(200, videoInitialize);
      if (request.query.action === 'finalizeUpload') return finalize ? finalize(request) : new Response(null, { status: 200 });
      throw new Error(`unexpected action ${request.query.action}`);
    },
    [`GET https://api.linkedin.com${VIDEO_PATH}`]: () => {
      const answer = status(asked.length);
      asked.push(answer);
      return typeof answer === 'string' ? jsonResponse(200, { ...videoResource, status: answer }) : answer;
    },
    [`GET ${VIDEO_URL}`]: server.handler,
    ...extra,
  };
  for (const index of [0, 1, 2]) {
    routes[`PUT https://www.linkedin.com/dms-uploads/sp/v2/C5F10AQexampleVideo/uploadedVideo/${index}`] = (request) => {
      onPart?.(index);
      const answer = part?.(index, request);
      if (answer) return answer;
      parts.push(index);
      return new Response(null, { status: 200, headers: { etag: PART_IDS[index] } });
    };
  }
  return { handler: linkedin(routes), server, parts, asked };
}

const steps = (fetch) => fetch.calls.map((call) => `${call.method} ${call.path}${call.query.action ? `?${call.query.action}` : ''}`);
const sameBytes = (body, expected) => Buffer.compare(Buffer.from(body), Buffer.from(expected)) === 0;

test('upload_video reads the video by byte range, sends each part to its signed address without the token, then finishes the upload', async () => {
  const file = videoFile(9 * MIB);
  const li = videoLinkedIn(file);
  const { module, fetch, ctx } = setup(li.handler);
  const { payload, isError } = await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.equal(isError, false, payload.error);
  assert.deepEqual(steps(fetch), [
    'GET /launch.mp4',
    'POST /rest/videos?initializeUpload',
    'PUT /dms-uploads/sp/v2/C5F10AQexampleVideo/uploadedVideo/0',
    'GET /launch.mp4',
    'PUT /dms-uploads/sp/v2/C5F10AQexampleVideo/uploadedVideo/1',
    'GET /launch.mp4',
    'PUT /dms-uploads/sp/v2/C5F10AQexampleVideo/uploadedVideo/2',
    'POST /rest/videos?finalizeUpload',
    `GET ${VIDEO_PATH}`,
  ]);
  assert.deepEqual(li.server.reads, ['bytes=0-4194303', 'bytes=4194304-8388607', 'bytes=8388608-9437183'], 'one read a part, each just before it is sent');
  for (const call of fetch.calls.filter((item) => item.origin === 'https://media.example.com')) assert.equal(call.headers.authorization, undefined, 'no token goes with a download');

  const init = fetch.calls[1];
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(init.json, { initializeUploadRequest: { owner: `urn:li:organization:${ORG}`, fileSizeBytes: file.length, uploadCaptions: false, uploadThumbnail: false } });

  const puts = fetch.calls.filter((call) => call.method === 'PUT');
  for (const [index, put] of puts.entries()) {
    assert.equal(put.headers.authorization, undefined, 'the signed address takes no token');
    assert.equal(put.headers['linkedin-version'], undefined);
    assert.equal(put.headers['content-type'], 'application/octet-stream');
    assert.equal(put.query.sau, 'aHR0cHM6Ly9leGFtcGxlLmNvbQ');
    assert.ok(sameBytes(put.body, file.subarray(index * PART, Math.min((index + 1) * PART, file.length))), `part ${index} carries its own bytes`);
  }

  const finish = fetch.calls.find((call) => call.query.action === 'finalizeUpload');
  assert.equal(finish.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(finish.json, { finalizeUploadRequest: { video: VIDEO, uploadToken: '', uploadedPartIds: PART_IDS } });
  assert.deepEqual(payload, {
    done: true,
    video_id: VIDEO,
    status: 'AVAILABLE',
    bytes: file.length,
    next: 'The video is ready: publish it with create_post, video.id set to video_id.',
  });
});

test('a call stops starting parts before its time runs out; the next one goes on from the first part not sent, and a finished cursor only asks LinkedIn', async () => {
  const file = videoFile(9 * MIB);
  let advance;
  const li = videoLinkedIn(file, { onPart: () => advance(12_000) });
  const { module, context } = loadModuleFor(import.meta.url);
  advance = controlClock(context);
  const fetch = fakeFetch(li.handler);
  const { ctx } = makeContext({ credentials, fetch });

  // Each part takes 12 s: a second still fits 35 s (12 s + 1.5 x 12 s), a third would not (24 s + 18 s).
  const first = await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.equal(first.isError, false, first.payload.error);
  assert.deepEqual({ ...first.payload, nextCursor: undefined, next: undefined }, {
    done: false,
    video_id: VIDEO,
    parts_sent: 2,
    parts_total: 3,
    bytes_sent: 2 * PART,
    bytes_total: file.length,
    nextCursor: undefined,
    next: undefined,
  });
  assert.match(first.payload.next, /^To go on, call upload_video again with the same video_url and author and cursor set to nextCursor, until done is true\. Each call sends the parts not sent yet, none twice/);
  assert.match(first.payload.nextCursor, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(li.parts, [0, 1]);

  const sent = fetch.calls.length;
  const second = await callTool(module, 'upload_video', { video_url: VIDEO_URL, cursor: first.payload.nextCursor }, ctx);
  assert.equal(second.isError, false, second.payload.error);
  assert.deepEqual(steps(fetch).slice(sent), ['GET /launch.mp4', 'PUT /dms-uploads/sp/v2/C5F10AQexampleVideo/uploadedVideo/2', 'POST /rest/videos?finalizeUpload', `GET ${VIDEO_PATH}`]);
  assert.equal(li.server.reads.at(-1), 'bytes=8388608-9437183');
  assert.deepEqual(li.parts, [0, 1, 2], 'no part went twice');
  assert.deepEqual(fetch.calls.at(-2).json.finalizeUploadRequest.uploadedPartIds, PART_IDS);
  assert.equal(second.payload.done, true);
  assert.equal(second.payload.video_id, VIDEO);

  const again = await callTool(module, 'upload_video', { video_url: VIDEO_URL, cursor: first.payload.nextCursor }, ctx);
  assert.equal(again.payload.done, true);
  assert.deepEqual(steps(fetch).slice(-1), [`GET ${VIDEO_PATH}`], 'a finished upload is only asked about');
  assert.equal(fetch.calls.filter((call) => call.query.action === 'initializeUpload').length, 1, 'one upload, opened once');
});

test('a part refused for a rate limit stops the call with the cursor, and the next call sends that part again', async () => {
  const file = videoFile(9 * MIB);
  let refused = 0;
  const li = videoLinkedIn(file, {
    part: (index) => (index === 1 && refused++ === 0 ? jsonResponse(429, { message: 'Resource level throttle limit reached', status: 429 }, { 'retry-after': '30' }) : undefined),
  });
  const { module, fetch, ctx } = setup(li.handler);
  const first = await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.equal(first.isError, false, first.payload.error);
  assert.equal(first.payload.done, false);
  assert.equal(first.payload.parts_sent, 1);
  assert.equal(first.payload.stopped, 'LinkedIn did not take part 2 of 3 of the video: LinkedIn rate limit reached (HTTP 429). Retry after 30 seconds.');
  assert.equal(first.payload.retryAfter, 30);
  assert.match(first.payload.next, /^Deal with what stopped says first \(wait 30 seconds\), then call upload_video again/);

  const second = await callTool(module, 'upload_video', { video_url: VIDEO_URL, cursor: first.payload.nextCursor }, ctx);
  assert.equal(second.payload.done, true, second.payload.error);
  assert.deepEqual(li.parts, [0, 1, 2]);
  assert.deepEqual(fetch.calls.find((call) => call.query.action === 'finalizeUpload').json.finalizeUploadRequest.uploadedPartIds, PART_IDS);
});

test('a cursor goes on only with its own video_url and author; without the part addresses LinkedIn is asked, and an unfinished upload starts again', async () => {
  const file = videoFile(9 * MIB);
  let advance;
  const li = videoLinkedIn(file, { onPart: () => advance(30_000) });
  const { module, context } = loadModuleFor(import.meta.url);
  advance = controlClock(context);
  const fetch = fakeFetch(li.handler);
  const { ctx } = makeContext({ credentials, fetch });
  const first = await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.equal(first.payload.parts_sent, 1, first.payload.error);
  const cursor = first.payload.nextCursor;

  const sent = fetch.calls.length;
  const elsewhere = await callTool(module, 'upload_video', { video_url: 'https://media.example.com/other.mp4', cursor }, ctx);
  assert.match(elsewhere.payload.error, /The cursor belongs to an upload of another video_url/);
  const member = await callTool(module, 'upload_video', { video_url: VIDEO_URL, author: 'member', cursor }, ctx);
  assert.match(member.payload.error, new RegExp(`The cursor belongs to an upload for urn:li:organization:${ORG}: give the author it started with`));
  assert.deepEqual(steps(fetch).slice(sent), ['GET /v2/me'], 'only the member was read');

  // Another host process: no part addresses in its memory.
  const waiting = setup(videoLinkedIn(file, { status: () => 'WAITING_UPLOAD' }).handler);
  const lost = await callTool(waiting.module, 'upload_video', { video_url: VIDEO_URL, cursor }, waiting.ctx);
  assert.match(lost.payload.error, /This host no longer holds the upload's part addresses .*LinkedIn cannot say which parts it has\. Upload the video again without cursor/);
  assert.deepEqual(steps(waiting.fetch), [`GET ${VIDEO_PATH}`]);

  const processing = setup(videoLinkedIn(file, { status: () => 'PROCESSING' }).handler);
  const known = await callTool(processing.module, 'upload_video', { video_url: VIDEO_URL, cursor }, processing.ctx);
  assert.deepEqual(known.payload, {
    done: true,
    video_id: VIDEO,
    status: 'PROCESSING',
    bytes: file.length,
    next: 'LinkedIn is processing the video, usually for a minute or two: call get_video until status is AVAILABLE, then publish it with create_post, video.id set to video_id.',
  });
});

test('upload_video refuses a MOV file, a file that is not a video and a size LinkedIn does not take, before anything reaches LinkedIn', async () => {
  const big = (request) => bytesResponse(206, videoFile(PART), { 'content-range': `bytes 0-${PART - 1}/${600 * MIB}` });
  const { module, fetch, ctx } = setup(linkedin({
    'GET https://media.example.com/clip.mov': () => bytesResponse(200, videoFile(200_000, 'qt  ')),
    'GET https://media.example.com/page.html': () => bytesResponse(200, new TextEncoder().encode('<html>not a video</html>'.repeat(10_000))),
    'GET https://media.example.com/short.mp4': () => bytesResponse(200, videoFile(50_000)),
    'GET https://media.example.com/huge.mp4': big,
  }));
  for (const [name, error] of [
    ['clip.mov', /The video is a MOV file, and LinkedIn takes MP4 videos/],
    ['page.html', /did not return an MP4 video, the format LinkedIn takes/],
    ['short.mp4', /The video is 50,000 bytes; LinkedIn takes videos of 75 KB to 500 MB\. Nothing was changed\./],
    ['huge.mp4', /The video is 629,145,600 bytes; LinkedIn takes videos of 75 KB to 500 MB/],
  ]) {
    const { payload } = await callTool(module, 'upload_video', { video_url: `https://media.example.com/${name}` }, ctx);
    assert.match(payload.error, error, name);
  }
  assert.equal(fetch.calls.some((call) => call.origin !== 'https://media.example.com'), false, 'nothing reached LinkedIn');
});

test('an expired part address stops the upload for good, and an address on another host is never used', async () => {
  const file = videoFile(9 * MIB);
  const expired = setup(videoLinkedIn(file, { part: (index) => (index === 1 ? jsonResponse(401, { message: 'Upload URL expired', status: 401 }) : undefined) }).handler);
  const stopped = await callTool(expired.module, 'upload_video', { video_url: VIDEO_URL }, expired.ctx);
  assert.match(stopped.payload.error, /^LinkedIn refused part 2 of 3 of the video: its upload addresses have expired \(HTTP 401\)\..* Upload the video again without cursor/);
  assert.equal(expired.fetch.calls.some((call) => call.query.action === 'finalizeUpload'), false);

  const moved = { value: { ...videoInitialize.value, uploadInstructions: videoInitialize.value.uploadInstructions.map((item, index) => (index === 2 ? { ...item, uploadUrl: 'https://uploads.example.net/put/2' } : item)) } };
  const elsewhere = setup(videoLinkedIn(file, { extra: { 'POST https://api.linkedin.com/rest/videos': () => jsonResponse(200, moved) } }).handler);
  const refused = await callTool(elsewhere.module, 'upload_video', { video_url: VIDEO_URL }, elsewhere.ctx);
  assert.match(refused.payload.error, /uploaded to uploads\.example\.net, an address this connector does not send files to\. Nothing was changed\./);
  assert.equal(elsewhere.fetch.calls.some((call) => call.method === 'PUT'), false, 'no part went anywhere');

  const gap = { value: { ...videoInitialize.value, uploadInstructions: videoInitialize.value.uploadInstructions.slice(0, 2) } };
  const short = setup(videoLinkedIn(file, { extra: { 'POST https://api.linkedin.com/rest/videos': () => jsonResponse(200, gap) } }).handler);
  const partial = await callTool(short.module, 'upload_video', { video_url: VIDEO_URL }, short.ctx);
  assert.match(partial.payload.error, /byte ranges do not cover the whole file/);
});

test('a finish without a clear answer: LinkedIn is asked, the video comes back when it was finished, and a finish it still waits for is left to the next call', async () => {
  const file = videoFile(9 * MIB);
  const busy = () => jsonResponse(503, { message: 'Service unavailable', status: 503 });

  const landed = setup(videoLinkedIn(file, { finalize: busy, status: (n) => (n === 0 ? 'PROCESSING' : 'AVAILABLE') }).handler);
  const done = await callTool(landed.module, 'upload_video', { video_url: VIDEO_URL }, landed.ctx);
  assert.equal(done.isError, false, done.payload.error);
  assert.equal(done.payload.done, true);
  assert.equal(done.payload.status, 'AVAILABLE');
  assert.equal(landed.fetch.calls.filter((call) => call.query.action === 'finalizeUpload').length, 1, 'the finish went once');

  let finishes = 0;
  const waits = videoLinkedIn(file, { finalize: () => (finishes++ === 0 ? busy() : new Response(null, { status: 200 })), status: (n) => (n < 2 ? 'WAITING_UPLOAD' : 'AVAILABLE') });
  const waiting = setup(waits.handler);
  const first = await callTool(waiting.module, 'upload_video', { video_url: VIDEO_URL }, waiting.ctx);
  assert.match(first.payload.error, /LinkedIn did not answer clearly when the upload was finished, and still waits for it\. Call upload_video again with the same video_url and cursor \S+ to finish it/);
  const cursor = /cursor (\S+) to finish it/.exec(first.payload.error)[1];
  const second = await callTool(waiting.module, 'upload_video', { video_url: VIDEO_URL, cursor }, waiting.ctx);
  assert.equal(second.payload.done, true, second.payload.error);
  assert.deepEqual(waits.parts, [0, 1, 2], 'the parts were not sent again');
  assert.equal(finishes, 2);

  const unclear = setup(videoLinkedIn(file, { finalize: busy, status: () => jsonResponse(500, { message: 'Internal error', status: 500 }) }).handler);
  const unknown = await callTool(unclear.module, 'upload_video', { video_url: VIDEO_URL }, unclear.ctx);
  assert.equal(unknown.payload.outcome, 'unknown');
  assert.equal(unknown.payload.check, 'get_video');
  assert.match(unknown.payload.error, /it is not known whether the change was made\. Call upload_video again with cursor \S+: it asks LinkedIn first/);
});

test('a video LinkedIn is still processing comes back as done, with get_video to wait on', async () => {
  const file = videoFile(9 * MIB);
  let advance;
  const li = videoLinkedIn(file, { status: () => { advance(41_000); return 'PROCESSING'; } });
  const { module, context } = loadModuleFor(import.meta.url);
  advance = controlClock(context);
  const fetch = fakeFetch(li.handler);
  const { ctx } = makeContext({ credentials, fetch });
  const { payload } = await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.equal(payload.done, true, payload.error);
  assert.equal(payload.status, 'PROCESSING');
  assert.match(payload.next, /call get_video until status is AVAILABLE/);
  assert.equal(li.asked.length, 1, 'no more questions once the call\'s time is up');
});

test('get_video gives the status, owner, length and shape, and a failed video\'s reason', async () => {
  const { module, fetch, ctx } = setup(videoLinkedIn(videoFile(100_000)).handler);
  const { payload, isError } = await callTool(module, 'get_video', { video_id: VIDEO }, ctx);
  assert.equal(isError, false, payload.error);
  assert.equal(fetch.calls[0].url, `https://api.linkedin.com${VIDEO_PATH}`);
  assert.deepEqual(payload, {
    id: VIDEO,
    status: 'AVAILABLE',
    owner: `urn:li:organization:${ORG}`,
    duration_seconds: 42.5,
    aspect_ratio: '9:16',
    next: 'Ready: publish it with create_post, video.id set to this id.',
  });

  const failed = setup(linkedin({ [`GET https://api.linkedin.com${VIDEO_PATH}`]: () => jsonResponse(200, { ...videoResource, status: 'PROCESSING_FAILED', processingFailureReason: 'Video is too short' }) }));
  const broken = await callTool(failed.module, 'get_video', { video_id: VIDEO }, failed.ctx);
  assert.equal(broken.payload.failure_reason, 'Video is too short');
  assert.match(broken.payload.next, /could not process the video/);
});

test('create_post posts a processed video of its own author, and refuses one still processing or uploaded for another author', async () => {
  const { module, fetch, ctx } = setup(videoLinkedIn(videoFile(100_000)).handler);
  const { payload, isError } = await callTool(module, 'create_post', { text: 'Our new model in 60 seconds', video: { id: VIDEO, title: 'Launch film' } }, ctx);
  assert.equal(isError, false, payload.error);
  assert.deepEqual(steps(fetch), [`GET ${VIDEO_PATH}`, 'POST /rest/posts']);
  assert.deepEqual(fetch.calls[1].json.content, { media: { id: VIDEO, title: 'Launch film' } });
  assert.equal(payload.content, 'video');
  assert.equal(payload.id, POST_URN);

  const processing = setup(videoLinkedIn(videoFile(100_000), { status: () => 'PROCESSING' }).handler);
  const early = await callTool(processing.module, 'create_post', { text: 'x', video: { id: VIDEO } }, processing.ctx);
  assert.match(early.payload.error, /LinkedIn is still processing the video \(PROCESSING\): call get_video until status is AVAILABLE, usually a minute or two, then post\. Nothing was posted\./);

  const waiting = setup(videoLinkedIn(videoFile(100_000), { status: () => 'WAITING_UPLOAD' }).handler);
  const unfinished = await callTool(waiting.module, 'create_post', { text: 'x', video: { id: VIDEO } }, waiting.ctx);
  assert.match(unfinished.payload.error, /upload is not finished: go on with upload_video and its cursor first/);

  const theirs = setup(videoLinkedIn(videoFile(100_000)).handler);
  const other = await callTool(theirs.module, 'create_post', { text: 'x', author: 'member', video: { id: VIDEO } }, theirs.ctx);
  assert.match(other.payload.error, new RegExp(`The video was uploaded for urn:li:organization:${ORG}, and only that author can post it`));
  for (const run of [processing, waiting, theirs]) assert.equal(run.fetch.calls.some((call) => call.path === '/rest/posts'), false, 'nothing was posted');
});

test('a member connection LinkedIn does not show its videos still uploads and posts them, and LinkedIn checks the video itself', async () => {
  const file = videoFile(9 * MIB);
  const hidden = () => jsonResponse(403, { message: 'Not enough permissions to access: videos.GET.20261101', status: 403 });
  const member = { creds: { access_token: TOKEN } };
  const PERSON = 'urn:li:person:782bbtaQ';

  const li = videoLinkedIn(file, { status: hidden });
  const uploads = setup(li.handler, member);
  const { payload, isError } = await callTool(uploads.module, 'upload_video', { video_url: VIDEO_URL }, uploads.ctx);
  assert.equal(isError, false, payload.error);
  assert.equal(uploads.fetch.calls.find((call) => call.query.action === 'initializeUpload').json.initializeUploadRequest.owner, PERSON);
  assert.deepEqual(payload, {
    done: true,
    video_id: VIDEO,
    bytes: file.length,
    next: `LinkedIn does not show this connection its videos, so the processing cannot be followed here: in a minute or two, publish it with create_post, video.id set to ${VIDEO}. If LinkedIn answers that the video is not ready, wait a little and post again.`,
  });
  assert.equal(li.asked.length, 1, 'asked once, not again after the refusal');

  const posts = setup(videoLinkedIn(file, { status: hidden }).handler, member);
  const posted = await callTool(posts.module, 'create_post', { text: 'Our new model', video: { id: VIDEO, title: 'Launch film' } }, posts.ctx);
  assert.equal(posted.isError, false, posted.payload.error);
  assert.deepEqual(steps(posts.fetch), ['GET /v2/me', `GET ${VIDEO_PATH}`, 'POST /rest/posts']);
  assert.equal(posts.fetch.calls[2].json.author, PERSON);
  assert.deepEqual(posts.fetch.calls[2].json.content, { media: { id: VIDEO, title: 'Launch film' } });
  assert.equal(posted.payload.content, 'video');

  const early = setup(videoLinkedIn(file, {
    status: hidden,
    extra: { 'POST https://api.linkedin.com/rest/posts': () => jsonResponse(400, { message: 'Media asset is processing', status: 400 }) },
  }).handler, member);
  const refused = await callTool(early.module, 'create_post', { text: 'x', video: { id: VIDEO } }, early.ctx);
  assert.match(refused.payload.error, /^LinkedIn did not accept the post: its video may not be ready yet \(still processing: wait a minute and post again; or its upload not finished: finish it with upload_video\), or it was uploaded for another author \(HTTP 400\)\. LinkedIn said: "Media asset is processing"\. Nothing was changed\.$/);

  const unclear = videoLinkedIn(file, { status: hidden, finalize: () => jsonResponse(503, { message: 'Service unavailable', status: 503 }) });
  const finishing = setup(unclear.handler, member);
  const unknown = await callTool(finishing.module, 'upload_video', { video_url: VIDEO_URL }, finishing.ctx);
  assert.equal(unknown.payload.outcome, 'unknown');
  assert.match(unknown.payload.error, new RegExp(`LinkedIn does not show this connection its videos, so it cannot be asked: in a minute or two, publish the video with create_post, video\\.id set to ${VIDEO}\\. If LinkedIn answers that the video's upload is not finished, upload the video again without cursor\\.`));
  assert.equal(finishing.fetch.calls.filter((call) => call.query.action === 'finalizeUpload').length, 1, 'the finish went once');

  const lookup = setup(linkedin({ [`GET https://api.linkedin.com${VIDEO_PATH}`]: hidden }), member);
  const read = await callTool(lookup.module, 'get_video', { video_id: VIDEO }, lookup.ctx);
  assert.match(read.payload.error, /LinkedIn refused to show the video: it shows a connection only its own member's or Page's videos, and may show a member connection none/);
});

test('upload log lines carry no token, no address and no URL', async () => {
  const { module, ctx, logs } = setup(videoLinkedIn(videoFile(9 * MIB)).handler);
  await callTool(module, 'upload_video', { video_url: VIDEO_URL }, ctx);
  assert.ok(logs.length >= 9);
  for (const line of logs) {
    assert.doesNotMatch(line, new RegExp(TOKEN));
    assert.doesNotMatch(line, /media\.example|dms-uploads|sau=|ambry/);
    assert.match(line, /^linkedin upload_video (media )?(GET|POST|PUT) \d+ \d+ms$/);
  }
});
