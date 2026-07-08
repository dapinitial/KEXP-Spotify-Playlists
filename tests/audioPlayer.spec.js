import { test, expect } from '@playwright/test';

const API_PATTERN = 'https://api.kexp.org/v2/plays*';
const STREAM_PATTERN = 'https://kexp.streamguys1.com/**';

const playFixture = (overrides = {}) => ({
  results: [
    {
      artist: 'Mudhoney',
      song: 'Touch Me I\'m Sick',
      airdate: '2026-06-06T10:00:00-07:00',
      album: 'Superfuzz Bigmuff',
      release_date: '1988-10-01',
      thumbnail_uri: 'https://images.test/superfuzz.jpg',
      labels: ['Sub Pop'],
      comment: 'The song that started it all — Sub Pop single number one era.',
      is_local: true,
      is_live: false,
      is_request: false,
      show: 5234,
      ...overrides,
    },
  ],
});

// Replace the real stream + audio methods so tests never open a network stream.
const mockAudioElement = () => {
  const player = document.querySelector('audio-player');
  const audio = player.shadowRoot.querySelector('#audioPlayer');
  audio.load = () => {};
  audio.play = function () {
    Object.defineProperty(this, 'paused', { value: false, configurable: true });
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  };
  audio.pause = function () {
    Object.defineProperty(this, 'paused', { value: true, configurable: true });
    this.dispatchEvent(new Event('pause'));
  };
};

test.beforeEach(async ({ page }) => {
  // index.html ships wired to the PRODUCTION backend — wall it off so test
  // fixtures never sync into the real database. (Ask me how I know.)
  await page.route('https://jodgbwwnbrotuceanghk.supabase.co/**', (route) => route.abort());
  await page.route(STREAM_PATTERN, (route) => route.abort());
  await page.route(API_PATTERN, (route) =>
    route.fulfill({ json: playFixture() })
  );
  await page.route('https://api.kexp.org/v2/shows/**', (route) =>
    route.fulfill({
      json: { program_name: 'The Midday Show', host_names: ['Cheryl Waters'] },
    })
  );
  // Keep MusicBrainz hermetic — individual tests override with fixtures.
  await page.route('https://musicbrainz.org/ws/2/**', (route) =>
    route.fulfill({ json: { recordings: [] } })
  );
  await page.route('https://images.test/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
    })
  );
  await page.goto('/');
});

test('renders the player and now-playing info from the API', async ({ page }) => {
  const player = page.locator('audio-player');
  const button = player.locator('.playPauseButton');
  const marquee = player.locator('.marquee');

  await expect(button).toBeVisible();
  await expect(button).toHaveText(/PLAY/);
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(marquee).toHaveText(
    'Listening to: Mudhoney - Touch Me I\'m Sick on 90.3 FM Seattle'
  );
});

test('toggles playback state and UI on button click', async ({ page }) => {
  await page.evaluate(mockAudioElement);

  const player = page.locator('audio-player');
  const button = player.locator('.playPauseButton');
  const iconBars = player.locator('.iconBars');

  await button.click();
  await expect(button).toHaveText(/PAUSE/);
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(iconBars).toHaveClass(/animating/);
  expect(
    await page.evaluate(() => document.querySelector('audio-player').isPlaying)
  ).toBe(true);

  await button.click();
  await expect(button).toHaveText(/PLAY/);
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(iconBars).not.toHaveClass(/animating/);
  expect(
    await page.evaluate(() => document.querySelector('audio-player').isPlaying)
  ).toBe(false);
});

test('shows an error when the API fails but keeps the player usable', async ({ page }) => {
  await page.route(API_PATTERN, (route) =>
    route.fulfill({ status: 500, json: { error: 'Internal Server Error' } })
  );
  await page.reload();

  const player = page.locator('audio-player');
  await expect(player.locator('.errorMessage')).toBeVisible();
  await expect(player.locator('.errorMessage')).toHaveText('Now playing info unavailable.');
  // The stream is independent of the metadata API — the button must survive.
  await expect(player.locator('.playPauseButton')).toBeVisible();
});

test('clears the error once the API recovers', async ({ page }) => {
  // Fail every request until the test explicitly flips the API healthy —
  // robust against browsers issuing extra requests around reloads.
  let apiHealthy = false;
  await page.route(API_PATTERN, (route) => {
    if (!apiHealthy) {
      return route.fulfill({ status: 500, json: { error: 'oops' } });
    }
    return route.fulfill({ json: playFixture() });
  });
  await page.reload();

  const player = page.locator('audio-player');
  await expect(player.locator('.errorMessage')).toBeVisible();

  // Speed up polling, then let the API recover.
  await page.evaluate(() =>
    document.querySelector('audio-player').setAttribute('poll-interval', '200')
  );
  apiHealthy = true;

  await expect(player.locator('.errorMessage')).toBeHidden();
  await expect(player.locator('.marquee')).toContainText('Mudhoney');
});

