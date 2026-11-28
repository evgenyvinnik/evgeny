const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'scripts', 'build.mjs');
const ENTRY_FILES = fs.readdirSync(path.join(ROOT, 'content', 'entries'))
  .filter((f) => f.endsWith('.md') && f !== 'README.md' && !f.startsWith('_'));

/* ---------------------------------------------------------------------------
   Visual suite for evgeny.fyi.

   The page's whole premise is that ten interfaces stay recognisable and
   stay in agreement with each other, which is exactly the kind of thing that
   silently rots. Two layers of coverage:

   - Invariants, asserted on the DOM. Cheap, readable failures, no baselines.
   - Screenshots, one per era plus the routes. Baselines live in
     tests/__screenshots__ and are reviewed by eye when they change.
--------------------------------------------------------------------------- */

/** Land on a year and wait for the page to settle there. */
async function gotoYear(page, year) {
  const res = await page.evaluate((y) => window.BOOT.gotoYear(y), year);
  await page.waitForTimeout(700);              // let the cross-fades finish
  return res;
}

async function open(page) {
  await page.goto('/index.html');
  await page.waitForFunction(() => window.BOOT && window.BOOT.laidOut && window.BOOT.wallpapersSettled,
    null, { timeout: 15_000 });
  await page.waitForTimeout(200);
}

/** The middle of an era, where its own content and wallpaper both dominate. */
const midOf = (e) => Math.floor((e.from + e.to) / 2) + 0.5;

const ERAS = [
  { id: 'mono',   from: 1986, to: 1990 },
  { id: 'dos',    from: 1991, to: 1994 },
  { id: 'w95',    from: 1995, to: 1998 },
  { id: 'w98',    from: 1999, to: 2000 },
  { id: 'xp',     from: 2001, to: 2006 },
  { id: 'aero',   from: 2007, to: 2011 },
  { id: 'ubuntu', from: 2012, to: 2015 },
  { id: 'w10',    from: 2016, to: 2020 },
  { id: 'macos',  from: 2021, to: 2024 },
  { id: 'glass',  from: 2025, to: 2026 },
];

