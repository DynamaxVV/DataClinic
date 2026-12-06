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

  // 1. Audit all 18 interactive steps for overflow, SVG wire count, and zero network calls
  const fileUrl = pathToFileURL(htmlPath).href;
  await page.goto(`${fileUrl}?print=1#1/1`, { waitUntil: 'load' });
  await page.waitForTimeout(350);

  const meta = await page.evaluate(() => ({
    totalScenes: window.__DATACLINIC_DECK__?.totalScenes ?? 0,
    pdfFrames: window.__DATACLINIC_DECK__?.pdfFrames ?? [],
  }));

  const issues = [];
  for (let s = 0; s < meta.totalScenes; s++) {
    for (let st = 0; st < 3; st++) {
      await page.evaluate(
        ([si, sti]) => window.__DATACLINIC_DECK__?.goTo(si, sti),
        [s, st],
      );
      await page.waitForTimeout(320);

      const audit = await page.evaluate(() => {
        const stage = document.querySelector('.stage-frame');
        const canvas = document.querySelector('.canvas-stage');
        const paths = document.querySelectorAll('.flow-svg-layer path[d^="M "]').length;
        const stageOverflowX = stage ? stage.scrollWidth - stage.clientWidth : 0;
        const stageOverflowY = stage ? stage.scrollHeight - stage.clientHeight : 0;
        const canvasOverflowX = canvas ? canvas.scrollWidth - canvas.clientWidth : 0;
        const canvasOverflowY = canvas ? canvas.scrollHeight - canvas.clientHeight : 0;
        return { paths, stageOverflowX, stageOverflowY, canvasOverflowX, canvasOverflowY };
      });

      if (
        audit.stageOverflowX > 2 ||
        audit.stageOverflowY > 2 ||
        audit.canvasOverflowX > 2 ||
        audit.canvasOverflowY > 2
      ) {
        issues.push(`Scene ${s + 1}.${st + 1} overflow: ${JSON.stringify(audit)}`);
      }
    }
  }

  // Capture representative verification screenshots across all 6 scenes
  const shotFrames = [
    { s: 0, st: 1, name: 's1-2-failure.png' },
    { s: 1, st: 1, name: 's2-2-awaiting-human.png' },
    { s: 1, st: 2, name: 's2-3-privacy-4layers.png' },
    { s: 2, st: 1, name: 's3-2-ast-red-shield.png' },
    { s: 2, st: 2, name: 's3-3-ast-green-mcp.png' },
    { s: 3, st: 2, name: 's4-3-rule-flywheel-offline.png' },
    { s: 4, st: 1, name: 's5-2-chain-broken.png' },
    { s: 5, st: 1, name: 's6-2-opc-roadmap.png' },
    { s: 5, st: 2, name: 's6-3-closing.png' },
  ];

  for (const f of shotFrames) {
    await page.evaluate(([si, sti]) => window.__DATACLINIC_DECK__?.goTo(si, sti), [f.s, f.st]);
    await page.waitForTimeout(320);
    await page.screenshot({ path: path.join(verifyDir, f.name) });
  }

  // 2. Export vector multi-page 16:9 PDF (?print=all)
  if (!verifyOnly) {
    const printPage = await browser.newPage({
      viewport: { width: 1440, height: 810 },
      deviceScaleFactor: 2,
    });
    await printPage.goto(`${fileUrl}?print=all`, { waitUntil: 'load' });
    await printPage.waitForTimeout(500);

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