test('dispatches track-changed when a new play arrives', async ({ page }) => {
  // Let the initial fetch settle first, so the only remaining track-changed
  // event is the one for the new track below.
  await expect(page.locator('audio-player .marquee')).toContainText('Mudhoney');

  // Serve a different track than the one loaded in beforeEach.
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({
        artist: 'Sleater-Kinney',
        song: 'Dig Me Out',
        airdate: '2026-06-06T10:05:00-07:00',
      }),
    })
  );

  const detail = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const player = document.querySelector('audio-player');
        player.addEventListener('track-changed', (e) => resolve(e.detail), { once: true });
        // Restarting the poll triggers an immediate refetch.
        player.setAttribute('poll-interval', '200');
      })
  );

  expect(detail.artist).toBe('Sleater-Kinney');
  expect(detail.song).toBe('Dig Me Out');
});

test('marquee scrolls only when the text overflows', async ({ page }) => {
  // Headless browsers force prefers-reduced-motion, which the component
  // correctly honors — emulate a user with no such preference.
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // No album art: give the marquee the full row so the wide viewport fits.
  await page.route(API_PATTERN, (route) =>
    route.fulfill({ json: playFixture({ thumbnail_uri: null }) })
  );
  await page.reload();

  const player = page.locator('audio-player');
  const marquee = player.locator('.marquee');

  const isAnimating = () =>
    marquee.evaluate((el) => el.getAnimations().some((a) => a.playState === 'running'));

  // Wide viewport: short text fits, no scrolling.
  await page.setViewportSize({ width: 1280, height: 400 });
  await expect(marquee).toHaveText(/Mudhoney/);
  await expect.poll(isAnimating).toBe(false);

  // Narrow viewport: text overflows, scrolling kicks in (after the resize debounce).
  await page.setViewportSize({ width: 240, height: 400 });
  await expect.poll(isAnimating).toBe(true);
});

test('respects the volume attribute', async ({ page }) => {
  await page.evaluate(mockAudioElement);
  await page.evaluate(() =>
    document.querySelector('audio-player').setAttribute('volume', '0.2')
  );

  await page.locator('audio-player .playPauseButton').click();

  const volume = await page.evaluate(
    () => document.querySelector('audio-player').shadowRoot.querySelector('#audioPlayer').volume
  );
  expect(volume).toBeCloseTo(0.2, 2);
});

test('disables liking during air breaks', async ({ page }) => {
  // KEXP airbreak plays have null artist/song — they must not be likeable.
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({ artist: null, song: null, play_type: 'airbreak' }),
    })
  );
  await page.reload();

  const player = page.locator('audio-player');
  await expect(player.locator('.marquee')).toContainText('Air break');
  await expect(player.locator('.likeButton')).toBeDisabled();
  // The whole action rail (heart + YouTube/Spotify links) steps aside —
  // there's no song to like or link to.
  await expect(player.locator('.actionRail')).toBeHidden();
});

test('skip mutes the stream until the track changes', async ({ page }) => {
  await page.evaluate(mockAudioElement);

  const player = page.locator('audio-player');
  const skip = player.locator('.skipButton');

  // Disabled until the stream is playing — skipping silence is meaningless.
  await expect(skip).toBeDisabled();
  await player.locator('.playPauseButton').click();
  await expect(skip).toBeEnabled();

  // Speed up polling so the post-skip cadence is test-fast.
  await page.evaluate(() =>
    document.querySelector('audio-player').setAttribute('poll-interval', '200')
  );

  await skip.click();
  await expect(skip).toHaveClass(/skipping/);
  await expect(player.locator('.marquee')).toContainText('Skipping');
  expect(
    await page.evaluate(
      () => document.querySelector('audio-player').shadowRoot.querySelector('#audioPlayer').muted
    )
  ).toBe(true);

  // Next song lands → sound comes back on its own.
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({ artist: 'Sleater-Kinney', song: 'Dig Me Out', airdate: '2026-06-06T10:03:00-07:00' }),
    })
  );
  await expect(player.locator('.marquee')).toContainText('Sleater-Kinney', { timeout: 10000 });
  await expect(skip).not.toHaveClass(/skipping/);
  expect(
    await page.evaluate(
      () => document.querySelector('audio-player').shadowRoot.querySelector('#audioPlayer').muted
    )
  ).toBe(false);
});

test('skip cancels on second click and on pause', async ({ page }) => {
  await page.evaluate(mockAudioElement);

  const player = page.locator('audio-player');
  const skip = player.locator('.skipButton');
  const button = player.locator('.playPauseButton');

  await button.click();
  await expect(skip).toBeEnabled();

  // Click twice: skip on, skip off — unmuted again.
  await skip.click();
  await expect(skip).toHaveClass(/skipping/);
  await skip.click();
  await expect(skip).not.toHaveClass(/skipping/);
  expect(
    await page.evaluate(
      () => document.querySelector('audio-player').shadowRoot.querySelector('#audioPlayer').muted
    )
  ).toBe(false);

  // Pausing mid-skip clears the skip — play again starts loud, not muted.
  await skip.click();
  await expect(skip).toHaveClass(/skipping/);
  await button.click();
  await expect(skip).toBeDisabled();
  await expect(skip).not.toHaveClass(/skipping/);
  expect(
    await page.evaluate(
      () => document.querySelector('audio-player').shadowRoot.querySelector('#audioPlayer').muted
    )
  ).toBe(false);
});

