import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlPath = path.join(rootDir, 'dataclinic-pitch-deck.html');
const pdfPath = path.join(rootDir, 'dataclinic-pitch-deck.pdf');
const verifyDir = path.join(rootDir, '.verify-shots');

const verifyOnly = process.argv.includes('--verify-only');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

if (!fs.existsSync(htmlPath)) {
  console.error(`Missing built single-file deck: ${htmlPath}. Run "npm run build" first.`);
  process.exit(1);
}

fs.rmSync(verifyDir, { recursive: true, force: true });
fs.mkdirSync(verifyDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: fs.existsSync(chromePath) ? chromePath : undefined,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 810 },
    deviceScaleFactor: 2,
  });

  const externalRequests = [];
  page.on('request', (req) => {
    const url = req.url();
    if (!url.startsWith('file://') && !url.startsWith('data:') && !url.startsWith('blob:')) {
      externalRequests.push(url);
    }
  });

  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  const fileUrl = pathToFileURL(htmlPath).href;
  await page.goto(`${fileUrl}?print=1#1`, { waitUntil: 'load' });
  await page.waitForTimeout(300);

  const totalSlides = await page.evaluate(() => window.__DATACLINIC_DECK__?.totalSlides ?? 0);
  if (totalSlides < 10) {
    throw new Error(`Unexpected slide count: ${totalSlides}`);
  }

  const shotNames = [
    '01-cover.png',
    '02-pain.png',
    '03-ai-boundary.png',
    '04-privacy-usability.png',
    '05-ast-shield.png',
    '06-rule-flywheel.png',
    '07-tamper-verify.png',
    '08-ablation-proof.png',
    '09-boundaries-opc.png',
    '10-closing.png',
    '11-qa-scaffold.png',
    '12-qa-privacy.png',
    '13-qa-hash.png',
    '14-qa-ablation.png',
  ];

  const issues = [];
  for (let i = 0; i < totalSlides; i++) {
    await page.evaluate((idx) => window.__DATACLINIC_DECK__?.goTo(idx), i);
    await page.waitForTimeout(180);

    const audit = await page.evaluate(() => {
      const slide = document.querySelector('.ppt-slide');
      const body = document.querySelector('.ppt-body');
      const stage = document.querySelector('.ppt-stage');
      return {
        slideOverflowX: slide ? slide.scrollWidth - slide.clientWidth : 0,
        slideOverflowY: slide ? slide.scrollHeight - slide.clientHeight : 0,
        bodyOverflowY: body ? body.scrollHeight - body.clientHeight : 0,
        stageOverflowY: stage ? stage.scrollHeight - stage.clientHeight : 0,
      };
    });

    if (
      audit.slideOverflowX > 2 ||
      audit.slideOverflowY > 2 ||
      audit.bodyOverflowY > 2 ||
      audit.stageOverflowY > 2
    ) {
      issues.push(`Slide ${i + 1} overflow: ${JSON.stringify(audit)}`);
    }

    const shotFile = shotNames[i] ?? `slide-${i + 1}.png`;
    await page.screenshot({ path: path.join(verifyDir, shotFile) });
  }

  // Verify interactive presenter drawer & dark mode shots
  await page.goto(`${fileUrl}#4`, { waitUntil: 'load' });
  await page.waitForTimeout(260);
  await page.evaluate(() => window.__DATACLINIC_DECK__?.setNotesOpen(true));
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(verifyDir, 'interactive-notes-04.png') });

  await page.evaluate(() => {
    window.__DATACLINIC_DECK__?.setNotesOpen(false);
    window.__DATACLINIC_DECK__?.setTheme('dark');
    window.__DATACLINIC_DECK__?.goTo(7);
  });
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(verifyDir, 'dark-08-ablation.png') });
  await page.evaluate(() => window.__DATACLINIC_DECK__?.setTheme('light'));

  if (!verifyOnly) {
    const printPage = await browser.newPage({
      viewport: { width: 1440, height: 810 },
      deviceScaleFactor: 2,
    });
    await printPage.goto(`${fileUrl}?print=all`, { waitUntil: 'load' });
    await printPage.waitForTimeout(450);

    const renderedPages = await printPage.locator('.print-page').count();
    await printPage.pdf({
      path: pdfPath,
      width: '1440px',
      height: '810px',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
    });
    console.log(`Exported ${renderedPages}-page vector 16:9 PDF -> ${pdfPath}`);
    await printPage.close();
  }

  console.log(`Audited ${totalSlides} slides`);
  console.log(`External network requests: ${externalRequests.length}`);
  console.log(`Console/page errors: ${consoleErrors.length}`);
  console.log(`Layout overflow issues: ${issues.length}`);

  if (externalRequests.length > 0) {
    console.error('External requests detected:', externalRequests);
    process.exitCode = 1;
  }
  if (consoleErrors.length > 0) {
    console.error('Console errors detected:', consoleErrors);
    process.exitCode = 1;
  }
  if (issues.length > 0) {
    console.error('Layout overflow detected:\n' + issues.join('\n'));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