test.describe('invariants', () => {
  test('the era table in the page matches the era table in the suite', async ({ page }) => {
    await open(page);
    const inPage = await page.evaluate(() =>
      window.BOOT.eras.map((e) => ({ id: e.id, from: e.from, to: e.to })));
    expect(inPage).toEqual(ERAS);
  });

  test('eras tile the whole span with no gap and no overlap', async ({ page }) => {
    await open(page);
    const eras = await page.evaluate(() => window.BOOT.eras);
    expect(eras[0].from).toBe(1986);
    expect(eras[eras.length - 1].to).toBe(2026);
    for (let i = 1; i < eras.length; i++) {
      expect(eras[i].from).toBe(eras[i - 1].to + 1);
    }
  });

  test('the wallpaper layers are stacked newest to oldest', async ({ page }) => {
    await open(page);
    const stacked = await page.evaluate(() =>
      [...document.querySelectorAll('#desktops .bd')].map((b) => b.dataset.era));
    expect(stacked).toEqual(ERAS.map((e) => e.id).reverse());
  });

  test('header year, wallpaper and window chrome agree in every era', async ({ page }) => {
    await open(page);
    for (const era of ERAS) {
      const state = await page.evaluate((y) => {
        window.BOOT.gotoYear(y);
        const focus = window.scrollY + window.innerHeight * 0.42;
        const chromes = [...document.querySelectorAll('.win')]
          .filter((w) => {
            const r = w.getBoundingClientRect();
            return focus >= r.top + window.scrollY && focus <= r.bottom + window.scrollY;
          })
          .map((w) => w.dataset.chrome);
        const lit = [...document.querySelectorAll('#desktops .bd')]
          .filter((b) => parseFloat(b.style.opacity || '0') > 0.5)
          .map((b) => b.dataset.era);
        return {
          era: document.documentElement.dataset.era,
          shown: Number(document.getElementById('yrOut').textContent),
          chromes,
          topWallpaper: lit[lit.length - 1],
        };
      }, midOf(era));

      expect(state.era, `data-era at ${midOf(era)}`).toBe(era.id);
      expect(state.shown, `header year at ${midOf(era)}`).toBeGreaterThanOrEqual(era.from);
      expect(state.shown, `header year at ${midOf(era)}`).toBeLessThanOrEqual(era.to);
      expect(state.topWallpaper, `wallpaper at ${midOf(era)}`).toBe(era.id);
      for (const c of state.chromes) {
        expect(c, `window chrome at ${midOf(era)}`).toBe(era.id);
      }
    }
  });

  test('the pixel-to-year map is monotonic and covers the document', async ({ page }) => {
    await open(page);
    expect(await page.evaluate(() => document.documentElement.scrollHeight))
      .toBeGreaterThan(3000);

    // walking down the page must never move forward in time. The height is
    // re-read each step because layout settles as fonts land.
    const seq = [];
    for (let i = 0; i <= 24; i++) {
      seq.push(await page.evaluate(async (frac) => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        window.scrollTo(0, Math.round(max * frac));
        // the readout is written on an animation frame, so wait for one
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return Number(document.getElementById('yrOut').textContent);
      }, i / 24));
    }
    for (let i = 1; i < seq.length; i++) {
      expect(seq[i], `year at step ${i} of the descent`).toBeLessThanOrEqual(seq[i - 1]);
    }
    expect(seq[0], 'the top of the page is the present').toBe(2026);
    expect(seq[seq.length - 1], 'the bottom of the page is 1986').toBe(1986);
  });

  test('nothing overflows sideways in any era', async ({ page }) => {
    await open(page);
    for (const era of ERAS) {
      await gotoYear(page, midOf(era));
      const over = await page.evaluate(() =>
        document.documentElement.scrollWidth - window.innerWidth);
      expect(over, `horizontal overflow in ${era.id}`).toBeLessThanOrEqual(1);
    }
  });

  test('every entry renders a titled window with a blurb', async ({ page }) => {
    await open(page);
    const audit = await page.evaluate(() => {
      const wins = [...document.querySelectorAll('.win:not(.hero):not(.coda)')];
      return {
        count: wins.length,
        missingTitle: wins.filter((w) => !w.querySelector('h3')?.textContent.trim()).length,
        missingBlurb: wins.filter((w) => !w.querySelector('.blurb')?.textContent.trim()).length,
        untagged: wins.filter((w) => !w.querySelector('.tags b')).length,
      };
    });
    expect(audit.count).toBeGreaterThanOrEqual(40);
    expect(audit.missingTitle).toBe(0);
    expect(audit.missingBlurb).toBe(0);
    expect(audit.untagged).toBe(0);
  });

  /* The bug this catches: anything inside a window that forgets to set a
     colour inherits --fg, which is tuned for chrome over the bare wallpaper.
     In the XP era that is white, and the address bar's field is also white. */
  test('no text inside a window is unreadable against its own background',
    async ({ page }) => {
    await open(page);
    const offenders = await page.evaluate(() => {
      const lum = (c) => {
        const [r, g, b] = c.map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const rgba = (str) => {
        const m = /rgba?\(([^)]+)\)/.exec(str || '');
        if (!m) return null;
        const p = m[1].split(',').map((n) => parseFloat(n));
        return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
      };
      const parse = (str) => { const c = rgba(str); return c && c[3] >= 0.6 ? c.slice(0, 3) : null; };
      const ratio = (a, b) => {
        const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
        return (x + 0.05) / (y + 0.05);
      };
      const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

      /* The effective background of a pane of glass is every translucent
         layer above it composited over whatever is behind. A gradient stops
         the walk and returns nothing to judge: a Luna caption is white on
         blue, and the solid colour underneath says nothing about that. */
      const bgOf = (el, wallpaper) => {
        const chain = [];
        for (let n = el; n; n = n.parentElement) {
          const st = getComputedStyle(n);
          if (/gradient/.test(st.backgroundImage)) return null;
          chain.push(rgba(st.backgroundColor));
          if (n === document.body) break;
        }
        // the wallpaper is a fixed full-bleed layer, not an ancestor
        let base = wallpaper;
        for (let i = chain.length - 1; i >= 0; i--) {
          const c = chain[i];
          if (!c || c[3] === 0) continue;
          base = [0, 1, 2].map((k) => c[k] * c[3] + base[k] * (1 - c[3]));
        }
        return base;
      };
      const swatch = Object.fromEntries(window.BOOT.eras.map((e) => [e.id, hex(e.sw)]));
      const bad = [];
      document.querySelectorAll('.win *').forEach((el) => {
        const own = [...el.childNodes].some((n) =>
          n.nodeType === 3 && n.textContent.trim().length > 1);
        if (!own) return;
        // an unfocused caption is dimmed on purpose, exactly as the real OS dimmed it
        if (el.closest('.win:not([data-active]) .bar, .win:not([data-active]) .tvtitle, ' +
          '.win:not([data-active]) .tvr, .win:not([data-active]) .tvclose, ' +
          '.win:not([data-active]) .tvpos')) return;
        const st = getComputedStyle(el);
        if (st.visibility === 'hidden' || st.display === 'none') return;
        if (!el.getClientRects().length) return;
        const era = el.closest('.win').dataset.chrome;
        const fg = parse(st.color), bg = bgOf(el, swatch[era] || [8, 8, 16]);
        if (!fg || !bg) return;
        const r = ratio(fg, bg);
        if (r < 2.5) {
          bad.push({
            era,
            where: el.className || el.tagName.toLowerCase(),
            text: el.textContent.trim().slice(0, 28),
            ratio: Math.round(r * 100) / 100,
          });
        }
      });
      // one row per distinct era + place, so the report stays readable
      const seen = new Set();
      return bad.filter((o) => {
        const k = o.era + '/' + o.where;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    });
    expect(offenders, 'text that cannot be read on its own background').toEqual([]);
  });

  /* A desktop has one focused window. Every era draws the rest inactive, so
     if focus drifts from the reading line the page misreports what you are
     looking at in all nine interfaces at once. */
  test('exactly one window is focused, and nothing is nearer the reading line',
    async ({ page }) => {
    await open(page);
    for (const era of ERAS) {
      const s = await page.evaluate((y) => {
        window.BOOT.gotoYear(y);
        const focus = window.scrollY + window.innerHeight * 0.42;
        const gap = (w) => {
          const r = w.getBoundingClientRect();
          return Math.max(0, r.top + window.scrollY - focus, focus - (r.bottom + window.scrollY));
        };
        const act = [...document.querySelectorAll('.win[data-active]')];
        const d = act.length ? gap(act[0]) : Infinity;
        const nearer = [...document.querySelectorAll('.win')]
          .filter((w) => w !== act[0] && w.getClientRects().length && gap(w) < d).length;
        return { count: act.length, nearer, chrome: act[0] && act[0].dataset.chrome };
      }, midOf(era));
      expect(s.count, `focused windows in ${era.id}`).toBe(1);
      expect(s.nearer, `windows nearer the line than the focused one in ${era.id}`).toBe(0);
      expect(s.chrome, `focused window era at ${midOf(era)}`).toBe(era.id);
    }
  });

  test('Tahoe glasses the navigation layer, not the content', async ({ page }) => {
    await open(page);
    /* The redesign's whole claim: the window is a white page and the glass is
       reserved for what floats over it. A second backdrop-filter on an inset
       ring cannot refract anything, because an element that has one is itself
       a backdrop root, so this asserts the single frosted pass instead. */
    const glass = await page.evaluate(() => {
      // the hero is a Tahoe window without a sidebar, so ask an entry window
      const win = document.querySelector('.win[data-chrome="glass"]:not(.hero)');
      const px = (s) => { const m = /blur\(([\d.]+)px\)/.exec(s || ''); return m ? +m[1] : null; };
      const cs = (el) => el && getComputedStyle(el);
      return {
        sidebarBlur: px(cs(win.querySelector('.side')).backdropFilter),
        contentBg: cs(win.querySelector('.tcol')).backgroundColor,
        frameBg: cs(win.querySelector('.frame')).backgroundColor,
      };
    });
    expect(glass.sidebarBlur, 'the sidebar is frosted').toBeGreaterThanOrEqual(20);
    expect(glass.contentBg, 'the content pane stays opaque white').toBe('rgb(255, 255, 255)');
    expect(glass.frameBg, 'the frame itself carries no material').toBe('rgba(0, 0, 0, 0)');
  });
});

/* Entries are Markdown files compiled at build time. These guard the contract
   an author relies on: every file shows up, and a broken file stops the build
   with a message that says what to fix instead of publishing a broken page. */
test.describe('content', () => {
  test('every Markdown entry becomes exactly one window', async ({ page }) => {
    await open(page);
    const rendered = await page.evaluate(() => ({
      slugs: JSON.parse(document.getElementById('entries-data').textContent).map((e) => e.slug),
      windows: document.querySelectorAll('.win[data-i]').length,
    }));
    expect(rendered.slugs.slice().sort()).toEqual(ENTRY_FILES.map((f) => f.replace(/\.md$/, '')).sort());
    expect(rendered.windows).toBe(ENTRY_FILES.length);
  });

  test('the committed entries pass the build check', () => {
    const run = spawnSync(process.execPath, [BUILD, '--check'], { encoding: 'utf8' });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  });

  test('a malformed entry stops the build and says what to fix', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entries-'));
    fs.writeFileSync(path.join(dir, '2018-06-broken.md'), [
      '---', 'title: [Project]', 'lane: sides', 'kind: project', 'start: 2018-13',
      'tags: react', 'colour: blue', '---', '',
    ].join('\n'));
    const run = spawnSync(process.execPath, [BUILD, '--check', '--content', dir], { encoding: 'utf8' });
    const out = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(out).toContain('2018-06-broken.md');
    for (const hint of [
      '"title" must be text. Text that starts with a square bracket needs quotes: title: "[Project]"',
      '"lane" must be one of life, education, work, side (got "sides")',
      '"start" month must be between 01 and 12',
      '"tags" must be a list',
      '"colour" is not a field',
      'at least one paragraph of text',
    ]) expect(out).toContain(hint);
  });
});