test('exports the playlist to Spotify through the PKCE round-trip', async ({ page }) => {
  // Spotify's consent screen: immediately bounce back with a code, echoing
  // the state and redirect_uri the player asked for.
  await page.route('https://accounts.spotify.com/authorize**', (route) => {
    const url = new URL(route.request().url());
    const redirect = url.searchParams.get('redirect_uri');
    const state = url.searchParams.get('state');
    // (WebKit's route.fulfill rejects 302s — a JS bounce works everywhere.)
    const back = `${redirect}?code=test-code&state=${encodeURIComponent(state)}`;
    return route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(back)})</script>`,
    });
  });
  await page.route('https://accounts.spotify.com/api/token', (route) =>
    route.fulfill({ json: { access_token: 'test-token', token_type: 'Bearer', expires_in: 3600 } })
  );
  await page.route('https://api.spotify.com/v1/me', (route) =>
    route.fulfill({ json: { id: 'david' } })
  );
  await page.route('https://api.spotify.com/v1/me/playlists**', (route) =>
    route.fulfill({ json: { items: [] } })
  );
  await page.route('https://api.spotify.com/v1/users/david/playlists', (route) =>
    route.fulfill({
      json: {
        id: 'pl1',
        name: 'KEXP Likes',
        owner: { id: 'david' },
        external_urls: { spotify: 'https://open.spotify.com/playlist/pl1' },
      },
    })
  );
  let posted = null;
  await page.route('https://api.spotify.com/v1/playlists/pl1/tracks**', (route) => {
    if (route.request().method() === 'POST') {
      posted = route.request().postDataJSON().uris;
      return route.fulfill({ json: { snapshot_id: 'snap' } });
    }
    return route.fulfill({ json: { items: [], next: null } });
  });
  // Mudhoney matches; the white-label obscurity doesn't (precise or loose).
  await page.route('https://api.spotify.com/v1/search**', (route) => {
    const q = new URL(route.request().url()).searchParams.get('q');
    const found = q.includes('Mudhoney');
    return route.fulfill({ json: { tracks: { items: found ? [{ uri: 'spotify:track:m1' }] : [] } } });
  });

  await page.addInitScript(() => {
    if (localStorage.getItem('kexp-player:seeded')) return;
    localStorage.setItem('kexp-player:seeded', '1');
    localStorage.setItem(
      'kexp-player:likes',
      JSON.stringify([
        ['Mudhoney|Touch Me I\'m Sick', { artist: 'Mudhoney', song: 'Touch Me I\'m Sick', likedAt: '2026-06-01T10:00:00Z' }],
        ['Obscurity|White Label Dub', { artist: 'Obscurity', song: 'White Label Dub', likedAt: '2026-06-02T10:00:00Z' }],
      ])
    );
  });
  // The mocked authorize endpoint echoes redirect_uri verbatim, so the whole
  // round-trip stays on this origin (real-URI registration is config, not
  // component behavior).
  await page.reload();

  const player = page.locator('audio-player');
  await player.locator('.playlistChip').click();
  await expect(player.locator('.spotifyExportButton')).toBeVisible();
  await player.locator('.spotifyExportButton').click();

  // Full round-trip: authorize → back with code → token → matched export.
  const status = player.locator('.spotifyExportStatus');
  await expect(status).toContainText('Added 1 of 2', { timeout: 15000 });
  await expect(status).toContainText('Not on Spotify (1): Obscurity — White Label Dub');
  await expect(status.locator('a')).toHaveAttribute(
    'href',
    'https://open.spotify.com/playlist/pl1'
  );
  expect(posted).toEqual(['spotify:track:m1']);
});

test('a surface without its own OAuth delegates export to the site with its device id', async ({ page }) => {
  // This is how the extension popup / menu bar behave: no spotify-client-id,
  // just a spotify-export-url pointing at the site (which owns the redirect).
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => {
      window.__opened.push(url);
      return null;
    };
    const player = document.querySelector('audio-player');
    // Extension surfaces have no client-id of their own — only a delegate URL.
    player.removeAttribute('spotify-client-id');
    player.setAttribute('spotify-export-url', 'https://davidpuerto.com/kexp/?export=spotify');
  });

  const player = page.locator('audio-player');
  await player.locator('.playlistChip').click();
  await expect(player.locator('.spotifyExportButton')).toBeVisible();
  await player.locator('.spotifyExportButton').click();

  const opened = await page.evaluate(() => window.__opened);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toContain('https://davidpuerto.com/kexp/?export=spotify');
  // Carries this device's id so the site adopts and exports THIS playlist.
  expect(opened[0]).toMatch(/&device=[0-9a-f-]{36}/);
});

test('opening the site with ?export=spotify adopts the device and starts the export', async ({ page }) => {
  const DEVICE = 'aaaaaaaa-1111-4222-8333-444455556666';
  // The delegated device's playlist lives in the cloud — serve it from the
  // page's default backend host (this route outranks the beforeEach abort).
  let playlistRequest = null;
  await page.route('https://jodgbwwnbrotuceanghk.supabase.co/rest/v1/rpc/device_playlist', (route) => {
    playlistRequest = route.request().postDataJSON();
    return route.fulfill({
      json: [
        {
          artist: 'La Luz',
          song: 'Call Me in the Day',
          airdate: '2026-06-05T18:00:00Z',
          liked_at: '2026-06-05T18:01:00Z',
        },
      ],
    });
  });
  let authorized = null;
  await page.route('https://accounts.spotify.com/authorize**', (route) => {
    authorized = route.request().url();
    return route.fulfill({ contentType: 'text/html', body: '<html></html>' });
  });

  await page.goto(`/?export=spotify&device=${DEVICE}`);

  // The delegated device's cloud playlist is fetched…
  await expect.poll(() => playlistRequest, { timeout: 8000 }).not.toBeNull();
  expect(playlistRequest.p_device).toBe(DEVICE);
  // …and the export kicks off (no token yet → Spotify consent redirect; the
  // flip to the playlist face isn't observable — the redirect follows it
  // within the same task, so the page is gone before a frame paints).
  await expect.poll(() => authorized, { timeout: 8000 }).not.toBeNull();
  expect(authorized).toContain('redirect_uri');
  // Let the consent navigation land before going back — driving away while
  // it's mid-commit races the browser and can shed the localStorage write.
  await page.waitForURL(/accounts\.spotify\.com/, { timeout: 8000 });
  // Back on the site (as after consent), the adopted device id has stuck.
  await page.goto('/');
  expect(await page.evaluate(() => localStorage.getItem('kexp-player:device-id'))).toBe(DEVICE);
});

test('spotify export with no hearts asks for hearts first', async ({ page }) => {
  const player = page.locator('audio-player');
  await player.locator('.playlistChip').click();
  await player.locator('.spotifyExportButton').click();
  await expect(player.locator('.spotifyExportStatus')).toContainText('heart some songs first');
});

test('the action rail links to the current song on YouTube and Spotify', async ({ page }) => {
  const player = page.locator('audio-player');
  await expect(player.locator('.actionRail')).toBeVisible();

  const query = encodeURIComponent("Mudhoney Touch Me I'm Sick");
  await expect(player.locator('.youtubeRailLink')).toHaveAttribute(
    'href',
    `https://www.youtube.com/results?search_query=${query}`
  );
  await expect(player.locator('.spotifyRailLink')).toHaveAttribute(
    'href',
    `https://open.spotify.com/search/${query}`
  );
  await expect(player.locator('.spotifyRailLink')).toHaveAttribute('target', '_blank');
});

