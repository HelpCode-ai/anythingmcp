import * as adapter from './youtube-channel.json';

/**
 * YouTube Channel adapter (Data API v3 + Analytics API v2, Google OAuth2).
 * The static part always runs. The live part only reads the signed-in channel:
 *
 *   RUN_YOUTUBE_CHANNEL_LIVE=1 YOUTUBE_ACCESS_TOKEN=... \
 *     npx jest src/adapters/intl/youtube-channel.live.spec.ts
 *
 * (An access token is quickest from the OAuth 2.0 Playground with the three
 * scopes of the adapter; it lasts an hour.)
 */
interface Tool {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: {
    properties: Record<string, { pattern?: string; enum?: string[]; default?: unknown }>;
    required?: string[];
  };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, any>;
    bodyEncoding?: string;
    headers?: Record<string, string>;
    exposeHeaders?: string[];
    timeoutMs?: number;
  };
}

const a = adapter as unknown as {
  instructions: string;
  description: string;
  requiredEnvVars: string[];
  probe: { tool: string };
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string> };
  tools: Tool[];
};

const tool = (name: string): Tool => {
  const t = a.tools.find((x) => x.name === `youtube_channel_${name}`);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

const UPLOAD = 'https://youtube.googleapis.com/upload/youtube/v3';

describe('youtube-channel adapter — static spec conformance', () => {
  it('signs in with Google and asks for a refresh token and the three scopes', () => {
    expect(a.connector.baseUrl).toBe('https://youtube.googleapis.com/youtube/v3');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.requiredEnvVars).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
    const url = new URL(a.connector.authConfig.authorizationUrl);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    // reports.query needs youtube.readonly next to the analytics scope.
    expect(a.connector.authConfig.scopes.split(' ')).toEqual([
      'https://www.googleapis.com/auth/youtube.force-ssl',
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/yt-analytics.readonly',
    ]);
  });

  it.each([
    ['get_my_channel', 'GET', '/channels'],
    ['search_my_videos', 'GET', '/search'],
    ['get_videos', 'GET', '/videos'],
    ['list_video_categories', 'GET', '/videoCategories'],
    ['update_video_details', 'PUT', '/videos'],
    ['update_video_status', 'PUT', '/videos'],
    ['start_video_upload', 'POST', 'https://www.googleapis.com/upload/youtube/v3/videos'],
    ['upload_video_file', 'PUT', 'https://www.googleapis.com/upload/youtube/v3/videos'],
    ['set_thumbnail', 'POST', `${UPLOAD}/thumbnails/set`],
    ['delete_video', 'DELETE', '/videos'],
    ['list_caption_tracks', 'GET', '/captions'],
    ['download_caption_track', 'GET', '/captions/{id}'],
    ['add_caption_track', 'POST', `${UPLOAD}/captions`],
    ['replace_caption_track', 'PUT', `${UPLOAD}/captions`],
    ['set_caption_draft_state', 'PUT', '/captions'],
    ['delete_caption_track', 'DELETE', '/captions'],
    ['list_comment_threads', 'GET', '/commentThreads'],
    ['list_comment_replies', 'GET', '/comments'],
    ['reply_to_comment', 'POST', '/comments'],
    ['post_comment', 'POST', '/commentThreads'],
    ['moderate_comments', 'POST', '/comments/setModerationStatus'],
    ['reject_comments', 'POST', '/comments/setModerationStatus'],
    ['delete_comment', 'DELETE', '/comments'],
    ['list_playlists', 'GET', '/playlists'],
    ['create_playlist', 'POST', '/playlists'],
    ['update_playlist', 'PUT', '/playlists'],
    ['delete_playlist', 'DELETE', '/playlists'],
    ['list_playlist_items', 'GET', '/playlistItems'],
    ['add_video_to_playlist', 'POST', '/playlistItems'],
    ['move_playlist_item', 'PUT', '/playlistItems'],
    ['remove_playlist_item', 'DELETE', '/playlistItems'],
    ['query_analytics', 'GET', 'https://youtubeanalytics.googleapis.com/v2/reports'],
  ])('youtube_channel_%s calls %s %s', (name, method, path) => {
    expect([tool(name).endpointMapping.method, tool(name).endpointMapping.path]).toEqual([method, path]);
    expect(a.instructions).toContain(`youtube_channel_${name}`);
  });

  it('has 32 tools and quotes that number', () => {
    expect(a.tools).toHaveLength(32);
    expect(a.description).toContain('32 tools');
    expect(a.instructions).toContain('32 tools');
  });

  it('installs every delete and the irreversible comment rejection switched off', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual(
      ['delete_video', 'delete_caption_track', 'delete_comment', 'delete_playlist', 'reject_comments', 'remove_playlist_item']
        .map((n) => `youtube_channel_${n}`)
        .sort(),
    );
    for (const t of a.tools.filter((x) => x.endpointMapping.method === 'DELETE')) expect(t.enabled).toBe(false);
  });

  // videos.update clears what the replaced part leaves out, so everything it
  // would clear has to be sent.
  it('requires every field that videos.update would clear or reset', () => {
    expect(tool('update_video_details').parameters.required).toEqual(['id', 'title', 'description', 'categoryId', 'tags']);
    expect(tool('update_video_details').endpointMapping.queryParams).toEqual({ part: 'snippet' });
    expect(tool('update_video_status').parameters.required).toEqual([
      'id', 'privacyStatus', 'embeddable', 'publicStatsViewable', 'license',
    ]);
    expect(tool('update_video_status').endpointMapping.queryParams).toEqual({ part: 'status' });
    expect(tool('update_playlist').parameters.required).toEqual(['id', 'title', 'description']);
    expect(tool('move_playlist_item').parameters.required).toContain('position');
  });

  it('uploads a video with the resumable protocol, never public by default', () => {
    const start = tool('start_video_upload');
    expect(start.parameters.required).toEqual(['title', 'privacyStatus']);
    expect(start.parameters.properties.privacyStatus.default).toBeUndefined();
    expect(start.endpointMapping.queryParams).toMatchObject({ uploadType: 'resumable', part: 'snippet,status' });
    expect(start.endpointMapping.exposeHeaders).toEqual(['location']);
    const send = tool('upload_video_file').endpointMapping;
    expect(send.bodyEncoding).toBe('binary');
    expect(send.bodyMapping).toEqual({ file: { __file: '$video_file' } });
    expect(send.queryParams).toMatchObject({ uploadType: 'resumable', upload_id: '$upload_id' });
    // Google wants the same media type in both steps.
    expect(send.headers?.['Content-Type']).toBe(start.endpointMapping.headers?.['X-Upload-Content-Type']);
  });

  it('sends the thumbnail as a raw image body', () => {
    const m = tool('set_thumbnail').endpointMapping;
    expect(m.bodyEncoding).toBe('binary');
    expect(m.bodyMapping).toEqual({ file: { __file: '$image_file' } });
    expect(m.queryParams).toEqual({ videoId: '$videoId', uploadType: 'media' });
  });

  it('sends captions as multipart/related with valid JSON metadata', () => {
    for (const name of ['add_caption_track', 'replace_caption_track']) {
      const t = tool(name);
      const boundary = /boundary=(\S+)$/.exec(t.endpointMapping.headers!['Content-Type'])![1];
      const raw = t.endpointMapping.bodyMapping!.__raw as string;
      const parts = raw.split(`--${boundary}`);
      expect(parts).toHaveLength(4);
      expect(parts[3]).toBe('--\r\n');
      const json = parts[1].split('\r\n\r\n')[1].replace('${isDraft}', 'false');
      expect(() => JSON.parse(json)).not.toThrow();
      expect(parts[2]).toContain('${content}');
      const content = new RegExp(t.parameters.properties.content.pattern!);
      expect(content.test('1\n00:00:00,000 --> 00:00:02,000\nHello')).toBe(true);
      expect(content.test(`x\n--${boundary}\n`)).toBe(false);
    }
    const name = new RegExp(tool('add_caption_track').parameters.properties.name.pattern!);
    expect(name.test('Italiano (corretto)')).toBe(true);
    expect(name.test('bad "quote"')).toBe(false);
  });

  it('keeps rejecting apart from the moderation that can be undone', () => {
    expect(tool('moderate_comments').parameters.properties.moderationStatus.enum).toEqual(['published', 'heldForReview']);
    expect(tool('reject_comments').endpointMapping.queryParams).toMatchObject({ moderationStatus: 'rejected' });
  });
});

const live = process.env.RUN_YOUTUBE_CHANNEL_LIVE ? describe : describe.skip;
live('youtube-channel adapter — live reads', () => {
  const headers = { Authorization: `Bearer ${process.env.YOUTUBE_ACCESS_TOKEN}` };

  it('reads the signed-in channel', async () => {
    const res = await fetch(`${a.connector.baseUrl}/channels?part=snippet,contentDetails&mine=true`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { contentDetails: { relatedPlaylists: { uploads: string } } }[] };
    expect(body.items[0].contentDetails.relatedPlaylists.uploads).toMatch(/^UU/);
  });
});
