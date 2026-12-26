#!/usr/bin/env node
// UI smoke test driven through Playwright's Electron support.
// Default: launches the local Electron runtime against the built dist/ in loopback test mode.
// Packaged smoke test: set CLOUDSYNC_E2E_EXECUTABLE to the packaged app binary.
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const artifactDir = path.join(ROOT, '.tmp', 'e2e-artifacts', stamp);
const dataDir = path.join(ROOT, '.tmp', 'e2e-data', stamp);
const packagedExe = process.env.CLOUDSYNC_E2E_EXECUTABLE;
const isPackaged = !!packagedExe;

function step(message) {
  console.log(`  • ${message}`);
}

async function main() {
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const executablePath = packagedExe
    ? path.resolve(ROOT, packagedExe)
    : require('electron');
  const args = packagedExe ? [] : [ROOT];
  const env = {
    ...process.env,
    CLOUDSYNC_DATA_DIR: dataDir,
    CLOUDSYNC_TEST_LOOPBACK: isPackaged ? '0' : '1',
    CLOUDSYNC_TEST_SYNC_PORT: '22460',
    CLOUDSYNC_DISABLE_NTP: '1',
  };
  console.log(`Launching ${isPackaged ? 'packaged app' : 'development runtime'}: ${executablePath}`);
  const app = await electron.launch({ executablePath, args, cwd: ROOT, env, timeout: 60_000 });
  const pageErrors = [];
  let exitCode = 0;
  let guestApp = null;
  let guestPage = null;
  try {
    const page = await app.firstWindow({ timeout: 30_000 });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`);
    });
    await page.setViewportSize({ width: 1180, height: 800 }).catch(() => {});

    await page.waitForSelector('.app-shell', { timeout: 45_000 });
    step('main shell rendered');
    const brand = (await page.locator('.brand-text strong').innerText()).trim();
    if (brand !== '私有同步') throw new Error(`Unexpected brand: ${brand}`);

    const tabs = page.locator('nav.tabs .tab');
    const tabCount = await tabs.count();
    if (tabCount !== 5) throw new Error(`Expected 5 tabs, got ${tabCount}`);
    step(`brand and ${tabCount} navigation tabs verified`);

    await page.waitForSelector('.onboarding-card', { timeout: 15_000 });
    if (!(await page.locator('.onboarding-card').innerText()).includes('把两台电脑的文件夹连起来')) {
      throw new Error('Onboarding card copy missing');
    }
    step('empty-state onboarding rendered');
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(artifactDir, '01-tasks-empty.png'), fullPage: true });

    // Home-page pairing module: host generates a one-way code, guest input errors render a copyable report.
    const pairingPanel = page.locator('[data-testid="pairing-panel"]');
    await pairingPanel.waitFor({ state: 'visible', timeout: 10_000 });
    const generateBtn = page.locator('[data-testid="generate-host-code"]');
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="generate-host-code"]');
      return !!button && !button.disabled;
    }, null, { timeout: 40_000 });
    await generateBtn.click();
    const hostCodeEl = page.locator('[data-testid="host-code"]');
    await hostCodeEl.waitFor({ state: 'visible', timeout: 15_000 });
    const firstCode = (await hostCodeEl.innerText()).trim();
    if (!/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){6}$/.test(firstCode)) {
      throw new Error(`Host code has unexpected format: ${firstCode}`);
    }
    step('host code generated on the home pairing module');

    // Intercept only the test app clipboard calls, never touch the user's clipboard.
    await app.evaluate(({ clipboard }) => {
      let written = '';
      clipboard.writeText = async (value) => { written = value; };
      clipboard.readText = async () => written;
    });
    await page.locator('[data-testid="copy-host-code"]').click();
    await page.locator('[data-testid="copy-host-code"]', { hasText: '已复制' }).waitFor({ timeout: 5_000 });
    if (!await app.evaluate(async ({ clipboard }, expected) => (await clipboard.readText()) === expected, firstCode)) {
      throw new Error('Wrong host code copied to clipboard');
    }
    // Regenerating replaces the code with a fresh one.
    await pairingPanel.locator('button', { hasText: '重新生成' }).click();
    await page.waitForFunction((previous) => {
      const el = document.querySelector('[data-testid="host-code"]');
      return !!el && el.textContent.trim() !== previous && el.textContent.trim().length > 0;
    }, firstCode, { timeout: 10_000 });
    const hostCode = (await hostCodeEl.innerText()).trim();
    if (hostCode === firstCode) throw new Error('Regenerate did not produce a new host code');
    step('host code copy and regenerate verified');

    // Invalid code produces a visible, copyable error report on the home module.
    await page.locator('[data-testid="host-code-input"]').fill('ABCD-EFGH');
    await page.locator('[data-testid="redeem-host-code"]').click();
    const reportEl = page.locator('[data-testid="pairing-report"]');
    await reportEl.waitFor({ state: 'visible', timeout: 15_000 });
    const reportText = await reportEl.innerText();
    if (!reportText.includes('PAIR_CODE_INVALID') || !reportText.includes('配对未成功')) {
      throw new Error('Pairing failure report is missing the error code or summary');
    }
    await page.locator('[data-testid="copy-pair-report"]').click();
    await page.locator('[data-testid="copy-pair-report"]', { hasText: '已复制' }).waitFor({ timeout: 5_000 });
    const copiedReport = await app.evaluate(async ({ clipboard }) => await clipboard.readText());
    if (!copiedReport.includes('【私有同步 · 配对失败报告】') || !copiedReport.includes('PAIR_CODE_INVALID')) {
      throw new Error('Copied pairing report is incomplete');
    }
    await page.screenshot({ path: path.join(artifactDir, '02-pairing-error.png'), fullPage: true });
    await reportEl.locator('button', { hasText: '清除报告' }).click();
    await reportEl.waitFor({ state: 'detached', timeout: 8_000 });
    step('pairing failure report rendered and copied as text');

    // In development loopback mode, launch a second isolated instance to verify the full success path.
    if (!isPackaged) {
      const dataDir2 = path.join(ROOT, '.tmp', 'e2e-data', `${stamp}-guest`);
      await fs.mkdir(dataDir2, { recursive: true });
      guestApp = await electron.launch({
        executablePath,
        args: [ROOT],
        cwd: ROOT,
        env: {
          ...process.env,
          CLOUDSYNC_DATA_DIR: dataDir2,
          CLOUDSYNC_TEST_LOOPBACK: '1',
          CLOUDSYNC_TEST_SYNC_PORT: '22461',
          CLOUDSYNC_DISABLE_NTP: '1',
        },
        timeout: 60_000,
      });
      guestPage = await guestApp.firstWindow({ timeout: 30_000 });
      guestPage.on('pageerror', (error) => pageErrors.push(`guest: ${error.message}`));
      guestPage.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(`guest console: ${msg.text()}`);
      });
      await guestPage.waitForSelector('.app-shell', { timeout: 45_000 });
      // Give the second computer a distinct name so the success module can be checked from both sides.
      await guestPage.locator('nav.tabs .tab', { hasText: '设置' }).click();
      await guestPage.locator('#device-name').fill('MacBook 测试机');
      await guestPage.locator('#device-name').locator('xpath=..').locator('button', { hasText: '保存' }).click();
      await guestPage.waitForFunction(
        () => document.querySelector('.header-device .device-name')?.textContent?.includes('MacBook 测试机'),
        null,
        { timeout: 8_000 },
      );
      await guestPage.locator('nav.tabs .tab', { hasText: '同步任务' }).click();
      const guestInput = guestPage.locator('[data-testid="host-code-input"]');
      await guestInput.waitFor({ state: 'visible', timeout: 10_000 });
      await guestInput.fill(hostCode);
      await guestPage.locator('[data-testid="redeem-host-code"]').click();
      await page.waitForSelector('[data-testid="pair-success"]', { timeout: 35_000 });
      await guestPage.waitForSelector('[data-testid="pair-success"]', { timeout: 35_000 });
      const hostSuccess = await page.locator('[data-testid="pair-success"]').innerText();
      const guestSuccess = await guestPage.locator('[data-testid="pair-success"]').innerText();
      for (const [label, text] of [['host', hostSuccess], ['guest', guestSuccess]]) {
        if (!text.includes('配对链接成功') || !text.includes('127.0.0.1') || !text.includes('本机') || !text.includes('对方')) {
          throw new Error(`${label} success module is missing names/IPs: ${text}`);
        }
      }
      if (!hostSuccess.includes('MacBook 测试机')) throw new Error('Host success module does not show the guest computer name');
      if (!guestSuccess.includes('MacBook 测试机')) throw new Error('Guest success module does not show its own computer name');
      await page.screenshot({ path: path.join(artifactDir, '02b-pair-success.png'), fullPage: true });
      step('one-way host code pairing connected both apps and rendered the success module with names and IPs');
    } else {
      // Packaged runs against the real tailnet; leave no active host code behind.
      await pairingPanel.locator('button', { hasText: '取消' }).click();
      await generateBtn.waitFor({ state: 'visible', timeout: 8_000 });
    }

    // Add a local folder through the real modal (dialog stubbed in the main process).
    // This guards against passing Vue reactive proxies across contextBridge/IPC.
    const syncRoot = path.join(os.tmpdir(), `cloudsync-e2e-${stamp}`);
    await fs.mkdir(syncRoot, { recursive: true });
    await fs.writeFile(path.join(syncRoot, 'hello.txt'), 'e2e sync content');
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, syncRoot);
    await page.locator('.topbar .header-actions button', { hasText: '添加文件夹' }).click();
    const addModal = page.locator('.modal');
    await addModal.waitFor({ state: 'visible', timeout: 15_000 });
    await addModal.locator('.candidate-card').first().waitFor({ state: 'visible', timeout: 20_000 });
    const addModalText = await addModal.innerText();
    if (!addModalText.includes('检查通过')) throw new Error(`Preflight did not pass for the test folder: ${addModalText}`);
    await addModal.locator('button', { hasText: '创建' }).click();
    await addModal.waitFor({ state: 'detached', timeout: 25_000 });
    await page.waitForSelector('.task-card', { timeout: 20_000 });
    const taskText = await page.locator('.task-card').first().innerText();
    if (!taskText.includes(`cloudsync-e2e-${stamp}`)) throw new Error(`Created task card is missing the expected label: ${taskText}`);
    step('local folder added through the add-folder modal and task card rendered');

    if (!isPackaged) {
      await page.locator('.task-card button[aria-label="任务详情"]').first().click();
      const detailModal = page.locator('.modal');
      await detailModal.waitFor({ state: 'visible', timeout: 10_000 });
      const modeSelect = detailModal.locator('[data-testid="sync-mode-select"]');
      const modeOptions = await modeSelect.locator('option').allTextContents();
      if (modeOptions.length !== 3 || !modeOptions.some((text) => text.includes('最新修改优先')) || !modeOptions.some((text) => text.includes('固定本机为主')) || !modeOptions.some((text) => text.includes('仅接收'))) {
        throw new Error(`Sync mode options are incomplete: ${modeOptions.join(' | ')}`);
      }
      await modeSelect.selectOption('receive');
      await detailModal.locator('[data-testid="save-sync-mode"]').click();
      await page.waitForFunction(
        () => document.querySelector('.toast')?.textContent?.includes('仅接收（从机）'),
        null,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-mode-chip"]')?.textContent?.includes('仅接收'),
        null,
        { timeout: 10_000 },
      );
      await modeSelect.selectOption('latest');
      await detailModal.locator('[data-testid="save-sync-mode"]').click();
      await page.waitForFunction(
        () => document.querySelector('.toast')?.textContent?.includes('同步模式已恢复为双向'),
        null,
        { timeout: 10_000 },
      );
      await detailModal.locator('button', { hasText: '保存共享设置' }).click();
      await page.waitForFunction(
        () => document.querySelector('.toast')?.textContent?.includes('共享设备已更新'),
        null,
        { timeout: 10_000 },
      );
      await detailModal.locator('button', { hasText: '关闭' }).click();
      await detailModal.waitFor({ state: 'detached', timeout: 5_000 });
      step('task detail modal saved sync mode and sharing settings');
    }

    // Guest receives the shared folder. Choosing a parent inside its own existing task must
    // show the overlap error plus a one-click safe suggestion that leads to a valid accept.
    if (guestApp && guestPage) {
      const guestBase = path.join(os.tmpdir(), `cloudsync-e2e-guest-${stamp}`);
      const guestExistingRoot = path.join(guestBase, 'existing-root');
      await fs.mkdir(guestExistingRoot, { recursive: true });
      await fs.writeFile(path.join(guestExistingRoot, 'guest.txt'), 'guest existing content');
      await guestApp.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, guestExistingRoot);
      await guestPage.locator('.topbar .header-actions button', { hasText: '添加文件夹' }).click();
      const guestAddModal = guestPage.locator('.modal');
      await guestAddModal.waitFor({ state: 'visible', timeout: 15_000 });
      await guestAddModal.locator('.candidate-card').first().waitFor({ state: 'visible', timeout: 20_000 });
      await guestAddModal.locator('button', { hasText: '创建' }).click();
      await guestAddModal.waitFor({ state: 'detached', timeout: 25_000 });
      await guestPage.waitForSelector('.task-card', { timeout: 20_000 });

      await guestPage.locator('nav.tabs .tab', { hasText: '收到的共享' }).click();
      const offerCard = guestPage.locator('.offer-card').first();
      await offerCard.waitFor({ state: 'visible', timeout: 25_000 });
      await offerCard.locator('button', { hasText: '接受并选择位置' }).click();
      const acceptModal = guestPage.locator('.modal');
      await acceptModal.waitFor({ state: 'visible', timeout: 10_000 });
      await guestApp.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, guestExistingRoot);
      await acceptModal.locator('button', { hasText: '选择父目录' }).click();
      await acceptModal.locator('[data-testid="accept-suggestion"]').waitFor({ state: 'visible', timeout: 15_000 });
      const overlapModalText = await acceptModal.innerText();
      if (!overlapModalText.includes('重叠') || !overlapModalText.includes('建议改存到')) {
        throw new Error(`Accept overlap guidance is missing: ${overlapModalText}`);
      }
      await acceptModal.locator('[data-testid="use-accept-suggestion"]').click();
      await guestPage.waitForFunction(
        () => document.querySelector('.modal .preview-card')?.textContent?.includes('目标目录检查通过'),
        null,
        { timeout: 15_000 },
      );
      await acceptModal.locator('.confirm-box input[type="checkbox"]').check();
      await acceptModal.locator('button', { hasText: '确认接受并开始同步' }).click();
      await acceptModal.waitFor({ state: 'detached', timeout: 20_000 });
      await guestPage.locator('nav.tabs .tab', { hasText: '同步任务' }).click();
      await guestPage.waitForSelector('.task-card', { timeout: 20_000 });
      const guestTaskTexts = await guestPage.locator('.task-card').allInnerTexts();
      if (!guestTaskTexts.some((text) => text.includes(`cloudsync-e2e-${stamp}`))) {
        throw new Error('Accepted shared task card is missing on the guest');
      }
      const suggestedTarget = path.join(guestBase, `cloudsync-e2e-${stamp}`);
      let syncedToSuggestion = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          if ((await fs.readFile(path.join(suggestedTarget, 'hello.txt'), 'utf8')) === 'e2e sync content') {
            syncedToSuggestion = true;
            break;
          }
        } catch { /* keep waiting */ }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!syncedToSuggestion) throw new Error(`Shared folder did not sync into suggested target ${suggestedTarget}`);
      await guestPage.screenshot({ path: path.join(artifactDir, '02c-accept-suggestion.png'), fullPage: true });
      step('accept modal overlap suggestion redirected the shared folder to a safe sibling path and synced');
    }

    // Exercise every top-level tab.
    const tabChecks = [
      { label: '收到的共享', heading: '收到的共享', shot: '03-incoming.png' },
      { label: '冲突与恢复', heading: '冲突与恢复', shot: '04-recovery.png' },
      { label: '活动记录', heading: '活动记录', shot: '05-activity.png' },
      { label: '设置', heading: '设置', shot: '06-settings.png' },
    ];
    for (const check of tabChecks) {
      await page.locator('nav.tabs .tab', { hasText: check.label }).click();
      await page.waitForFunction(
        (text) => document.querySelector('.page-heading h1')?.textContent?.includes(text),
        check.heading,
        { timeout: 8_000 },
      );
      await page.waitForTimeout(350);
      await page.screenshot({ path: path.join(artifactDir, check.shot), fullPage: true });
      step(`tab "${check.label}" rendered`);
    }

    const settingsText = await page.locator('.tab-panel').innerText();
    if (!/同步设备 ID/.test(settingsText) || !/[A-Z0-9]{7}-/.test(settingsText)) {
      throw new Error('Settings tab does not show a device ID');
    }
    step('settings tab shows device identity');

    const expectedVersion = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
    const versionBadge = (await page.locator('[data-testid="app-version-badge"]').first().textContent())?.trim();
    if (versionBadge !== `v${expectedVersion}`) {
      throw new Error(`Expected topbar version badge v${expectedVersion}, got ${versionBadge}`);
    }
    const versionPanel = page.locator('[data-testid="version-panel"]');
    const versionPanelText = await versionPanel.innerText();
    if (!versionPanelText.includes('版本与更新记录') || !versionPanelText.includes(`v${expectedVersion}`) || !versionPanelText.includes('发布 ')) {
      throw new Error(`Version panel is missing expected content: ${versionPanelText.slice(0, 200)}`);
    }
    const versionItemCount = await versionPanel.locator('.version-item').count();
    if (versionItemCount < 5) {
      throw new Error(`Expected version history entries, got ${versionItemCount}`);
    }
    const currentSeen = (await page.locator(`[data-testid="version-seen-${expectedVersion}"]`).innerText()).trim();
    if (!currentSeen.includes('本机更新于')) {
      throw new Error(`Expected local update time for v${expectedVersion}, got: ${currentSeen}`);
    }
    await page.screenshot({ path: path.join(artifactDir, '06a-version-panel.png'), fullPage: true });
    step(`version badge and settings version history show v${expectedVersion} with local update time`);

    const intervalSelect = page.locator('[data-testid="sync-interval-select"]');
    const intervalOptions = await intervalSelect.locator('option').allTextContents();
    if (intervalOptions.length !== 6) {
      throw new Error(`Expected 6 sync interval options, got ${intervalOptions.length}: ${intervalOptions.join(', ')}`);
    }
    await intervalSelect.selectOption('3');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="sync-interval-select"]')?.value === '3'
        && document.body.innerText.includes('自动同步检查间隔已设为每 3 分钟'),
      null,
      { timeout: 8_000 },
    );
    await page.screenshot({ path: path.join(artifactDir, '06b-sync-interval.png'), fullPage: true });
    step('sync interval selector offers 6 intervals and saved 3 minutes');

    const policyPanel = page.locator('[data-testid="policy-panel"]');
    const policyText = await policyPanel.innerText();
    if (!policyText.includes('同步判定与时钟') || !policyText.includes('哈希优先校验') || !policyText.includes('近似时间冲突阈值') || !policyText.includes('时钟偏差检查') || !policyText.includes('覆盖前备份')) {
      throw new Error(`Sync policy panel is incomplete: ${policyText.slice(0, 240)}`);
    }
    const clockStatusText = await page.locator('[data-testid="clock-status"]').innerText();
    if (!clockStatusText.trim()) throw new Error('Clock status box is empty');
    await page.locator('[data-testid="conflict-threshold-input"]').fill('4');
    await page.locator('[data-testid="save-conflict-threshold"]').click();
    await page.waitForFunction(
      () => document.body.innerText.includes('近似时间冲突阈值已设为 4 秒'),
      null,
      { timeout: 8_000 },
    );
    const hashSwitch = page.locator('[data-testid="hash-first-switch"]');
    const hashBefore = await hashSwitch.getAttribute('aria-checked');
    await hashSwitch.click();
    await page.waitForFunction(
      (previous) => document.querySelector('[data-testid="hash-first-switch"]')?.getAttribute('aria-checked') !== previous,
      hashBefore,
      { timeout: 8_000 },
    );
    await hashSwitch.click();
    await page.waitForFunction(
      (previous) => document.querySelector('[data-testid="hash-first-switch"]')?.getAttribute('aria-checked') === previous,
      hashBefore,
      { timeout: 8_000 },
    );
    await page.screenshot({ path: path.join(artifactDir, '06c-sync-policy.png'), fullPage: true });
    step('sync policy panel shows hash-first, conflict threshold, clock status and backup; settings saved');

    // Narrow layout sanity check (responsive single-column layout).
    await page.locator('nav.tabs .tab', { hasText: '同步任务' }).click();
    await page.setViewportSize({ width: 760, height: 900 }).catch(() => {});
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(artifactDir, '07-narrow.png'), fullPage: true });
    step('narrow layout screenshot captured');

    if (pageErrors.length) {
      throw new Error(`Renderer reported errors:\n${pageErrors.join('\n')}`);
    }
    step(`no renderer errors; artifacts in ${path.relative(ROOT, artifactDir)}`);
  } catch (error) {
    exitCode = 1;
    console.error(`E2E failed: ${error.message}`);
    try {
      const windows = app.windows();
      if (windows[0]) await windows[0].screenshot({ path: path.join(artifactDir, 'failure.png'), fullPage: true });
    } catch { /* best effort */ }
  } finally {
    if (guestApp) {
      try {
        await Promise.race([
          guestApp.evaluate(({ app: electronApp }) => { electronApp.quit(); }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('guest quit timeout')), 5000)),
        ]);
      } catch { /* fall through to close */ }
      await new Promise((resolve) => setTimeout(resolve, 900));
      await guestApp.close().catch(() => {});
    }
    // Ask the app to quit so the sync engine shuts down cleanly, then close the driver.
    try {
      await Promise.race([
        app.evaluate(({ app: electronApp }) => { electronApp.quit(); }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('quit evaluate timeout')), 5000)),
      ]);
    } catch { /* fall through to close */ }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await app.close().catch(() => {});
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