test('liking a song never triggers playback', async ({ page }) => {
  await page.evaluate(mockAudioElement);

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');

  // Heart is disabled until the first track loads.
  await expect(like).toBeEnabled();
  await like.click();

  // Liked — but playback untouched.
  await expect(like).toHaveAttribute('aria-pressed', 'true');
  await expect(like).toHaveClass(/liked/);
  await expect(player.locator('.playPauseButton')).toHaveText(/PLAY/);
  expect(
    await page.evaluate(() => document.querySelector('audio-player').isPlaying)
  ).toBe(false);

  // Toggle off.
  await like.click();
  await expect(like).toHaveAttribute('aria-pressed', 'false');
  await expect(like).not.toHaveClass(/liked/);
});

test('likes persist across reload and build the playlist', async ({ page }) => {
  const like = page.locator('audio-player .likeButton');

  await expect(like).toBeEnabled();
  await like.click();
  await expect(like).toHaveAttribute('aria-pressed', 'true');

  await page.reload();

  // Same track is playing after reload — heart remembers.
  await expect(like).toBeEnabled();
  await expect(like).toHaveAttribute('aria-pressed', 'true');

  const playlist = await page.evaluate(() => document.querySelector('audio-player').playlist);
  expect(playlist).toHaveLength(1);
  expect(playlist[0].artist).toBe('Mudhoney');
  expect(playlist[0].song).toBe('Touch Me I\'m Sick');
});

test('dispatches like-changed with track and device details', async ({ page }) => {
  await expect(page.locator('audio-player .likeButton')).toBeEnabled();

  const detail = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const player = document.querySelector('audio-player');
        player.addEventListener('like-changed', (e) => resolve(e.detail), { once: true });
        player.shadowRoot.querySelector('.likeButton').click();
      })
  );

  expect(detail.liked).toBe(true);
  expect(detail.artist).toBe('Mudhoney');
  expect(detail.song).toBe('Touch Me I\'m Sick');
  expect(detail.playlistSize).toBe(1);
  expect(detail.deviceId).toMatch(/^[0-9a-f-]{36}$/);
});

test('playlist chip flips to the playlist and back', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');

  await expect(like).toBeEnabled();
  await like.click();

  // The chip reads as an action, and its label tracks what a click will do.
  await expect(player.locator('.chipLabel')).toHaveText('View playlist');

  await player.locator('.playlistChip').click();
  await expect(player.locator('.flipCard')).toHaveClass(/flipped/);
  await expect(player.locator('.cardBack')).toHaveJSProperty('inert', false);
  await expect(player.locator('.cardFront')).toHaveJSProperty('inert', true);
  await expect(player.locator('.playlist li')).toHaveText(/Mudhoney — Touch Me I'm Sick/);
  await expect(player.locator('.chipLabel')).toHaveText('Hide playlist');

  await player.locator('.flipBackButton').click();
  await expect(player.locator('.flipCard')).not.toHaveClass(/flipped/);
  await expect(player.locator('.cardFront')).toHaveJSProperty('inert', false);
  await expect(player.locator('.cardBack')).toHaveJSProperty('inert', true);

  // Let the card finish shrinking — the chip rides up with it.
  const settled = () =>
    page.waitForFunction(() => {
      const sr = document.querySelector('audio-player').shadowRoot;
      return [
        ...sr.querySelector('.flipCard').getAnimations(),
        ...sr.querySelector('.flipInner').getAnimations(),
      ].length === 0;
    });
  await settled();

  // The chip itself toggles: open, then close.
  await player.locator('.playlistChip').click();
  await expect(player.locator('.flipCard')).toHaveClass(/flipped/);
  await settled();
  await player.locator('.playlistChip').click();
  await expect(player.locator('.flipCard')).not.toHaveClass(/flipped/);
});