test.describe('window controls', () => {
  test('close hides the entry and the restore control brings it back', async ({ page }) => {
    await open(page);
    const before = await page.evaluate(() =>
      document.querySelectorAll('.win[data-i]:not([data-state])').length);

    const closed = await page.evaluate(() => window.BOOT.act(2003.5, 'close'));
    expect(closed.state).toBe('closed');
    expect(closed.h, 'a closed window occupies no height').toBe(0);
    expect(await page.evaluate(() => window.BOOT.hidden())).toBe(1);
    await expect(page.locator('#restore')).toBeVisible();
    await expect(page.locator('#restore')).toHaveText(/Restore 1 window/);

    await page.locator('#restore').click();
    await expect(page.locator('#restore')).toBeHidden();
    expect(await page.evaluate(() =>
      document.querySelectorAll('.win[data-i]:not([data-state])').length)).toBe(before);
  });

  test('minimise folds the window to its caption and keeps it operable', async ({ page }) => {
    await open(page);
    const tall = await page.evaluate(() => window.BOOT.act(1996.5, null));
    const folded = await page.evaluate(() => window.BOOT.act(1996.5, 'min'));
    expect(folded.state).toBe('min');
    expect(folded.h, 'folded is shorter than open').toBeLessThan(tall.h * 0.5);
    expect(folded.h, 'the caption survives').toBeGreaterThan(10);

    // the caption is the restore target, as it is in a real window manager
    const restored = await page.evaluate(() => {
      const w = document.querySelector('.win[data-state="min"]');
      w.querySelector('.bar').click();
      return { state: w.dataset.state || null, h: w.offsetHeight };
    });
    expect(restored.state).toBeNull();
    expect(restored.h).toBeGreaterThan(folded.h * 2);
  });

  test('maximise fills the viewport and scrolls its body', async ({ page }) => {
    await open(page);
    const maxed = await page.evaluate(() => {
      window.BOOT.act(2025.9, 'max');                 // an entry with a long body
      const w = document.querySelector('.win[data-state="max"]');
      const b = w.querySelector('.body');
      return {
        fills: w.getBoundingClientRect().height >= window.innerHeight - 1,
        fixed: getComputedStyle(w).position,
        overflow: getComputedStyle(b).overflowY,
        bodyCapped: getComputedStyle(b).maxHeight,
        covers: b.getBoundingClientRect().height > window.innerHeight * 0.4,
      };
    });
    expect(maxed.fixed).toBe('fixed');
    expect(maxed.fills, 'a maximised window fills the viewport').toBe(true);
    expect(maxed.overflow, 'the body is a scroll container').toBe('auto');
    expect(maxed.bodyCapped, 'the cap lifts when maximised').toBe('none');
    expect(maxed.covers, 'the body takes the space it was given').toBe(true);

    await page.keyboard.press('Escape');
    expect(await page.evaluate(() =>
      document.querySelectorAll('.win[data-state="max"]').length)).toBe(0);
  });

  test('long entries scroll inside their own window', async ({ page }) => {
    await open(page);
    const audit = await page.evaluate(() => {
      const longs = [...document.querySelectorAll('.win[data-long]')];
      return {
        count: longs.length,
        scrolling: longs.filter((w) => {
          const b = w.querySelector('.body');
          return b.scrollHeight > b.clientHeight + 4;
        }).length,
      };
    });
    /* The cap is claimed after layout rather than at build time, so the count
       follows the viewport: with the current entries three bodies outgrow it at
       desktop, iPad and iPad landscape, and six on the phones. What has to hold
       is that nothing claims the cap without overflowing it. */
    expect(audit.count, 'something exercises the cap').toBeGreaterThanOrEqual(1);
    expect(audit.scrolling, 'every long entry actually overflows its body').toBe(audit.count);
  });

  test('every caption button is focusable and named', async ({ page }) => {
    await open(page);
    const audit = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.win [data-act]')];
      const wins = [...document.querySelectorAll('.win')];
      return {
        windows: wins.length,
        count: btns.length,
        unnamed: btns.filter((b) => !b.getAttribute('aria-label')).length,
        unfocusable: btns.filter((b) => b.getAttribute('tabindex') !== '0').length,
        notButtons: btns.filter((b) => b.getAttribute('role') !== 'button').length,
        acts: [...new Set(btns.map((b) => b.dataset.act))].sort(),
        // every window, in every era, has to be closeable and zoomable
        noClose: wins.filter((w) => !w.querySelector('[data-act="close"]'))
          .map((w) => w.dataset.chrome),
        noMax: wins.filter((w) => !w.querySelector('[data-act="max"]'))
          .map((w) => w.dataset.chrome),
      };
    });
    expect(audit.count).toBeGreaterThanOrEqual(audit.windows * 2);
    expect(audit.unnamed).toBe(0);
    expect(audit.unfocusable).toBe(0);
    expect(audit.notButtons).toBe(0);
    expect(audit.acts).toEqual(['close', 'max', 'min']);
    expect(audit.noClose, 'eras whose close button does nothing').toEqual([]);
    expect(audit.noMax, 'eras whose maximise button does nothing').toEqual([]);
  });

  test('the keyboard operates the caption buttons', async ({ page }) => {
    await open(page);
    const state = await page.evaluate(() => {
      const btn = document.querySelector('.win[data-i] [data-act="min"]');
      const w = btn.closest('.win');
      btn.focus();
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return w.dataset.state || null;
    });
    expect(state).toBe('min');
  });
});

