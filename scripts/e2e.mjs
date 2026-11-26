import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startFixtureServer } from './fixture-server.mjs';

const root = path.resolve(import.meta.dirname, '..');
const artifacts = path.join(root, '.artifacts', 'latest');
const target = process.env.E2E_TARGET === 'edge' ? 'edge' : 'chrome';
const reportName = `${target}${process.env.E2E_FILTER ? '-filtered' : ''}-e2e-report.json`;
const extension = path.join(root, `.output/${target}-mv3`);
await fs.mkdir(artifacts, { recursive: true });
const screenshot = async (page, name) => {
  if (process.env.E2E_SCREENSHOTS === '1')
    await page.screenshot({ path: path.join(artifacts, `${target}-${name}.png`) });
};
const manifest = JSON.parse(await fs.readFile(path.join(extension, 'manifest.json'), 'utf8'));
assert.deepEqual(
  manifest.permissions.sort(),
  ['activeTab', 'scripting', 'sidePanel', 'storage'].sort(),
);
assert.equal(
  manifest.host_permissions,
  undefined,
  'Shipping extension must not have permanent host access',
);
assert.equal(manifest.content_scripts, undefined, 'Shipping extension must not run on every page');
// Test the shipping permissions. CDP triggers the real toolbar action and grants activeTab.
const fixturePort = target === 'edge' ? 4174 : 4173;
const fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
const server = await startFixtureServer(fixturePort);
const passed = [];
const errors = [];
let performanceReport;
const test = async (name, fn) => {
  if (process.env.E2E_FILTER && !new RegExp(process.env.E2E_FILTER).test(name)) return;
  await fn();
  passed.push(name);
  console.log(`PASS ${name}`);
};
let context;
try {
  context = await chromium.launchPersistentContext('', {
    channel: target === 'edge' ? 'msedge' : 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
    viewport: { width: 1100, height: 900 },
  });
  const browserCdp = await context.browser().newBrowserCDPSession();
  const { id: extensionId } = await browserCdp.send('Extensions.loadUnpacked', { path: extension });
  const page = await context.newPage();
  await page.goto(fixtureOrigin);
  const grantAction = async () => {
    const targets = await browserCdp.send('Target.getTargets', {
      filter: [{ type: 'tab', exclude: false }],
    });
    const tab = targets.targetInfos.find((item) => item.url === page.url());
    assert.ok(tab, 'Fixture tab target must exist');
    await browserCdp.send('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
  };
  await grantAction();
  let worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent('serviceworker', { timeout: 20000 }));
  const tabId = await worker.evaluate(
    async (origin) => (await chrome.tabs.query({ url: `${origin}/*` }))[0].id,
    fixtureOrigin,
  );
  const panel = await context.newPage();
  panel.on('pageerror', (error) => errors.push(error.message));
  await panel.setViewportSize({ width: 440, height: 900 });
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const activate = async (id = tabId) => {
    await worker.evaluate((id) => chrome.tabs.update(id, { active: true }), id);
  };
  await activate();
  const state = () =>
    worker.evaluate(
      async (id) => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`],
      tabId,
    );
  const waitState = async (predicate) => {
    for (let i = 0; i < 150; i++) {
      const current = await state();
      if (predicate(current)) return current;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const current = await state();
    throw new Error(
      `State wait timed out: ${JSON.stringify({ status: current?.status, error: current?.error, count: current?.result?.resources.length, progress: current?.progress?.resources.length, summary: current?.result?.summary })}`,
    );
  };
  const choose = async (selector) => {
    await panel.getByRole('button', { name: /^(选择网页模块|重新选择模块)$/ }).click();
    await waitState((value) => value?.status === 'selecting');
    await page.locator(selector).scrollIntoViewIfNeeded();
    const rect = await page.locator(selector).boundingBox();
    assert.ok(rect, `Missing fixture selector ${selector}`);
    const x = Math.max(2, rect.x + Math.min(5, rect.width / 2));
    const y = Math.max(2, rect.y + Math.min(5, rect.height / 2));
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
    await page
      .getByRole('region', { name: '范围选取工具条' })
      .getByRole('button', { name: '提取此区域', exact: true })
      .click();
    return waitState((value) => ['ready', 'empty', 'partial'].includes(value?.status));
  };

  await test('welcome and responsive layout', async () => {
    await panel.getByRole('button', { name: '选择网页模块', exact: true }).waitFor();
    await screenshot(panel, 'welcome');
    for (const width of [320, 440, 600]) {
      await panel.setViewportSize({ width, height: 900 });
      assert.equal(
        await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
    }
    await panel.setViewportSize({ width: 440, height: 900 });
  });
  await test('invalid saved preferences fall back to usable defaults', async () => {
    await worker.evaluate(() =>
      chrome.storage.local.set({
        'preferences:view': 'invalid',
        'preferences:thumbnailSize': 999,
        'preferences:onboardingCompleted': 'true',
      }),
    );
    await panel.reload();
    await activate();
    await panel.locator('.welcome').waitFor();
    await panel.getByRole('button', { name: '显示设置', exact: true }).click();
    assert.equal(await panel.getByLabel('默认视图', { exact: true }).inputValue(), 'grid');
    assert.equal(await panel.getByLabel('缩略图大小', { exact: true }).inputValue(), 'medium');
    await panel.keyboard.press('Escape');
    await worker.evaluate(() => chrome.storage.local.clear());
  });
  await test('selection, ancestor navigation, click interception, scope and dedup', async () => {
    await panel.getByRole('button', { name: '选择网页模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    const imageRect = await page.locator('#first-image').boundingBox();
    await page.mouse.move(imageRect.x + imageRect.width / 2, imageRect.y + imageRect.height / 2);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    const rect = await page.locator('#first-image').boundingBox();
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await screenshot(page, 'selection');
    assert.equal((await state()).status, 'selecting');
    await page.keyboard.press('Enter');
    const current = await waitState((value) => value?.status === 'ready');
    assert.equal(current.result.moduleSummary, 'section#module.grid');
    assert.equal(current.result.resources.length, 10);
    assert.equal(current.result.summary.referenceCount, 11);
    await panel.getByRole('heading', { name: '10 张图片', exact: true }).waitFor();
    assert.equal(await panel.locator('.results-heading p').count(), 0);
    assert.equal(
      current.result.resources.find((item) => item.url.endsWith('/green.svg')).referenceCount,
      2,
    );
    assert.ok(!current.result.resources.some((item) => item.url.includes('outside.svg')));
    assert.equal(await page.evaluate(() => window.pageClicks), 0);
    assert.equal(page.url(), `${fixtureOrigin}/`);
  });
  await test('background, pseudo, lazy candidates, hidden and currentSrc', async () => {
    const resources = (await state()).result.resources;
    for (const part of [
      'background.svg?color=a,b',
      'pseudo.svg',
      'wide.svg',
      'hidden.svg',
      'lazy.svg',
    ])
      assert.ok(
        resources.some((item) => item.url.includes(part)),
        part,
      );
    assert.ok(!resources.some((item) => item.url.endsWith('/small.svg')));
    assert.equal(
      resources.find((item) => item.url.endsWith('/lazy.svg')).sources[0].isCandidate,
      true,
    );
    assert.equal(
      resources.find((item) => item.url.endsWith('/hidden.svg')).sources[0].visible,
      false,
    );
    assert.equal(resources.filter((item) => item.url.includes('signed.svg')).length, 2);
  });
  await test('completed onboarding stays collapsed and shortcuts remain accessible', async () => {
    await panel.waitForFunction(
      async () =>
        (await chrome.storage.local.get('preferences:onboardingCompleted'))[
          'preferences:onboardingCompleted'
        ] === true,
    );
    const second = await context.newPage();
    await second.goto(`${fixtureOrigin}/preferences`);
    await second.bringToFront();
    const secondId = await worker.evaluate(
      async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id,
    );
    await activate(secondId);
    await panel.locator('.returning-intro').waitFor();
    assert.equal(await panel.locator('.welcome').count(), 0);
    await panel.getByRole('button', { name: '快捷键与说明', exact: true }).click();
    await panel.locator('.shortcut-list').waitFor();
    assert.ok((await panel.locator('.shortcut-list').innerText()).includes('Enter'));
    await panel.keyboard.press('Escape');
    assert.equal(
      await panel
        .getByRole('button', { name: '快捷键与说明', exact: true })
        .evaluate((node) => node === document.activeElement),
      true,
    );
    await worker.evaluate(() =>
      chrome.storage.local.set({ 'preferences:onboardingCompleted': false }),
    );
    await panel.getByRole('button', { name: '收起引导', exact: true }).click();
    await panel.locator('.returning-intro').waitFor();
    await panel.reload();
    await activate(secondId);
    await panel.locator('.returning-intro').waitFor();
    await screenshot(panel, 'returning');
    await activate();
    await second.close();
  });
  await test('gallery, failing preview, detail, zoom and navigation', async () => {
    await panel.locator('.image-card').first().waitFor();
    assert.equal(await panel.locator('.image-card').count(), 10);
    await panel.locator('.thumbnail img').first().waitFor();
    await screenshot(panel, 'gallery');
    await panel.setViewportSize({ width: 360, height: 863 });
    await panel
      .locator('.image-card')
      .first()
      .getByRole('button', { name: '详情', exact: true })
      .click();
    await panel.locator('.detail-preview img').waitFor();
    const frame = panel.locator('.detail-preview-frame');
    const previous = frame.getByRole('button', { name: '上一张', exact: true });
    const next = frame.getByRole('button', { name: '下一张', exact: true });
    const previewBounds = await frame.boundingBox();
    const previousBounds = await previous.boundingBox();
    const nextBounds = await next.boundingBox();
    assert.equal(previousBounds.x, previewBounds.x);
    assert.equal(nextBounds.x + nextBounds.width, previewBounds.x + previewBounds.width);
    assert.equal(previousBounds.y, nextBounds.y);
    for (const { width, height } of [previousBounds, nextBounds]) {
      assert.equal(width, 44);
      assert.equal(height, 44);
    }
    assert.equal(await previous.isDisabled(), true);
    assert.equal(
      await panel.getByText('← / → 切换图片 · Esc 返回列表', { exact: true }).count(),
      0,
    );
    await panel.getByRole('button', { name: '放大', exact: true }).click();
    assert.equal(await panel.locator('.zoom-value').innerText(), '125%');
    await next.click({ position: { x: 5, y: 22 } });
    await panel.getByRole('button', { name: '适应窗口', exact: true }).waitFor();
    await panel.locator('.detail-preview img').waitFor();
    assert.equal(await panel.locator('.detail-nav > span').innerText(), '2 / 10');
    await panel.mouse.move(0, 0);
    await screenshot(panel, 'detail');
    await previous.click({ position: { x: 39, y: 22 } });
    assert.equal(await panel.locator('.detail-nav > span').innerText(), '1 / 10');
    assert.equal(await previous.isDisabled(), true);
    await panel.getByRole('button', { name: '返回列表', exact: true }).click();
    await panel.setViewportSize({ width: 440, height: 900 });
    const failed = panel
      .locator('.image-card')
      .filter({ has: panel.locator('.card-name', { hasText: 'missing.png' }) });
    await failed.scrollIntoViewIfNeeded();
    await failed.getByText('暂时无法预览', { exact: true }).waitFor();
    await failed.getByRole('button', { name: '详情', exact: true }).click();
    await panel.getByRole('button', { name: '重试预览', exact: true }).click();
    await panel.getByRole('button', { name: '重试预览', exact: true }).waitFor();
    await panel.getByRole('button', { name: '重试预览', exact: true }).click();
    await panel.getByRole('button', { name: '重试预览', exact: true }).waitFor();
    await panel.getByRole('button', { name: '返回列表', exact: true }).click();
  });
  await test('compact results show two thumbnail rows at common sidebar sizes', async () => {
    assert.equal(await panel.locator('.intro').count(), 0);
    for (const width of [320, 360, 440]) {
      await panel.setViewportSize({ width, height: 720 });
      await panel.evaluate(() => document.querySelector('.app-main').scrollTo(0, 0));
      await panel.waitForFunction(
        () =>
          getComputedStyle(document.querySelector('.gallery')).gridTemplateColumns.split(' ')
            .length === 2,
      );
      const geometry = await panel.evaluate(() => {
        const bottom = document.querySelector('.app-main').getBoundingClientRect().bottom;
        return [...document.querySelectorAll('.thumbnail')]
          .slice(0, 4)
          .map((node) => ({ bottom: node.getBoundingClientRect().bottom, visibleBottom: bottom }));
      });
      assert.equal(geometry.length, 4);
      assert.ok(
        geometry.every((item) => item.bottom <= item.visibleBottom),
        `${width}px panel must show two complete thumbnail rows`,
      );
      assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width === 360) await screenshot(panel, 'compact-360');
    }
    assert.equal(await panel.locator('.scope-details').getAttribute('open'), null);
    await panel.setViewportSize({ width: 440, height: 900 });
  });
  await test('list view wraps URLs and keeps complete addresses selectable and copyable', async () => {
    await panel.getByRole('button', { name: '列表', exact: true }).click();
    await panel.locator('.list-view').waitFor();
    await panel.setViewportSize({ width: 320, height: 720 });
    const signed = panel
      .locator('.image-card')
      .filter({ has: panel.locator('.card-name', { hasText: 'signed.svg' }) })
      .first();
    const address = signed.getByRole('textbox', { name: 'signed.svg 完整地址', exact: true });
    const expected = `${fixtureOrigin}/assets/signed.svg?size=100&token=abc#one`;
    assert.equal(await address.inputValue(), expected);
    assert.equal(await address.getAttribute('title'), expected);
    assert.ok(
      await address.evaluate(
        (node) => node.scrollWidth === node.clientWidth && node.scrollHeight > node.clientHeight,
      ),
    );
    await address.focus();
    const selected = await address.evaluate((node) =>
      node.value.slice(node.selectionStart, node.selectionEnd),
    );
    assert.equal(selected, expected);
    await address.press('End');
    await panel.waitForFunction(
      () =>
        document.activeElement?.classList.contains('card-url') &&
        document.activeElement.scrollTop > 0,
    );
    await address.press('Tab');
    assert.equal(await address.evaluate((node) => node.scrollTop), 0);
    const copy = signed.getByRole('button', { name: '复制链接', exact: true });
    const copyBounds = await copy.boundingBox();
    const cardBounds = await signed.boundingBox();
    assert.ok(copyBounds.y + copyBounds.height <= cardBounds.y + cardBounds.height);
    const fontSizes = await panel
      .locator('.card-name, .card-meta, .card-actions button, .card-url')
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => node.getClientRects().length)
          .map((node) => parseFloat(getComputedStyle(node).fontSize)),
      );
    assert.ok(fontSizes.every((size) => size >= 12));
    assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await copy.blur();
    await screenshot(panel, 'list-320');
    await panel.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => (window.__copiedListUrl = text) },
      });
    });
    try {
      await copy.click();
      assert.equal(await panel.evaluate(() => window.__copiedListUrl), expected);
    } finally {
      await panel.evaluate(() => {
        delete navigator.clipboard;
        delete window.__copiedListUrl;
      });
    }
    await panel.setViewportSize({ width: 440, height: 900 });
    await panel.getByRole('button', { name: '网格', exact: true }).click();
    assert.equal(await panel.getByRole('textbox', { name: 'signed.svg 完整地址' }).count(), 0);
  });
  await test('detail prioritizes facts, keyboard navigation and focus restoration', async () => {
    await panel.locator('.thumbnail').first().click();
    assert.equal(await panel.locator('.technical-details').getAttribute('open'), null);
    const facts = await panel.locator('.detail-summary').boundingBox();
    const preview = await panel.locator('.detail-preview').boundingBox();
    assert.ok(facts.y + facts.height <= preview.y);
    const back = panel.getByRole('button', { name: '返回列表', exact: true });
    const previous = panel.getByRole('button', { name: '上一张', exact: true });
    const next = panel.getByRole('button', { name: '下一张', exact: true });
    const keyboardFeedback = panel.locator('.detail-preview-arrow[data-keyboard-active]');
    await panel.keyboard.press('ArrowRight');
    await panel.locator('.detail-preview-arrow.next[data-keyboard-active]').waitFor();
    assert.ok(await back.evaluate((button) => document.activeElement === button));
    assert.ok((await panel.locator('.detail-nav').innerText()).includes('2 / 10'));

    await previous.focus();
    await panel.keyboard.press('ArrowLeft');
    await panel.locator('.detail-preview-arrow.previous[data-keyboard-active]').waitFor();
    assert.ok(await previous.isDisabled());
    assert.ok(await next.evaluate((button) => button.matches(':focus-visible')));
    await keyboardFeedback.waitFor({ state: 'detached' });
    await screenshot(panel, 'detail-keyboard-focus');
    await panel.keyboard.press('ArrowLeft');
    assert.equal(await keyboardFeedback.count(), 0);
    assert.ok((await panel.locator('.detail-nav').innerText()).includes('1 / 10'));
    await panel.keyboard.press('ArrowRight');

    await panel.locator('#image-url').focus();
    await panel.keyboard.press('ArrowLeft');
    assert.ok(
      (await panel.locator('.detail-nav').innerText()).includes('2 / 10'),
      'URL editing keys must not change images',
    );
    await panel.getByRole('button', { name: '扩大预览', exact: true }).click();
    assert.ok((await panel.locator('.detail-preview').boundingBox()).height > preview.height);
    await panel.keyboard.press('Escape');
    await panel.locator('.gallery').waitFor();
    assert.equal(
      await panel.evaluate(
        () => document.activeElement === document.querySelectorAll('.thumbnail')[1],
      ),
      true,
    );
  });
  await test('display preferences persist, synchronize and restore dialog focus', async () => {
    await panel.getByRole('button', { name: '显示设置', exact: true }).click();
    await panel.getByLabel('默认视图', { exact: true }).selectOption('list');
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('small');
    await panel.setViewportSize({ width: 320, height: 720 });
    assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(panel, 'preferences-320');
    await panel.getByRole('button', { name: '知道了', exact: true }).focus();
    await panel.keyboard.press('Tab');
    assert.equal(
      await panel
        .getByRole('button', { name: '关闭对话框', exact: true })
        .evaluate((node) => node === document.activeElement),
      true,
    );
    await panel.keyboard.press('Escape');
    assert.equal(
      await panel
        .getByRole('button', { name: '显示设置', exact: true })
        .evaluate((node) => node === document.activeElement),
      true,
    );
    await panel.waitForFunction(
      async () =>
        (await chrome.storage.local.get('preferences:thumbnailSize'))[
          'preferences:thumbnailSize'
        ] === 'small',
    );
    await panel.reload();
    await activate();
    await panel.locator('.list-view[data-thumbnail-size="small"]').waitFor();
    const peer = await context.newPage();
    peer.on('pageerror', (error) => errors.push(error.message));
    await peer.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await activate();
    await peer.locator('.list-view[data-thumbnail-size="small"]').waitFor();
    await peer.getByRole('button', { name: '显示设置', exact: true }).click();
    await peer.getByLabel('默认视图', { exact: true }).selectOption('grid');
    await peer.getByLabel('缩略图大小', { exact: true }).selectOption('large');
    await panel.locator('.grid-view[data-thumbnail-size="large"]').waitFor();
    await panel.waitForFunction(
      () =>
        getComputedStyle(document.querySelector('.gallery')).gridTemplateColumns.split(' ')
          .length === 1,
    );
    await peer.close();
    await activate();
    await panel.getByRole('button', { name: '显示设置', exact: true }).click();
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('medium');
    await panel.keyboard.press('Escape');
    await panel.setViewportSize({ width: 440, height: 900 });
  });
  await test('failed preference writes keep this session usable and show a retryable error', async () => {
    await panel.waitForFunction(
      async () =>
        (await chrome.storage.local.get('preferences:thumbnailSize'))[
          'preferences:thumbnailSize'
        ] === 'medium',
    );
    await panel.evaluate(() => {
      const original = chrome.storage.local.set;
      window.restorePreferenceStorage = () => {
        chrome.storage.local.set = original;
      };
      chrome.storage.local.set = async () => {
        throw new Error('Simulated storage rejection');
      };
    });
    await panel.getByRole('button', { name: '显示设置', exact: true }).click();
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('large');
    await panel.getByRole('alert').filter({ hasText: '未能保存' }).waitFor();
    await panel.locator('.grid-view[data-thumbnail-size="large"]').waitFor();
    await panel.evaluate(() => {
      window.restorePreferenceStorage();
      delete window.restorePreferenceStorage;
    });
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('small');
    await panel.waitForFunction(() => !document.querySelector('.preference-error'));
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('medium');
    await panel.keyboard.press('Escape');
  });
  await test('multi-select copies checked URLs in result order across views', async () => {
    const resources = (await state()).result.resources;
    await panel.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.copiedLinks = text;
          },
        },
      }),
    );
    await panel.getByRole('button', { name: '多选', exact: true }).click();
    assert.ok(await panel.getByRole('button', { name: '复制已选 0 条' }).isDisabled());
    const checks = panel.getByRole('checkbox');
    await checks.nth(3).click();
    await checks.nth(1).click();
    await checks.nth(0).click();
    await checks.nth(1).click();
    await screenshot(panel, 'multi-select');
    await panel.getByRole('button', { name: '列表', exact: true }).click();
    assert.ok(await checks.nth(3).isChecked());
    await panel.getByRole('button', { name: '复制已选 2 条' }).click();
    assert.equal(
      await panel.evaluate(() => window.copiedLinks),
      [resources[0].url, resources[3].url].join('\n'),
    );
    await panel.getByRole('button', { name: '退出多选' }).click();
    assert.equal(await checks.count(), 0);
    await panel.getByRole('button', { name: '网格', exact: true }).click();
    await panel.evaluate(() => {
      delete navigator.clipboard;
      delete window.copiedLinks;
    });
  });
  await test('manual clipboard fallback keeps every exact URL', async () => {
    await panel.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('Denied for test');
          },
        },
      }),
    );
    await panel.getByRole('button', { name: '复制全部', exact: true }).click();
    const text = await panel.getByRole('textbox', { name: '待复制的链接' }).inputValue();
    assert.deepEqual(
      text.split('\n'),
      (await state()).result.resources.map((item) => item.url),
    );
    await panel.getByRole('button', { name: '知道了', exact: true }).click();
    await panel.getByRole('button', { name: '多选', exact: true }).click();
    const signed = panel
      .locator('.image-card')
      .filter({ has: panel.locator('.card-name', { hasText: 'signed.svg' }) });
    await signed.last().getByRole('checkbox').click();
    await signed.first().getByRole('checkbox').click();
    await panel.getByRole('button', { name: '复制已选 2 条' }).click();
    assert.deepEqual(
      (await panel.getByRole('textbox', { name: '待复制的链接' }).inputValue()).split('\n'),
      (await state()).result.resources
        .filter((item) => item.displayName === 'signed.svg')
        .map((item) => item.url),
    );
    await panel.getByRole('button', { name: '知道了', exact: true }).click();
    await panel.getByRole('button', { name: '退出多选' }).click();
  });
  await test('cancel preserves completed results and releases webpage events', async () => {
    const taskId = (await state()).result.taskId;
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    await page.keyboard.press('Escape');
    const current = await waitState((value) => value?.status === 'ready');
    assert.equal(current.result.taskId, taskId);
    await page.locator('h1').click();
    assert.equal(await page.evaluate(() => window.pageClicks), 1);
  });
  await test('selection toolbar adjusts scope, extracts and cancels without webpage clicks', async () => {
    const clicks = await page.evaluate(() => window.pageClicks);
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    await page.locator('#first-image').scrollIntoViewIfNeeded();
    const rect = await page.locator('#first-image').boundingBox();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    const toolbar = page.getByRole('region', { name: '范围选取工具条' });
    await toolbar.getByText('图片区域', { exact: false }).waitFor();
    assert.equal(
      await toolbar.getByRole('button', { name: '提取此区域', exact: true }).isVisible(),
      false,
    );
    await screenshot(page, 'selection-preview');
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    assert.equal((await state()).status, 'selecting', 'Click must lock without scanning');
    await page.mouse.move(1050, 20);
    await page.mouse.click(1050, 20);
    assert.equal(await toolbar.locator('.description').textContent(), '图片区域');
    await toolbar.getByText('更多范围与元素信息').click();
    const hierarchy = toolbar.getByRole('navigation', { name: '选区层级' });
    await hierarchy.getByRole('button', { name: '图片列表区域', exact: true }).click();
    await hierarchy.getByRole('button', { name: '图片区域', exact: true }).click();
    assert.equal(await hierarchy.locator('[aria-current="true"]').textContent(), '图片区域');
    const expand = toolbar.getByRole('button', { name: /^扩大到/ });
    const lockedPosition = await toolbar.boundingBox();
    const parentPreview = page.locator('.expansion-box');
    await expand.hover();
    await parentPreview.waitFor();
    const outline = page.locator('.box:not(.expansion-box)');
    assert.equal(await toolbar.locator('.description').textContent(), '图片区域');
    assert.deepEqual(await outline.boundingBox(), await page.locator('#first-image').boundingBox());
    await toolbar.getByRole('button', { name: '提取此区域' }).hover();
    await parentPreview.waitFor({ state: 'hidden' });
    await expand.click();
    await toolbar.getByRole('button', { name: '缩小范围', exact: true }).click();
    await expand.click();
    assert.deepEqual(
      await toolbar.boundingBox(),
      lockedPosition,
      'Scope changes must keep toolbar anchored',
    );
    await page.evaluate(() => scrollBy(0, 120));
    await page.waitForFunction(() => scrollY >= 120);
    assert.deepEqual(
      await toolbar.boundingBox(),
      lockedPosition,
      'Scrolling must keep toolbar anchored',
    );
    await page.setViewportSize({ width: 320, height: 480 });
    await page.waitForFunction(() => {
      const toolbar = document
        .querySelector('[style*="2147483647"]')
        ?.shadowRoot?.querySelector('.label');
      const bounds = toolbar?.getBoundingClientRect();
      return (
        bounds &&
        bounds.left >= 8 &&
        bounds.right <= innerWidth - 8 &&
        bounds.bottom <= innerHeight - 8
      );
    });
    await screenshot(page, 'selection-narrow');
    await page.setViewportSize({ width: 1100, height: 900 });
    await toolbar.getByRole('button', { name: '重新选取', exact: true }).click();
    assert.equal(
      await toolbar.getByRole('button', { name: '提取此区域', exact: true }).isVisible(),
      false,
    );
    await page.locator('#first-image').scrollIntoViewIfNeeded();
    const newRect = await page.locator('#first-image').boundingBox();
    await page.mouse.move(newRect.x + newRect.width / 2, newRect.y + newRect.height / 2);
    await page.keyboard.press('Enter');
    await hierarchy.getByRole('button', { name: '内容卡片', exact: true }).click();
    await screenshot(page, 'selection-locked');
    await toolbar.getByRole('button', { name: '提取此区域', exact: true }).click();
    const current = await waitState((value) => value?.status === 'ready');
    assert.equal(current.result.moduleSummary, 'article#first');
    assert.equal(current.result.resources.length, 1);
    assert.equal(await page.evaluate(() => window.pageClicks), clicks);
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    await page.keyboard.press('Escape');
    assert.equal(
      (await waitState((value) => value?.status === 'ready')).result.taskId,
      current.result.taskId,
    );
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    await page.locator('#first-image').scrollIntoViewIfNeeded();
    const fullRect = await page.locator('#first-image').boundingBox();
    await page.mouse.move(fullRect.x + fullRect.width / 2, fullRect.y + fullRect.height / 2);
    for (let index = 0; index < 4; index++) await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const toolbar = document
        .querySelector('[style*="2147483647"]')
        ?.shadowRoot?.querySelector('.label');
      const bounds = toolbar?.getBoundingClientRect();
      return (
        bounds &&
        Math.abs(bounds.right - (innerWidth - 8)) < 1 &&
        Math.abs(bounds.bottom - (innerHeight - 8)) < 1
      );
    });
    await toolbar.getByRole('button', { name: '取消', exact: true }).click();
    await waitState((value) => value?.status === 'ready');
  });
  await test('selection recommends image modules, estimates sources and previews boundaries', async () => {
    const toolbar = page.getByRole('region', { name: '范围选取工具条' });
    const preview = async (selector) => {
      if ((await state())?.status === 'selecting') {
        await page.keyboard.press('Escape');
        await waitState((value) => value?.status !== 'selecting');
      }
      await panel.getByRole('button', { name: /^(选择网页模块|重新选择模块)$/ }).click();
      await waitState((value) => value?.status === 'selecting');
      await page.locator(selector).scrollIntoViewIfNeeded();
      const rect = await page.locator(selector).boundingBox();
      await page.mouse.move(
        rect.x + Math.min(10, rect.width / 2),
        rect.y + Math.min(10, rect.height / 2),
      );
    };
    await page
      .locator('#first h3')
      .evaluate((element) => (element.className = 'product-card__title'));
    await preview('#first h3');
    await toolbar.locator('.description').getByText('内容卡片', { exact: true }).waitFor();
    await toolbar.locator('.estimate').getByText('1 个图片元素（预估）', { exact: true }).waitFor();
    const imageRect = await page.locator('#first-image').boundingBox();
    await page.mouse.move(imageRect.x + imageRect.width / 2, imageRect.y + imageRect.height / 2);
    await toolbar.locator('.description').getByText('图片区域', { exact: true }).waitFor();
    const titleRect = await page.locator('#first h3').boundingBox();
    await page.mouse.move(titleRect.x + 10, titleRect.y + 10);
    await toolbar.locator('.description').getByText('内容卡片', { exact: true }).waitFor();
    await page.keyboard.press('Enter');
    const hierarchy = toolbar.getByRole('navigation', { name: '选区层级' });
    await toolbar.getByText('更多范围与元素信息').click();
    assert.equal(
      await hierarchy.locator('[aria-current="true"]').getAttribute('title'),
      'article#first',
    );
    await page.keyboard.press('ArrowDown');
    await toolbar
      .locator('.estimate')
      .getByText('未发现可提取的图片元素', { exact: true })
      .waitFor();
    assert.equal(
      await hierarchy.locator('[aria-current="true"]').getAttribute('title'),
      'h3.product-card__title',
    );
    await hierarchy.getByRole('button', { name: '内容卡片', exact: true }).click();
    await toolbar.locator('.estimate').getByText('1 个图片元素（预估）', { exact: true }).waitFor();
    await toolbar.getByRole('button', { name: '提取此区域' }).focus();
    await page.keyboard.press('Tab');
    const expand = toolbar.getByRole('button', { name: '扩大到图片列表区域' });
    assert.ok(await expand.evaluate((button) => button.matches(':focus-visible')));
    const outline = page.locator('.box:not(.expansion-box)');
    const previewBox = page.locator('.expansion-box');
    await previewBox.waitFor();
    assert.deepEqual(await outline.boundingBox(), await page.locator('#first').boundingBox());
    const expectedBounds = await page.locator('#module').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const x = Math.max(0, rect.left - 3);
      const y = Math.max(0, rect.top - 3);
      return {
        x,
        y,
        width: Math.min(innerWidth, rect.right + 3) - x,
        height: Math.min(innerHeight, rect.bottom + 3) - y,
      };
    });
    assert.deepEqual(await previewBox.boundingBox(), expectedBounds);
    await screenshot(page, 'selection-expand-preview');
    await page.keyboard.press('Enter');
    await toolbar.locator('.description').getByText('图片列表区域', { exact: true }).waitFor();
    await toolbar.getByRole('button', { name: '缩小范围' }).click();
    await toolbar.locator('.description').getByText('内容卡片', { exact: true }).waitFor();
    await screenshot(page, 'selection-recommended');
    await toolbar.getByRole('button', { name: '提取此区域', exact: true }).click();
    const result = await waitState((value) => value?.status === 'ready');
    assert.equal(result.result.moduleSummary, 'article#first');
    assert.equal(result.result.resources.length, 1);

    for (const selector of ['.background', '.pseudo', '#first-image']) {
      await preview(selector);
      await toolbar
        .locator('.estimate')
        .getByText('1 个图片元素（预估）', { exact: true })
        .waitFor();
      await page.keyboard.press('Enter');
      await toolbar.getByText('更多范围与元素信息').click();
      const expected = await page.locator(selector).evaluate((element) => element.localName);
      assert.ok(
        (await hierarchy.locator('[aria-current="true"]').getAttribute('title')).startsWith(
          expected,
        ),
      );
    }
    await preview('#module');
    await toolbar
      .locator('.estimate')
      .getByText('10 个图片元素（预估）', { exact: true })
      .waitFor();
    assert.equal(await toolbar.locator('.boundary').isVisible(), false);
    await preview('#lazy');
    await toolbar.locator('.estimate').getByText('3 个图片元素（预估）', { exact: true }).waitFor();
    await preview('#unsafe');
    await toolbar
      .locator('.estimate')
      .getByText('未发现可提取的图片元素', { exact: true })
      .waitFor();

    for (const [selector, boundary] of [
      ['#boundaries iframe', 'iframe'],
      ['#shadow-host', 'Shadow DOM'],
      ['#boundaries', 'iframe / Shadow DOM'],
    ]) {
      await preview(selector);
      if (selector === '#boundaries') await page.keyboard.press('ArrowUp');
      await toolbar
        .locator('.boundary')
        .getByText(`含 ${boundary}，内部图片暂不支持提取`, { exact: true })
        .waitFor();
      await toolbar
        .locator('.estimate')
        .getByText('未发现可提取的图片元素', { exact: true })
        .waitFor();
    }
    await page.keyboard.press('Enter');
    await screenshot(page, 'selection-boundary');

    await page.evaluate(() => {
      const section = document.createElement('section');
      section.id = 'estimate-large';
      section.style.cssText = 'padding:32px;margin-top:20px';
      section.innerHTML = '<span>·</span>'.repeat(2000);
      document.body.append(section);
    });
    await preview('#estimate-large');
    await toolbar
      .locator('.estimate')
      .getByText('尚未发现图片，预估未完成', { exact: true })
      .waitFor();
    assert.equal((await state()).status, 'selecting');
    await page.keyboard.press('Escape');
    await waitState((value) => value?.status === 'ready');
    await page.evaluate(() => document.querySelector('#estimate-large').remove());
    await page.locator('#first h3').evaluate((element) => element.removeAttribute('class'));
  });
  await test('restore survives panel reload and stale task messages cannot overwrite it', async () => {
    const previous = (await state()).result;
    const obsolete = (await choose('#empty')).result;
    await panel.reload();
    await activate();
    await panel.getByRole('button', { name: '恢复上次结果', exact: true }).click();
    const current = await waitState((value) => value?.result.taskId === previous.taskId);
    assert.deepEqual(current.result.resources, previous.resources);
    assert.equal(current.previousResult, undefined);
    assert.equal(current.stale, true);
    await worker.evaluate(
      async ({ tabId, obsolete }) => {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: async (result) =>
            chrome.runtime.sendMessage({
              type: 'SCAN_DONE',
              taskId: result.taskId,
              documentToken: result.documentToken,
              result: { ...result, resources: [] },
            }),
          args: [obsolete],
        });
      },
      { tabId, obsolete },
    );
    assert.equal((await state()).result.taskId, previous.taskId);
    await panel.locator('button[title="重新扫描当前模块"]:disabled').waitFor();
    assert.equal(await panel.getByText(/当前为保存的结果|已恢复上次结果/).count(), 0);
    await choose('#module');
  });
  await test('append keeps old URLs, deduplicates and can be undone', async () => {
    const original = (await choose('#module')).result;
    const collect = async (previous) => {
      await panel.getByRole('button', { name: '采集新图', exact: true }).first().click();
      const current = await waitState(
        (value) => value?.status === 'ready' && value.result.taskId !== previous.taskId,
      );
      return current.result;
    };
    const addImages = async (urls) =>
      page.evaluate((urls) => {
        const module = document.querySelector('#module');
        for (const url of urls) {
          const image = document.createElement('img');
          image.src = url;
          module.append(image);
        }
      }, urls);
    const signed = '/filter-size-32x32.svg?token=exact#version';
    await page.evaluate(() => {
      document.querySelector('#module').querySelector('img').remove();
    });
    await addImages([signed, signed]);
    const appended = await collect(original);
    assert.equal(appended.resources.length, original.resources.length + 1);
    assert.ok(
      original.resources.every((image) =>
        appended.resources.some((item) => item.url === image.url),
      ),
    );
    const summary = panel.locator('.append-summary');
    await summary.getByText(`本次新增 1 张，共 ${appended.resources.length} 张`).waitFor();
    await panel.getByRole('button', { name: '筛选与排序', exact: true }).click();
    const hideSmall = panel.getByLabel('隐藏小图', { exact: false });
    await hideSmall.check();
    await summary.getByRole('button', { name: '查看新增' }).click();
    const cards = panel.locator('.image-card');
    assert.deepEqual(await cards.evaluateAll((nodes) => nodes.map((n) => n.dataset.imageUrl)), [
      fixtureOrigin + signed,
    ]);
    assert.equal(await hideSmall.isChecked(), false);
    await cards.first().getByRole('button', { name: '详情', exact: true }).click();
    assert.equal(await panel.locator('#image-url').inputValue(), fixtureOrigin + signed);
    await panel.keyboard.press('Escape');
    await summary.getByRole('button', { name: '返回全部图片' }).click();
    assert.ok(await hideSmall.isChecked());
    await hideSmall.uncheck();
    await panel.getByRole('button', { name: '筛选与排序', exact: true }).click();

    const nextUrl = '/filter-size-32x32.svg?token=next#version';
    await addImages([nextUrl]);
    const second = await collect(appended);
    assert.equal(second.resources.length, appended.resources.length + 1);
    await summary.getByText(`本次新增 1 张，共 ${second.resources.length} 张`).waitFor();
    await summary.getByRole('button', { name: '查看新增' }).click();
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.first().getAttribute('data-image-url'), fixtureOrigin + nextUrl);
    const unchanged = await collect(second);
    assert.equal(unchanged.resources.length, second.resources.length);
    await summary.waitFor({ state: 'hidden' });
    assert.equal(await cards.count(), second.resources.length);
    await panel.getByRole('button', { name: '恢复上次结果', exact: true }).click();
    await waitState((value) => value?.result.taskId === appended.taskId);
    await summary.waitFor({ state: 'hidden' });
    await page.goto(fixtureOrigin);
    await choose('#module');
  });
  await test('empty state, parent/child adjustment, rescan and removed modules', async () => {
    const current = await choose('#empty');
    assert.equal(current.status, 'empty');
    await panel.getByRole('heading', { name: '0 张图片', exact: true }).waitFor();
    assert.equal(await panel.getByText('这个模块还没有发现图片').count(), 0);
    await panel
      .locator('.module-actions')
      .getByRole('button', { name: '扩大范围', exact: true })
      .click();
    await waitState((value) => value?.status === 'ready');
    await panel
      .locator('.module-actions')
      .getByRole('button', { name: '缩小范围', exact: true })
      .click();
    await waitState((value) => value?.status === 'empty');
    const emptyId = (await state()).result.taskId;
    const collectFromEmpty = panel
      .locator('.view-toolbar')
      .getByRole('button', { name: '采集新图', exact: true });
    await collectFromEmpty.click();
    await waitState((value) => value?.status === 'empty' && value.result.taskId !== emptyId);
    assert.equal(await panel.locator('.append-summary').count(), 0);
    await page.evaluate(
      () => (document.querySelector('#empty').innerHTML = '<img src="added.svg">'),
    );
    await collectFromEmpty.click();
    assert.equal(
      (await waitState((value) => value?.status === 'ready')).result.resources.length,
      1,
    );
    await panel.locator('.append-summary').getByText('本次新增 1 张，共 1 张').waitFor();
    await page.evaluate(() => document.querySelector('#empty').remove());
    await panel.getByRole('button', { name: '重新提取', exact: true }).click();
    await waitState((value) => value?.error?.includes('失效'));
    await panel.getByRole('alert').filter({ hasText: '原模块已失效' }).waitFor();
  });
  await test('unsupported resources and embedded boundaries', async () => {
    let current = await choose('#unsafe');
    assert.equal(current.status, 'empty');
    assert.equal(current.result.summary.skippedCount, 2);
    assert.ok(current.result.summary.warnings.some((item) => item.includes('Canvas')));
    await panel.getByRole('heading', { name: '0 张图片', exact: true }).waitFor();
    assert.equal(await panel.getByText(/跳过 2 处|Canvas 画布暂不支持/).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '换个区域', exact: true }).count(), 0);
    current = await choose('#boundaries');
    assert.equal(current.result.resources.length, 0);
    assert.ok(current.result.summary.warnings.some((item) => item.includes('iframe')));
  });
  await test('inline SVG is collected by default, previewed, and saved as a file', async () => {
    const current = await choose('#svg-module');
    assert.equal(current.status, 'ready');
    assert.equal(current.result.resources.length, 2);
    const [linked, svg] = current.result.resources;
    assert.equal(linked.url, fixtureOrigin + '/assets/wide.svg');
    assert.equal(svg.url, undefined);
    assert.equal(svg.displayName, '品牌插画.svg');
    assert.equal(svg.sources[0].type, 'inline-svg');
    assert.match(svg.svg, /fill: rgb\(19, 95, 67\)/);
    assert.match(svg.svg, /url\(&quot;#brand-gradient&quot;\)/);
    assert.doesNotMatch(svg.svg, /onload=/);
    assert.ok(current.result.summary.warnings.some((message) => message.includes('内联 SVG')));

    const card = panel.locator('.image-card').filter({ hasText: svg.displayName });
    await card.locator('.thumbnail img').waitFor();
    assert.equal(await panel.getByText('部分内联 SVG', { exact: false }).count(), 0);
    assert.equal(await card.locator('.thumbnail img').evaluate((img) => img.naturalWidth), 160);
    const pixels = await card.locator('.thumbnail img').evaluate(async (img) => {
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [[...ctx.getImageData(4, 4, 1, 1).data], [...ctx.getImageData(80, 40, 1, 1).data]];
    });
    assert.deepEqual(pixels[0], [19, 95, 67, 255]);
    assert.ok(pixels[1][0] > 0 && pixels[1][2] > 0);
    assert.equal(await card.getByRole('button', { name: '复制链接' }).count(), 0);
    await panel.evaluate(() => {
      window.copiedSvgFixture = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => (window.copiedSvgFixture = text) },
      });
    });
    await panel.getByRole('button', { name: '复制全部链接', exact: true }).click();
    assert.equal(await panel.evaluate(() => window.copiedSvgFixture), linked.url);
    await panel.evaluate(() => {
      delete navigator.clipboard;
      delete window.copiedSvgFixture;
    });
    await panel.getByRole('button', { name: '多选', exact: true }).click();
    assert.equal(await panel.getByRole('checkbox', { name: /品牌插画/ }).count(), 0);
    await panel.getByRole('button', { name: '多选', exact: true }).click();

    await card.getByRole('button', { name: '查看 品牌插画.svg 详情' }).click();
    const detail = panel.locator('.detail');
    await detail.locator('.detail-preview img').waitFor();
    assert.equal(await detail.getByRole('button', { name: '打开图片地址' }).count(), 0);
    const [download] = await Promise.all([
      panel.waitForEvent('download'),
      detail.getByRole('button', { name: '保存 SVG' }).click(),
    ]);
    assert.equal(download.suggestedFilename(), '品牌插画.svg');
    assert.equal(await fs.readFile(await download.path(), 'utf8'), svg.svg);
    await detail.getByRole('button', { name: '返回列表' }).click();
    await panel.reload();
    await activate();
    await card.getByRole('button', { name: '保存 SVG' }).waitFor();

    await page.locator('.svg-brand').evaluate((node) => node.after(node.cloneNode(true)));
    await panel.getByRole('button', { name: '采集新图', exact: true }).click();
    const appended = await waitState(
      (value) => value?.status === 'ready' && value.taskId !== current.taskId,
    );
    assert.equal(appended.result.resources.length, 2);
    assert.equal(appended.result.resources.find((image) => image.svg)?.referenceCount, 2);
    assert.equal(appended.addedFrom, undefined);

    const icon = await choose('#svg-module .svg-icon');
    assert.equal(icon.result.resources.length, 1);
    assert.equal(icon.result.resources[0].sources[0].naturalWidth, 24);
    await panel
      .getByRole('button', { name: icon.result.resources[0].displayName, exact: true })
      .waitFor();
    assert.equal(await panel.getByRole('button', { name: '多选', exact: true }).count(), 0);
    await screenshot(panel, 'inline-svg');
  });
  await test('navigation makes old results stale and invalidates selection', async () => {
    await choose('#module');
    await page.evaluate(() => history.pushState({}, '', '/changed'));
    await waitState((value) => value?.stale === true);
    await panel.locator('button[title="重新扫描当前模块"]:disabled').waitFor();
    assert.equal(await panel.getByText(/当前为保存的结果/).count(), 0);
    await page.goto(fixtureOrigin);
    await choose('#module');
  });
  await test('tab isolation and obsolete task messages', async () => {
    const original = await state();
    const second = await context.newPage();
    await second.goto(`${fixtureOrigin}/second`);
    await second.bringToFront();
    const secondId = await worker.evaluate(
      async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id,
    );
    await activate(secondId);
    await panel.getByRole('button', { name: '选择网页模块', exact: true }).waitFor();
    await panel.getByRole('button', { name: '选择网页模块', exact: true }).click();
    await panel.getByRole('alert').filter({ hasText: '工具栏' }).waitFor();
    await activate();
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).waitFor();
    assert.equal((await state()).result.taskId, original.result.taskId);
    await second.close();
  });
  await test('completed results survive service worker restart', async () => {
    const original = (await state()).result.taskId;
    const cdp = await context.newCDPSession(panel);
    const targets = (await cdp.send('Target.getTargets')).targetInfos;
    const target = targets.find(
      (item) => item.type === 'service_worker' && item.url.includes(extensionId),
    );
    await cdp.send('Target.closeTarget', { targetId: target.targetId });
    await panel.reload();
    worker =
      context.serviceWorkers().find((item) => item.url().includes(extensionId)) ??
      (await context.waitForEvent('serviceworker'));
    await activate();
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).waitFor();
    assert.equal((await state()).result.taskId, original);
    await cdp.detach();
  });
  await test('restricted pages fail without entering selection mode', async () => {
    await page.goto(target === 'edge' ? 'edge://settings' : 'chrome://settings');
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await panel
      .getByRole('alert')
      .filter({ hasText: /无法读取|不允许/ })
      .waitFor();
    assert.notEqual((await state()).status, 'selecting');
    await page.goto(fixtureOrigin);
    await grantAction();
  });
  await test('5000-element performance, twenty scans and cancellation', async () => {
    await page.goto(`${fixtureOrigin}/perf?nodes=5000&images=200`);
    const initial = await choose('#performance');
    assert.equal(initial.result.resources.length, 200);
    const durations = [initial.result.summary.durationMs];
    for (let i = 1; i < 20; i++) {
      const previous = (await state()).result.taskId;
      await panel.getByRole('button', { name: '重新提取', exact: true }).click();
      const current = await waitState(
        (value) => value?.status === 'ready' && value?.result.taskId !== previous,
      );
      durations.push(current.result.summary.durationMs);
    }
    const sorted = [...durations].sort((a, b) => a - b);
    performanceReport = {
      elements: 5001,
      uniqueImages: 200,
      samplesMs: durations,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
      initialMs: durations[0],
    };
    assert.ok(performanceReport.p95Ms <= 2000, `Scan p95 was ${performanceReport.p95Ms}ms`);
    const previous = (await state()).result.taskId;
    // Cancel at the command boundary; a fast scan may finish before a visual click can reach Cancel.
    await panel.evaluate(async (id) => {
      await chrome.runtime.sendMessage({
        type: 'COMMAND',
        tabId: id,
        command: 'RESCAN',
        requestId: crypto.randomUUID(),
      });
      await chrome.runtime.sendMessage({
        type: 'COMMAND',
        tabId: id,
        command: 'CANCEL',
        requestId: crypto.randomUUID(),
      });
    }, tabId);
    const current = await waitState((value) => !['scanning', 'selecting'].includes(value?.status));
    assert.equal(current.result.taskId, previous);
  });
  await test('node traversal stops at configured limit', async () => {
    await page.goto(`${fixtureOrigin}/perf?nodes=21000&images=2`);
    const current = await choose('#performance');
    assert.equal(current.status, 'partial');
    assert.equal(current.result.summary.visitedNodeCount, 20000);
    assert.ok(current.result.summary.partialReasons.some((item) => item.includes('元素')));
  });
  await test('resource limit and virtualized gallery', async () => {
    await page.goto(`${fixtureOrigin}/perf?nodes=1200&images=1100`);
    const current = await choose('#performance');
    assert.equal(current.status, 'partial');
    assert.equal(current.result.resources.length, 1000);
    assert.ok(current.result.summary.partialReasons.some((item) => item.includes('上限')));
    assert.ok((await panel.locator('.image-card').count()) < 100);
    await panel.getByRole('heading', { name: '1000 张图片', exact: true }).waitFor();
    assert.equal(await panel.getByText(/部分完成|达到 1000 张图片上限/).count(), 0);
    assert.equal(
      await panel.getByRole('button', { name: '重新选择模块', exact: true }).isEnabled(),
      true,
    );
  });
  await test('virtualized focus restoration remains navigable in grid and list', async () => {
    const resources = (await state()).result.resources;
    await panel.locator('.thumbnail').first().click();
    for (let i = 0; i < 40; i++) await panel.keyboard.press('ArrowRight');
    await panel.keyboard.press('Escape');
    await panel.waitForFunction(
      (url) => document.activeElement?.closest('.image-card')?.dataset.imageUrl === url,
      resources[40].url,
    );
    assert.ok(await panel.locator('.app-main').evaluate((node) => node.scrollTop > 0));
    const scroll = await panel.locator('.app-main').evaluate(async (node) => {
      node.scrollTop = 0;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return node.scrollTop;
    });
    assert.equal(scroll, 0, 'Restored focus must not trap subsequent scrolling');
    await panel.getByRole('button', { name: '列表', exact: true }).click();
    await panel.locator('.list-view').waitFor();
    await panel.locator('.app-main').evaluate((node) => (node.scrollTop = node.scrollHeight));
    await panel.locator('.thumbnail').last().click();
    await panel.keyboard.press('ArrowLeft');
    const selected = await panel.locator('#image-url').inputValue();
    await panel.keyboard.press('Escape');
    await panel.waitForFunction(
      (url) => document.activeElement?.closest('.image-card')?.dataset.imageUrl === url,
      selected,
    );
    assert.ok((await panel.locator('.image-card').count()) < 100);
    await panel.locator('.app-main').evaluate((node) => (node.scrollTop = 0));
    await panel.getByRole('button', { name: '网格', exact: true }).click();
  });
  await test('all thumbnail sizes keep virtualized grids and lists reachable', async () => {
    const lastUrl = (await state()).result.resources.at(-1).url;
    const heights = [];
    for (const view of ['grid', 'list'])
      for (const size of ['small', 'medium', 'large']) {
        await panel.getByRole('button', { name: '显示设置', exact: true }).click();
        await panel.getByLabel('默认视图', { exact: true }).selectOption(view);
        await panel.getByLabel('缩略图大小', { exact: true }).selectOption(size);
        await panel.keyboard.press('Escape');
        await panel.locator(`.${view}-view[data-thumbnail-size="${size}"]`).waitFor();
        if (view === 'grid')
          heights.push((await panel.locator('.thumbnail').first().boundingBox()).height);
        await panel.locator('.app-main').evaluate((node) => (node.scrollTop = node.scrollHeight));
        await panel.waitForFunction(
          (url) => document.querySelector('.image-card:last-child')?.dataset.imageUrl === url,
          lastUrl,
        );
        assert.ok((await panel.locator('.image-card').count()) < 100);
        assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await panel.locator('.thumbnail').last().click();
        assert.equal(await panel.locator('#image-url').inputValue(), lastUrl);
        await panel.keyboard.press('Escape');
        await panel.waitForFunction(
          (url) => document.activeElement?.closest('.image-card')?.dataset.imageUrl === url,
          lastUrl,
        );
      }
    assert.ok(heights[0] < heights[1] && heights[1] < heights[2]);
    await panel.getByRole('button', { name: '显示设置', exact: true }).click();
    await panel.getByLabel('默认视图', { exact: true }).selectOption('grid');
    await panel.getByLabel('缩略图大小', { exact: true }).selectOption('medium');
    await panel.keyboard.press('Escape');
  });
  await test('metadata budget truncates with an explicit partial result', async () => {
    await page.goto(fixtureOrigin);
    await page.evaluate(() => {
      const section = document.createElement('section');
      section.id = 'large';
      section.style.padding = '24px';
      for (let i = 0; i < 25; i++)
        for (let j = 0; j < 20; j++) {
          const image = document.createElement('img');
          image.setAttribute('data-src', `/assets/large-${i}.svg?token=${'x'.repeat(12000)}`);
          section.append(image);
        }
      document.body.prepend(section);
    });
    const current = await choose('#large');
    assert.equal(current.status, 'partial');
    assert.ok(current.result.resources.length > 0 && current.result.resources.length < 25);
    assert.equal(current.result.summary.uniqueCount, current.result.resources.length);
    assert.equal(
      current.result.summary.referenceCount,
      current.result.resources.reduce((sum, item) => sum + item.referenceCount, 0),
    );
    assert.ok(current.result.summary.partialReasons.some((item) => item.includes('容量')));
    const used = await worker.evaluate(() => chrome.storage.session.getBytesInUse(null));
    assert.ok(used < 6 * 1024 * 1024, `Storage usage ${used}`);
  });
  await test('size filters, area order and copying current results', async () => {
    await page.goto(fixtureOrigin);
    await grantAction();
    await page.evaluate(() => {
      const section = document.createElement('section');
      section.id = 'size-fixture';
      section.style.padding = '24px';
      section.innerHTML = `<img id="only-small" src="/filter-size-128x128.svg">
        <img src="/missing.png"><img src="/filter-size-1200x60.svg">
        <img src="/filter-size-400x400.svg?signature=exact#one">
        <div style="height:20px;background-image:url('/filter-size-320x500.svg')"></div>
        <img data-src="/filter-size-96x32.svg">`;
      document.body.prepend(section);
    });
    await page.waitForFunction(() => document.querySelector('#only-small').naturalWidth === 128);
    const sizeFixture = await choose('#size-fixture');
    assert.equal(
      sizeFixture.result.resources.length,
      6,
      JSON.stringify(sizeFixture.result.summary),
    );
    await panel.getByRole('button', { name: '多选', exact: true }).click();
    const cards = panel.locator('.image-card');
    await cards.nth(0).getByRole('checkbox').click();
    await cards.nth(2).getByRole('checkbox').click();
    await panel.getByRole('button', { name: '筛选与排序', exact: true }).click();
    await panel.getByLabel('隐藏小图', { exact: false }).check();
    await panel.getByLabel('按尺寸从大到小', { exact: false }).check();
    await panel.getByRole('button', { name: '复制当前 4 条' }).waitFor();
    const expected = [
      '/filter-size-400x400.svg?signature=exact#one',
      '/filter-size-320x500.svg',
      '/filter-size-1200x60.svg',
      '/missing.png',
    ].map((path) => fixtureOrigin + path);
    await panel.waitForFunction(
      (expected) =>
        JSON.stringify(
          [...document.querySelectorAll('.image-card')].map((card) => card.dataset.imageUrl),
        ) === JSON.stringify(expected),
      expected,
    );
    await panel.getByRole('button', { name: '列表', exact: true }).click();
    await panel.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.copiedLinks = text;
          },
        },
      }),
    );
    await panel.getByRole('button', { name: '复制当前 4 条' }).click();
    assert.equal(await panel.evaluate(() => window.copiedLinks), expected.join('\n'));
    await panel.getByRole('button', { name: '复制已选 1 条' }).click();
    assert.equal(await panel.evaluate(() => window.copiedLinks), expected[2]);
    await cards.first().getByRole('button', { name: '详情', exact: true }).click();
    await panel.getByRole('button', { name: '下一张', exact: true }).click();
    assert.equal(await panel.locator('#image-url').inputValue(), expected[1]);
    await panel.keyboard.press('Escape');
    await choose('#only-small');
    await panel.getByRole('heading', { name: '显示 0 / 1 张', exact: true }).waitFor();
    assert.ok(await panel.getByRole('button', { name: '复制当前 0 条' }).isDisabled());
    await panel.getByRole('button', { name: '显示全部 1 张图片' }).click();
    assert.equal(await cards.count(), 1);

    // Missing sizes beyond the virtualized viewport must participate without scrolling.
    const largeUrls = await page.evaluate(() => {
      const section = document.createElement('section');
      section.id = 'size-virtual';
      section.style.padding = '24px';
      const urls = [];
      for (let i = 0; i < 108; i++) {
        const image = document.createElement('img');
        const large = i < 105;
        const url = new URL(
          `/filter-size-${large ? '400x400' : '96x32'}.svg?item=${i}`,
          location.origin,
        ).href;
        image.dataset.src = url;
        section.append(image);
        if (large) urls.push(url);
      }
      document.body.prepend(section);
      return urls;
    });
    await choose('#size-virtual');
    await panel.getByLabel('隐藏小图', { exact: false }).check();
    await panel.getByRole('button', { name: '复制当前 105 条' }).waitFor();
    await panel.getByRole('button', { name: '复制当前 105 条' }).click();
    assert.equal(await panel.evaluate(() => window.copiedLinks), largeUrls.join('\n'));
    assert.ok((await cards.count()) < 105);
  });
  await test('cancelled scope changes keep the committed region and batches update earlier references', async () => {
    await page.goto(`${fixtureOrigin}/perf?nodes=5000&images=130`);
    const original = await choose('#performance > img:first-child');
    assert.equal(original.result.resources.length, 1);
    const command = (action) =>
      panel.evaluate(
        ([id, command]) =>
          chrome.runtime.sendMessage({
            type: 'COMMAND',
            tabId: id,
            command,
            requestId: crypto.randomUUID(),
          }),
        [tabId, action],
      );
    await command('PARENT');
    await command('CANCEL');
    await command('RESCAN');
    await waitState(
      (value) => value?.status === 'ready' && value.result.taskId !== original.result.taskId,
    );
    const rescanned = (await state()).result;
    assert.deepEqual(
      rescanned.resources.map((i) => i.url),
      original.result.resources.map((i) => i.url),
    );
    await page.evaluate(() => {
      const section = document.querySelector('#performance');
      section.append(section.querySelector('img').cloneNode());
    });
    await command('PARENT');
    const expanded = (
      await waitState(
        (value) => value?.status === 'ready' && value.result.taskId !== rescanned.taskId,
      )
    ).result;
    assert.equal(expanded.resources.length, 130);
    assert.equal(expanded.resources[0].referenceCount, 2);
    assert.equal(expanded.summary.referenceCount, 131);
  });
  await test('window and tab switches isolate selections and manual clipboard contents', async () => {
    await panel.reload();
    await activate();
    await page.goto(fixtureOrigin);
    const original = (await choose('#module')).result;
    await panel.getByRole('button', { name: '重新选择模块', exact: true }).click();
    await waitState((value) => value?.status === 'selecting');
    const otherWindow = await worker.evaluate(
      async () => (await chrome.windows.create({ url: 'about:blank', focused: false })).id,
    );
    try {
      await worker.evaluate(
        (windowId) => chrome.tabs.create({ windowId, active: true, url: 'about:blank' }),
        otherWindow,
      );
      const reading = await panel.evaluate(
        (tabId) => chrome.runtime.sendMessage({ type: 'GET_STATE', tabId }),
        tabId,
      );
      assert.equal(reading.status, 'selecting');
    } finally {
      await worker.evaluate((id) => chrome.windows.remove(id), otherWindow);
    }
    await page.keyboard.press('Escape');
    await waitState((value) => value?.status === 'ready');
    await panel.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('Denied for test');
          },
        },
      }),
    );
    await panel.getByRole('button', { name: '复制全部', exact: true }).click();
    await panel.getByRole('textbox', { name: '待复制的链接' }).waitFor();
    const newTab = await worker.evaluate(
      async () => (await chrome.tabs.create({ active: true, url: 'about:blank' })).id,
    );
    try {
      await panel.getByRole('button', { name: '选择网页模块', exact: true }).waitFor();
      assert.equal(await panel.getByRole('dialog').count(), 0);
    } finally {
      await activate();
      await worker.evaluate((id) => chrome.tabs.remove(id), newTab);
    }
    assert.equal((await state()).result.taskId, original.taskId);
  });
  assert.deepEqual(errors, [], 'Side panel has no uncaught application errors');
  await fs.writeFile(
    path.join(artifacts, reportName),
    JSON.stringify(
      {
        browser: context.browser()?.version(),
        passed,
        errors,
        performance: performanceReport,
        fixtureHostPermission: 'none; real toolbar action via CDP',
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  console.log(`Completed ${passed.length} browser checks (${target}).`);
} catch (error) {
  await fs.writeFile(
    path.join(artifacts, reportName),
    JSON.stringify(
      { passed, errors, performance: performanceReport, failure: String(error) },
      null,
      2,
    ),
  );
  throw error;
} finally {
  await context?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