test('removing a song asks for confirmation first', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');

  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  const row = player.locator('.playlist li');
  await row.locator('.removeButton').click();
  await expect(row.locator('.rowConfirm')).toBeVisible();

  // Cancel keeps the song.
  await row.locator('.confirmNo').click();
  await expect(row.locator('.rowConfirm')).toBeHidden();
  await expect(player.locator('.playlist li')).toHaveCount(1);

  // Confirming removes it and unfills the heart.
  await row.locator('.removeButton').click();
  await row.locator('.confirmYes').click();
  await expect(player.locator('.playlist li')).toHaveCount(0);
  await expect(player.locator('.playlistEmpty')).toBeVisible();

  await player.locator('.flipBackButton').click();
  await expect(like).toHaveAttribute('aria-pressed', 'false');
});

test('emails the playlist to the entered address', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');

  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  // Block the mailto: navigation — otherwise the headless browser hands the
  // protocol to macOS and Mail.app pops open on every test run.
  await page.evaluate(() => {
    document
      .querySelector('audio-player')
      .shadowRoot.querySelector('.emailLink')
      .addEventListener('click', (e) => e.preventDefault());
  });

  await player.locator('.emailInput').fill('me@davidpuerto.com');
  await player.locator('.emailButton').click();

  const href = await player.locator('.emailLink').getAttribute('href');
  expect(href).toContain('mailto:me%40davidpuerto.com');
  expect(href).toContain(encodeURIComponent('Mudhoney — Touch Me I\'m Sick'));
  expect(href).toContain(encodeURIComponent('KEXP 90.3 FM Seattle'));
});

const BACKEND = 'https://backend.test';

const routeBackend = async (page, { playlist = [], count = 0, posts = [] } = {}) => {
  await page.route(`${BACKEND}/rest/v1/likes`, (route) => {
    posts.push(route.request().postDataJSON());
    route.fulfill({ status: 201, json: [] });
  });
  await page.route(`${BACKEND}/rest/v1/rpc/device_playlist`, (route) =>
    route.fulfill({ json: playlist })
  );
  await page.route(`${BACKEND}/rest/v1/rpc/song_like_count`, (route) =>
    route.fulfill({ json: count })
  );
  await page.route(`${BACKEND}/rest/v1/rpc/remove_like`, (route) => route.fulfill({ json: null }));
};

const attachBackend = (page) =>
  page.evaluate((backend) => {
    const player = document.querySelector('audio-player');
    player.setAttribute('backend-url', backend);
    player.setAttribute('backend-key', 'test-key');
  }, BACKEND);

test('shows the global like count and syncs likes to the backend', async ({ page }) => {
  const posts = [];
  await routeBackend(page, { count: 11, posts });
  await attachBackend(page);

  const player = page.locator('audio-player');
  const likeCount = player.locator('.likeCount');

  // Global count arrives from the backend.
  await expect(likeCount).toHaveText('11');

  // Liking bumps it optimistically and POSTs to the backend.
  await player.locator('.likeButton').click();
  await expect(likeCount).toHaveText('12');
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0].artist).toBe('Mudhoney');
  expect(posts[0].song).toBe('Touch Me I\'m Sick');
  expect(posts[0].device_id).toMatch(/^[0-9a-f-]{36}$/);
});

test('merges the device cloud playlist into local likes on startup', async ({ page }) => {
  await routeBackend(page, {
    playlist: [
      {
        artist: 'La Luz',
        song: 'Call Me in the Day',
        airdate: '2026-06-05T18:00:00Z',
        liked_at: '2026-06-05T18:01:00Z',
      },
    ],
  });
  await attachBackend(page);

  const player = page.locator('audio-player');

  // Cloud song lands in the chip count and the playlist.
  await expect(player.locator('.chipCount')).toHaveText('1');
  await player.locator('.playlistChip').click();
  await expect(player.locator('.playlist li')).toHaveText(/La Luz — Call Me in the Day/);
});

test('player works fine when the backend is unreachable', async ({ page }) => {
  await page.route(`${BACKEND}/**`, (route) => route.abort());
  await attachBackend(page);

  const player = page.locator('audio-player');
  await expect(player.locator('.marquee')).toContainText('Mudhoney');

  // Liking still works locally; count stays hidden at 0... then optimistic +1.
  await player.locator('.likeButton').click();
  await expect(player.locator('.likeButton')).toHaveAttribute('aria-pressed', 'true');
  await expect(player.locator('.errorMessage')).toBeHidden();
});