test.describe('screenshots', () => {
  test('the page at rest', async ({ page }) => {
    await open(page);
    await expect(page).toHaveScreenshot('top.png');
  });

  for (const era of ERAS) {
    test(`era · ${era.id} (${era.from}–${era.to})`, async ({ page }) => {
      await open(page);
      await gotoYear(page, midOf(era));
      await expect(page).toHaveScreenshot(`era-${era.id}.png`);
    });
  }

  test('the bottom of the descent', async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(700);
    await expect(page).toHaveScreenshot('bottom.png');
  });

  test('a minimised window', async ({ page }) => {
    await open(page);
    await gotoYear(page, 1996.5);
    await page.evaluate(() => window.BOOT.act(1996.5, 'min'));
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('state-minimised.png');
  });

  test('a maximised window', async ({ page }) => {
    await open(page);
    await gotoYear(page, 2003.5);
    await page.evaluate(() => window.BOOT.act(2003.5, 'max'));
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('state-maximised.png');
  });

  test('route · projects', async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.BOOT.goto('projects'));
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('projects.png');
  });

  test('route · links', async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.BOOT.goto('links'));
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('links.png');
  });
});

/* What a crawler or a link preview reads. These inspect the built document
   rather than the timeline's live DOM, so one viewport covers them. */
