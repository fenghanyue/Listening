// 版本更新提示（不联网）：
// 1. 全新首次访问（无任何旧 localStorage key）：静默写入 listening-seen-release-v1，不弹更新提示
// 2. 老用户升级（已有历史 key 且未记录当前版本）：首次启动自动弹出一次，关闭后刷新不再弹
// 3. 已记录更早版本号（如 1.0.0）：升级到当前版本时自动弹出一次
// 4. 设置 → 关于 → 更新说明：随时手动打开（副标题为「版本说明」/「Release notes」），中英文完整且英文零中文残留
import { BASE, CURRENT_RELEASE_ID, launchBrowser, logicDriver, createChecker } from './lib.mjs';

const { check, finish } = createChecker();
const browser = await launchBrowser();

async function openFreshPage(initFn, initArg) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  if (initFn) await ctx.addInitScript(initFn, initArg);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin === new URL(BASE).origin && !/^\/(proxy|stream|sc-client-id)/.test(u.pathname)) return route.continue();
    return route.abort();
  });
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForSelector('.dc-topbar');
  return { ctx, page, L: logicDriver(page), errors };
}

// 1. 全新用户：静默跳过，写入当前版本 id
{
  const { ctx, page, L, errors } = await openFreshPage();
  const res = await L(`return { open: logic.state.releaseModalOpen, seen: localStorage.getItem('listening-seen-release-v1') };`);
  check('brand-new user skips upgrade modal and records current release id',
    !res.open && res.seen === CURRENT_RELEASE_ID && errors.length === 0, { ...res, errors });
  await ctx.close();
}

// 2. 老用户升级：带旧歌单 key，自动弹出一次；点关闭后再刷新不重弹
{
  const { ctx, page, L, errors } = await openFreshPage(() => {
    localStorage.setItem('listening-player-library-v1', JSON.stringify({ playlists: [], liked: {}, queue: [] }));
  });
  const opened = await L(`return { open: logic.state.releaseModalOpen, manual: logic.state.releaseModalManual };`);
  const modalVisible = await page.locator('.sw-release-modal').isVisible();
  check('existing user upgrading sees release modal once automatically',
    opened.open && !opened.manual && modalVisible && errors.length === 0, { ...opened, modalVisible });

  await page.locator('.sw-release-modal .sw-sheet-foot .sw-btn-primary').click();
  await page.waitForTimeout(100);
  const afterClose = await L(`return { open: logic.state.releaseModalOpen, seen: localStorage.getItem('listening-seen-release-v1') };`);
  check('dismissing release modal writes seen version id',
    !afterClose.open && afterClose.seen === CURRENT_RELEASE_ID, afterClose);

  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.dc-topbar');
  const afterReload = await logicDriver(page)(`return logic.state.releaseModalOpen;`);
  check('reloading after dismissal does not reopen release modal', !afterReload);
  await ctx.close();
}

// 3. 旧版本号（1.0.0）升级到当前版本：自动弹出
{
  const { ctx, page, L } = await openFreshPage(() => {
    localStorage.setItem('listening-seen-release-v1', '1.0.0');
  });
  const open = await L(`return logic.state.releaseModalOpen && !logic.state.releaseModalManual;`);
  check('older seen release version triggers upgrade modal', open);
  await ctx.close();
}

// 4. 设置 → 关于 → 更新说明：随时手动重开 + 英文零中文残留
{
  const { ctx, page, L, errors } = await openFreshPage((relId) => {
    localStorage.setItem('listening-seen-release-v1', relId);
    localStorage.setItem('listening-player-lang-v1', 'en');
  }, CURRENT_RELEASE_ID);
  await L(`logic.setPage('settings');`);
  await page.waitForTimeout(100);
  const aboutBtn = page.locator('button.sw-set-row', { hasText: 'What’s new' });
  check('Settings About exposes permanent What’s new entry', await aboutBtn.isVisible());
  await aboutBtn.click();
  await page.waitForTimeout(100);
  const text = await page.locator('.sw-release-modal').innerText();
  const hasCjk = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(text);
  const manual = await L(`return logic.state.releaseModalOpen && logic.state.releaseModalManual;`);
  check('manual release modal opens cleanly in English with zero CJK characters',
    manual && !hasCjk && text.includes('What’s new') && text.includes(CURRENT_RELEASE_ID) && errors.length === 0,
    { manual, hasCjk, sample: text.slice(0, 120), errors });
  await ctx.close();
}

await browser.close();
process.exit(finish());