test('playlist rows link to a YouTube search for the song', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');

  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  const youtube = player.locator('.playlist li .youtubeLink');
  await expect(youtube).toHaveAttribute(
    'href',
    `https://www.youtube.com/results?search_query=${encodeURIComponent("Mudhoney Touch Me I'm Sick")}`
  );
  await expect(youtube).toHaveAttribute('target', '_blank');

  const spotify = player.locator('.playlist li .spotifyLink');
  await expect(spotify).toHaveAttribute(
    'href',
    `https://open.spotify.com/search/${encodeURIComponent("Mudhoney Touch Me I'm Sick")}`
  );
  await expect(spotify).toHaveAttribute('target', '_blank');
});

test('album art retries, then falls back to iTunes artwork when the archive fails', async ({ page }) => {
  // Cover Art Archive outage: this art 500s on every attempt.
  await page.route('https://images.test/broken.jpg*', (route) =>
    route.fulfill({ status: 500, body: '' })
  );
  await page.route('https://itunes.apple.com/search**', (route) =>
    route.fulfill({
      json: { results: [{ artworkUrl100: 'https://images.test/itunes-100x100.jpg' }] },
    })
  );
  await page.route(API_PATTERN, (route) =>
    route.fulfill({ json: playFixture({ thumbnail_uri: 'https://images.test/broken.jpg' }) })
  );
  await page.reload();

  // Original fails → one quiet retry fails → iTunes art lands (600×600 swap).
  const nowArt = page.locator('audio-player .nowArt');
  await expect(nowArt).toHaveAttribute('src', 'https://images.test/itunes-600x600.jpg', {
    timeout: 10000,
  });
  await expect(nowArt).toBeVisible();
});

test('album art shows the ♪ placeholder when every source fails', async ({ page }) => {
  await page.route('https://images.test/**', (route) => route.fulfill({ status: 500, body: '' }));
  await page.route('https://itunes.apple.com/search**', (route) =>
    route.fulfill({ json: { results: [] } })
  );
  await page.route(API_PATTERN, (route) =>
    route.fulfill({ json: playFixture({ thumbnail_uri: 'https://images.test/broken.jpg' }) })
  );
  await page.reload();

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  await expect(player.locator('.playlist li .albumArt')).toHaveText('♪', { timeout: 10000 });
  await expect(player.locator('.nowArt')).toBeHidden();
});

test('collab billings look up the primary artist on Wikipedia', async ({ page }) => {
  // "Jamie xx feat. Honey Dijon" has no article — the lookup should ask for
  // "Jamie xx" instead of 404ing on the full billing.
  let requested = null;
  await page.route('https://en.wikipedia.org/api/rest_v1/page/summary/**', (route) => {
    requested = decodeURIComponent(route.request().url().split('/summary/')[1]);
    return route.fulfill({
      json: {
        title: 'Jamie xx',
        extract: 'Jamie xx is an English producer.',
        thumbnail: null,
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Jamie_xx' } },
      },
    });
  });
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({ artist: 'Jamie xx feat. Honey Dijon', song: 'Baddy On The Floor' }),
    })
  );
  await page.reload();

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();
  await player.locator('.playlist li .artistLink').hover();

  await expect(player.locator('.hoverCard .hoverCardTitle')).toHaveText('Jamie xx');
  expect(requested).toBe('Jamie xx');
});

test('the track card picks up MusicBrainz studio credits', async ({ page }) => {
  await page.route('https://musicbrainz.org/ws/2/recording/**', (route) => {
    const url = route.request().url();
    if (url.includes('/recording/?query=')) {
      return route.fulfill({ json: { recordings: [{ id: 'rec-1' }] } });
    }
    return route.fulfill({
      json: {
        relations: [
          { type: 'producer', artist: { name: 'Jack Endino' } },
          { type: 'mix', artist: { name: 'Jack Endino' } },
        ],
      },
    });
  });

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();
  await player.locator('.playlist li .albumArt').hover();

  const meta = player.locator('.hoverCard .hoverCardMeta');
  // Base metadata is instant; credits land after the rate-limited lookups.
  await expect(meta).toContainText('From “Superfuzz Bigmuff”');
  await expect(meta).toContainText('Produced by Jack Endino · Mixed by Jack Endino', {
    timeout: 10000,
  });
});

test('the artist card layers Last.fm tags and similar artists over the bio', async ({ page }) => {
  await page.route('https://en.wikipedia.org/api/rest_v1/page/summary/**', (route) =>
    route.fulfill({
      json: {
        title: 'Mudhoney',
        extract: 'Mudhoney is an American rock band formed in Seattle in 1988.',
        thumbnail: null,
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Mudhoney' } },
      },
    })
  );
  // The enrich edge function lives on the (otherwise walled-off) backend.
  await page.route('https://jodgbwwnbrotuceanghk.supabase.co/functions/v1/enrich**', (route) =>
    route.fulfill({
      json: {
        listeners: 712345,
        tags: ['grunge', 'seattle'],
        similar: ['TAD', 'Green River', 'Screaming Trees', 'Melvins'],
        url: 'https://www.last.fm/music/Mudhoney',
      },
    })
  );

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();
  await player.locator('.playlist li .artistLink').hover();

  const card = player.locator('.hoverCard');
  await expect(card).toBeVisible();
  await expect(card.locator('.hoverCardExtract')).toContainText('formed in Seattle');
  await expect(card.locator('.hoverCardBadges .badge')).toHaveText(['GRUNGE', 'SEATTLE']);
  await expect(card.locator('.hoverCardMeta')).toContainText(
    '712.3K listeners · Similar: TAD, Green River, Screaming Trees'
  );
});