test.describe('sharing and search', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the head is the same at every size');
  });

  const head = (page) => page.evaluate(() => {
    const content = (sel) => document.head.querySelector(sel)?.getAttribute('content') ?? null;
    const pairs = (sel, key) => Object.fromEntries([...document.head.querySelectorAll(sel)]
      .map((n) => [n.getAttribute(key), n.getAttribute('content')]));
    return {
      lang: document.documentElement.lang,
      title: document.title,
      titleInHead: !!document.head.querySelector('title'),
      titleInBody: !!document.body.querySelector('title'),
      description: content('meta[name="description"]'),
      canonical: document.head.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null,
      og: pairs('meta[property^="og:"]', 'property'),
      tw: pairs('meta[name^="twitter:"]', 'name'),
    };
  });

  test('the head names the page, describes it and gives one address', async ({ page }) => {
    await open(page);
    const h = await head(page);
    expect(h.lang).toBe('en');
    expect(h.title).toBe("Evgeny Vinnik's personal site");
    expect(h.titleInHead, 'the title belongs in the head').toBe(true);
    expect(h.titleInBody, 'and only there').toBe(false);
    expect(h.description?.length, 'a description search results can show whole').toBeGreaterThanOrEqual(70);
    expect(h.description.length).toBeLessThanOrEqual(160);
    expect(h.description, 'no placeholder reaches a search result').not.toMatch(/\[/);
    expect(h.canonical).toMatch(/^https:\/\/[^\s]+\/$/);
  });

  test('a shared link unfurls into a large card', async ({ page, request }) => {
    await open(page);
    const h = await head(page);
    expect(h.og['og:title']).toBe(h.title);
    expect(h.og['og:description']).toBe(h.description);
    expect(h.og['og:url'], 'the card and the canonical address agree').toBe(h.canonical);
    expect(h.og['og:image']).toBe(h.canonical + 'og.png');
    expect(h.og['og:image:alt']?.length).toBeGreaterThan(20);
    expect(h.tw['twitter:card']).toBe('summary_large_image');
    expect(h.tw['twitter:image']).toBe(h.og['og:image']);

    // the card the tags promise exists, and is the size they claim
    const png = await (await request.get('/og.png')).body();
    expect(png.subarray(1, 4).toString(), 'a PNG').toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)])
      .toEqual([Number(h.og['og:image:width']), Number(h.og['og:image:height'])]);
    expect([Number(h.og['og:image:width']), Number(h.og['og:image:height'])]).toEqual([1200, 630]);
    for (const icon of ['/favicon.svg', '/apple-touch-icon.png']) {
      expect((await request.get(icon)).status(), icon).toBe(200);
    }
  });

  test('search engines get a person, a sitemap and a page that reads without script',
    async ({ page, request }) => {
    await open(page);
    const s = await page.evaluate(() => {
      const person = JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent);
      // with scripting on, a noscript block is raw markup, so parse it the way a crawler would
      const doc = new DOMParser().parseFromString(document.querySelector('noscript').textContent, 'text/html');
      return {
        person,
        h1: doc.querySelector('h1')?.textContent,
        links: doc.querySelectorAll('a[href^="https://"]').length,
        placeholders: /\[/.test(doc.body.textContent),
      };
    });
    expect(s.person['@type']).toBe('Person');
    expect(s.person.name).toBe('Evgeny Vinnik');
    expect(s.person.sameAs).toContain('https://github.com/evgenyvinnik');
    expect(s.h1).toBe('Evgeny Vinnik');
    expect(s.links, 'every project reachable by a crawler').toBeGreaterThanOrEqual(20);
    expect(s.placeholders, 'no placeholder in what a crawler reads').toBe(false);

    const robots = await (await request.get('/robots.txt')).text();
    expect(robots).toMatch(/^Sitemap: https:\/\/\S+sitemap\.xml$/m);
    const sitemap = await (await request.get('/sitemap.xml')).text();
    expect(sitemap).toContain('<loc>' + s.person.url + '</loc>');
  });

  test('the privacy policy has an address of its own and names the ad networks', async ({ page, request }) => {
    await page.goto('/privacy/');
    const h = await head(page);
    expect(h.lang).toBe('en');
    expect(h.title).toMatch(/^Privacy Policy/);
    expect(h.titleInHead, 'the title belongs in the head').toBe(true);
    expect(h.titleInBody, 'and only there').toBe(false);
    expect(h.description?.length).toBeGreaterThanOrEqual(70);
    expect(h.description.length).toBeLessThanOrEqual(160);
    expect(h.canonical).toMatch(/^https:\/\/\S+\/privacy\/$/);
    expect(h.og['og:url'], 'the card and the canonical address agree').toBe(h.canonical);

    const p = await page.evaluate(() => ({
      h1: document.querySelector('h1')?.textContent,
      effective: document.querySelector('.meta')?.textContent,
      hrefs: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')),
    }));
    expect(p.h1).toBe('Privacy Policy');
    expect(p.effective).toMatch(/^Effective \d{1,2} \w+ \d{4}$/);
    // the disclosures AdMob and Unity Ads expect, and a way to reach a person
    expect(p.hrefs).toContain('https://policies.google.com/technologies/partner-sites');
    expect(p.hrefs).toContain('https://policies.google.com/privacy');
    expect(p.hrefs).toContain('https://unity.com/legal/game-player-and-app-user-privacy-policy');
    expect(p.hrefs.some((u) => u.startsWith('mailto:'))).toBe(true);
    // the header stripe leads back to the timeline from one folder down
    expect(p.hrefs).toContain('../');

    // it covers the ad-supported apps, and sends families to the game's own policy first
    const game = page.getByRole('link', { name: 'Little Lantern Math privacy policy', exact: true });
    await expect(game).toBeVisible();
    await expect(game).toHaveAttribute('href', '../little-lantern-math/privacy.html');
    expect(await game.evaluate((a) => a.getBoundingClientRect().top < innerHeight), 'above the fold').toBe(true);
    expect((await request.get(await game.evaluate((a) => a.href))).status()).toBe(200);

    const sitemap = await (await request.get('/sitemap.xml')).text();
    expect(sitemap).toContain('<loc>' + h.canonical + '</loc>');
  });

  /* App Store Connect is given these two addresses for the game, and families
     open them on a phone. The policy is the one the game shows in Settings. */
  const LANTERN = [
    { path: '/little-lantern-math/privacy.html', h1: 'Privacy policy', other: 'support.html',
      headings: ['What the game remembers', 'Who can see your information',
        'How to erase your information', 'Privacy questions'] },
    { path: '/little-lantern-math/support.html', h1: 'Little Lantern Math support', other: 'privacy.html',
      headings: ['How do I start or resume a game?', 'Where can I find a hint?',
        'Can two people share one device?', 'Where is my progress?'] },
  ];
  for (const l of LANTERN) {
    test(`Little Lantern Math ${l.path.split('/').pop()} has its own address and links to its pair`,
      async ({ page, request }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const res = await page.goto(l.path);
      expect(res.status()).toBe(200);
      const h = await head(page);
      expect(h.lang).toBe('en');
      expect(h.title).toMatch(/· Little Lantern Math$/);
      expect(h.titleInHead).toBe(true);
      expect(h.description?.length).toBeGreaterThanOrEqual(70);
      expect(h.description.length).toBeLessThanOrEqual(160);
      expect(h.canonical).toBe('https://evgeny.fyi' + l.path);
      expect(h.og['og:url'], 'the card and the canonical address agree').toBe(h.canonical);

      const p = await page.evaluate(() => ({
        h1: document.querySelector('h1')?.textContent,
        h2: [...document.querySelectorAll('h2')].map((n) => n.textContent),
        text: document.body.textContent,
        mail: [...document.querySelectorAll('a[href^="mailto:"]')].map((a) => a.getAttribute('href')),
        wide: document.documentElement.scrollWidth > innerWidth,
      }));
      expect(p.h1).toBe(l.h1);
      expect(p.h2).toEqual(l.headings);
      expect(p.text).toContain('Little Lantern Math');
      expect(p.text).toContain('Evgeny Vinnik');
      expect(p.text, 'a game with no ads names no ad network').not.toMatch(/AdMob|Unity|Google/);
      expect(p.wide, 'nothing scrolls sideways on a phone').toBe(false);
      // every address on either page is the support mailbox
      expect(p.mail.every((m) => m === 'mailto:evgenyvinnik@gmail.com')).toBe(true);
      if (l.other === 'privacy.html') expect(p.mail).toEqual(['mailto:evgenyvinnik@gmail.com']);

      const pair = page.locator(`footer a[href="${l.other}"]`);
      await expect(pair).toContainText('Little Lantern Math');
      expect((await request.get(await pair.evaluate((a) => a.href))).status()).toBe(200);

      const sitemap = await (await request.get('/sitemap.xml')).text();
      expect(sitemap).toContain('<loc>' + h.canonical + '</loc>');
    });
  }

  test('the old Little Lantern Math address forwards to the policy', async ({ page, request }) => {
    await page.goto('/privacy/little-lantern-math/');
    await page.waitForURL('**/little-lantern-math/privacy.html');
    await expect(page.locator('h1')).toHaveText('Privacy policy');
    const sitemap = await (await request.get('/sitemap.xml')).text();
    expect(sitemap, 'only the new address is listed').not.toContain('/privacy/little-lantern-math/');
  });
});