test('hovering an artist shows a Wikipedia card', async ({ page }) => {
  await page.route('https://en.wikipedia.org/api/rest_v1/page/summary/**', (route) =>
    route.fulfill({
      json: {
        title: 'Mudhoney',
        extract: 'Mudhoney is an American rock band formed in Seattle in 1988.',
        thumbnail: null,
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Mudhoney' } },
      },
    })
  );

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  await player.locator('.playlist li .artistLink').hover();

  const card = player.locator('.hoverCard');
  await expect(card).toBeVisible();
  await expect(card.locator('.hoverCardTitle')).toHaveText('Mudhoney');
  await expect(card.locator('.hoverCardExtract')).toContainText('formed in Seattle');
  await expect(card.locator('.hoverCardLink')).toHaveAttribute(
    'href',
    'https://en.wikipedia.org/wiki/Mudhoney'
  );

  // Card hides when the pointer leaves (after the grace delay).
  await player.locator('.playlistTitle').hover();
  await expect(card).toBeHidden();
});

test('artists without a Wikipedia page get a friendly fallback card', async ({ page }) => {
  await page.route('https://en.wikipedia.org/api/rest_v1/page/summary/**', (route) =>
    route.fulfill({ status: 404, json: { title: 'Not found' } })
  );

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  await player.locator('.playlist li .artistLink').hover();

  const card = player.locator('.hoverCard');
  await expect(card).toBeVisible();
  await expect(card.locator('.hoverCardTitle')).toHaveText('Mudhoney');
  await expect(card.locator('.hoverCardMeta')).toContainText('too underground');
});

test('pencil toggles the note editor closed, saving the note', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  const pencil = player.locator('.playlist li .noteButton');
  await pencil.click();
  await player.locator('.playlist li .noteInput').fill('toggle me');
  await pencil.click(); // toggle closed = save

  await expect(player.locator('.playlist li .noteInput')).toBeHidden();
  await expect(player.locator('.playlist li .noteText')).toHaveText('“toggle me”');
});

test('legacy likes without art get backfilled from KEXP play history', async ({ page }) => {
  // A like saved before we stored album art.
  await page.addInitScript(() => {
    localStorage.setItem(
      'kexp-player:likes',
      JSON.stringify([
        [
          'La Luz|Call Me in the Day',
          { artist: 'La Luz', song: 'Call Me in the Day', airdate: '2026-06-01T12:00:00Z', likedAt: '2026-06-01T12:01:00Z' },
        ],
      ])
    );
  });
  await page.route(API_PATTERN, (route) => {
    const url = route.request().url();
    if (url.includes('artist_exact=La')) {
      return route.fulfill({
        json: {
          results: [
            {
              artist: 'La Luz',
              song: 'Call Me in the Day',
              album: 'It\'s Alive',
              release_date: '2013-10-15',
              thumbnail_uri: 'https://images.test/itsalive.jpg',
              labels: ['Hardly Art'],
            },
          ],
        },
      });
    }
    return route.fulfill({ json: playFixture() });
  });
  await page.reload();

  const player = page.locator('audio-player');
  await player.locator('.playlistChip').click();

  const row = player.locator('.playlist li', { hasText: 'La Luz' });
  await expect(row.locator('.albumArt img')).toHaveAttribute(
    'src',
    'https://images.test/itsalive.jpg'
  );
});

test('album art opens a track card with album, year, label, and DJ notes', async ({ page }) => {
  await page.route('https://images.test/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') })
  );

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  // Row shows the album art thumbnail.
  await expect(player.locator('.playlist li .albumArt img')).toHaveAttribute(
    'src',
    'https://images.test/superfuzz.jpg'
  );

  await player.locator('.playlist li .albumArt').hover();

  const card = player.locator('.hoverCard');
  await expect(card).toBeVisible();
  await expect(card.locator('.hoverCardTitle')).toHaveText('Mudhoney — Touch Me I\'m Sick');
  await expect(card.locator('.hoverCardMeta')).toContainText('From “Superfuzz Bigmuff”');
  await expect(card.locator('.hoverCardMeta')).toContainText('released 1988');
  await expect(card.locator('.hoverCardMeta')).toContainText('on Sub Pop');
  await expect(card.locator('.hoverCardExtract')).toContainText('Sub Pop single number one');
  await expect(card.locator('.hoverCardBadges .badge')).toHaveText('SEATTLE LOCAL');
});

test('ellipsized playlist titles marquee on hover', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({
        artist: 'King Gizzard & The Lizard Wizard',
        song: 'The Dripping Tap (Extended Live Rehearsal Version)',
      }),
    })
  );
  await page.reload();
  await page.setViewportSize({ width: 420, height: 700 });

  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  const title = player.locator('.playlist li .trackTitle');
  const isScrolling = () =>
    title
      .locator('.trackScroll')
      .evaluate((el) => el.getAnimations().some((a) => a.playState === 'running'));

  await title.hover();
  await expect.poll(isScrolling).toBe(true);
  await expect(title).toHaveClass(/scrolling/);

  await player.locator('.playlistTitle').hover();
  await expect.poll(isScrolling).toBe(false);
});

test('personal notes: add, persist, and ride along in the email', async ({ page }) => {
  const player = page.locator('audio-player');
  const like = player.locator('.likeButton');
  await expect(like).toBeEnabled();
  await like.click();
  await player.locator('.playlistChip').click();

  // Add a note via the pencil.
  await player.locator('.playlist li .noteButton').click();
  await player.locator('.playlist li .noteInput').fill('Road trip to Tahoe, windows down');
  await player.locator('.playlist li .noteInput').press('Enter');
  await expect(player.locator('.playlist li .noteText')).toHaveText(
    '“Road trip to Tahoe, windows down”'
  );
  await expect(player.locator('.playlist li .noteButton')).toHaveClass(/hasNote/);

  // Survives a reload.
  await page.reload();
  await player.locator('.playlistChip').click();
  await expect(player.locator('.playlist li .noteText')).toContainText('Road trip to Tahoe');

  // And the email carries the whole story: meta, DJ notes, personal note.
  await page.evaluate(() => {
    document
      .querySelector('audio-player')
      .shadowRoot.querySelector('.emailLink')
      .addEventListener('click', (e) => e.preventDefault());
  });
  await player.locator('.emailInput').fill('me@davidpuerto.com');
  await player.locator('.emailButton').click();

  const href = await player.locator('.emailLink').getAttribute('href');
  const body = decodeURIComponent(href.split('&body=')[1]);
  expect(body).toContain('Mudhoney — Touch Me I\'m Sick (Superfuzz Bigmuff, 1988, Sub Pop)');
  expect(body).toContain('Seattle local');
  expect(body).toContain('DJ: The song that started it all');
  expect(body).toContain('Me: Road trip to Tahoe, windows down');
});

test('front face shows album art and the on-air show with host', async ({ page }) => {
  const player = page.locator('audio-player');

  await expect(player.locator('.nowArt')).toHaveAttribute(
    'src',
    'https://images.test/superfuzz.jpg'
  );
  await expect(player.locator('.showLine')).toHaveText('The Midday Show · Cheryl Waters');

  // Airbreaks have no art.
  await page.route(API_PATTERN, (route) =>
    route.fulfill({
      json: playFixture({ artist: null, song: null, thumbnail_uri: null, play_type: 'airbreak' }),
    })
  );
  await page.reload();
  await expect(player.locator('.marquee')).toContainText('Air break');
  await expect(player.locator('.nowArt')).toBeHidden();
});

test('playlist reorders via drag and persists', async ({ page }) => {
  await page.addInitScript(() => {
    // Init scripts re-run on EVERY navigation — seed only once, or the
    // final reload would wipe the positions this test just saved.
    if (localStorage.getItem('kexp-player:seeded')) return;
    localStorage.setItem('kexp-player:seeded', '1');
    localStorage.setItem(
      'kexp-player:likes',
      JSON.stringify([
        ['A|First Song', { artist: 'A', song: 'First Song', likedAt: '2026-06-01T10:00:00Z' }],
        ['B|Second Song', { artist: 'B', song: 'Second Song', likedAt: '2026-06-02T10:00:00Z' }],
        ['C|Third Song', { artist: 'C', song: 'Third Song', likedAt: '2026-06-03T10:00:00Z' }],
      ])
    );
  });
  await page.reload();

  const player = page.locator('audio-player');
  await player.locator('.playlistChip').click();

  // Let the 3D flip + expansion settle — dragging a mid-animation target
  // reads stale coordinates (WebKit is strict about this).
  await page.waitForFunction(() => {
    const sr = document.querySelector('audio-player').shadowRoot;
    const moving = [
      ...sr.querySelector('.flipCard').getAnimations(),
      ...sr.querySelector('.flipInner').getAnimations(),
    ];
    return moving.length === 0;
  });

  const titles = player.locator('.playlist li .trackTitle');
  await expect(titles).toHaveText([/First Song/, /Second Song/, /Third Song/]);

  // Drag "Third Song" up between First and Second.
  const thirdHandle = player.locator('.playlist li', { hasText: 'Third Song' }).locator('.dragHandle');
  const secondRow = player.locator('.playlist li', { hasText: 'Second Song' });
  const from = await thirdHandle.boundingBox();
  const to = await secondRow.boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 8 });
  await page.mouse.up();

  await expect(titles).toHaveText([/First Song/, /Third Song/, /Second Song/]);

  // Order survives a reload (positions persisted).
  await page.reload();
  await player.locator('.playlistChip').click();
  await expect(titles).toHaveText([/First Song/, /Third Song/, /Second Song/]);
});

test('clamps invalid volume values to a safe default', async ({ page }) => {
  const volumes = await page.evaluate(() => {
    const player = document.querySelector('audio-player');
    const readings = [];
    player.setAttribute('volume', 'not-a-number');
    readings.push(player.volume);
    player.setAttribute('volume', '5');
    readings.push(player.volume);
    player.setAttribute('volume', '-1');
    readings.push(player.volume);
    return readings;
  });

  expect(volumes[0]).toBe(0.5); // default
  expect(volumes[1]).toBe(1); // clamped high
  expect(volumes[2]).toBe(0); // clamped low
});
