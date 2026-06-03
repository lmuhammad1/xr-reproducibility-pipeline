const { chromium } = require('playwright');
const fs = require('fs');
const csv = require('csv-parser');
const path = require('path');
const {
  csvDir,
  downloadsRoot,
  browserProfilesDir
} = require('../lib/project-paths');

const CSV_DIR = csvDir;
const DEFAULT_CSV_PATH = path.join(CSV_DIR, 'ieee_vr_2025_all_223_titles.csv');
const csvPath = path.resolve(process.env.TITLE_CSV_PATH || process.env.CSV_PATH || DEFAULT_CSV_PATH);
const inputBasename = path.basename(csvPath, path.extname(csvPath));
const inferredProvider = inputBasename.startsWith('acm_') ? 'acm' : 'ieee';
const provider = String(process.env.PROVIDER || inferredProvider).trim().toLowerCase();
const defaultDownloadsRoot = downloadsRoot;
const defaultDownloadsDir = csvPath === DEFAULT_CSV_PATH
  ? defaultDownloadsRoot
  : path.join(defaultDownloadsRoot, inputBasename);
const downloadsDir = path.resolve(process.env.PDF_DIR || defaultDownloadsDir);
const browserChannel = (process.env.BROWSER_CHANNEL || '').trim();
const userDataDir = path.resolve(process.env.USER_DATA_DIR || path.join(browserProfilesDir, inputBasename));
const slowMo = Number(process.env.SLOW_MO || '0');
const attachToChrome = (process.env.ATTACH_TO_CHROME || '').trim();
const DEFAULT_LOGIN_URL = provider === 'acm'
  ? 'https://dl.acm.org/'
  : 'https://ieeexplore.ieee.org/';
const loginUrl = String(process.env.LOGIN_URL || DEFAULT_LOGIN_URL).trim();
const TEST_NUMBER = (process.env.TEST_NUMBER || '').trim();
const TEST_TITLE = (process.env.TEST_TITLE || '').trim();
const MAX_PAPERS = Number(process.env.MAX_PAPERS || '0');

if (!fs.existsSync(downloadsDir)) {
  fs.mkdirSync(downloadsDir, { recursive: true });
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeaderKey(key) {
  return normalizeText(String(key || ''));
}

function findRowValueByHeader(row, headerNames) {
  const headerSet = new Set(headerNames.map((name) => normalizeHeaderKey(name)));

  for (const [key, value] of Object.entries(row || {})) {
    if (!headerSet.has(normalizeHeaderKey(key))) {
      continue;
    }

    const normalizedValue = String(value || '').trim();
    if (normalizedValue) {
      return normalizedValue;
    }
  }

  return '';
}

function extractPaperRecord(row, index) {
  const number =
    findRowValueByHeader(row, ['Number', '#', 'No', 'ID', 'Index']) ||
    String(index + 1);

  let title = findRowValueByHeader(row, ['Paper Title', 'Title', 'Paper', 'Name']);

  if (!title && Object.prototype.hasOwnProperty.call(row, '')) {
    title = String(row[''] || '').trim();
  }

  if (!title) {
    for (const [key, value] of Object.entries(row || {})) {
      const normalizedKey = normalizeHeaderKey(key);
      const normalizedValue = String(value || '').trim();
      if (!normalizedValue) {
        continue;
      }
      if (['number', 'no', 'id', 'index'].includes(normalizedKey) || key === '#') {
        continue;
      }
      title = normalizedValue;
      break;
    }
  }

  if (!title) {
    return null;
  }

  const paperUrl = findRowValueByHeader(row, [
    'Paper URL',
    'Paper Link',
    'Document URL',
    'URL',
    'Link'
  ]);

  return {
    number: String(number).trim(),
    title,
    paperUrl: paperUrl || ''
  };
}

function extractIframeSrc(html) {
  const match = html.match(/<iframe[^>]+src="([^"]+)"/i);
  return match ? match[1] : null;
}

function extractArnumber(value) {
  if (!value) {
    return null;
  }

  const match = value.match(/(?:\/document\/|arnumber=)(\d+)/);
  return match ? match[1] : null;
}

function sanitizeFilename(title) {
  return title.replace(/[^\w\s]/gi, '').trim() + '.pdf';
}

function simplifyTitleForSearch(title) {
  return title
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function hasValidExistingPdf(filePath) {
  try {
    const handle = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.alloc(5);
    await handle.read(buffer, 0, buffer.length, 0);
    await handle.close();
    return buffer.toString() === '%PDF-';
  } catch {
    return false;
  }
}

async function readTitlesFromCsv(csvPath) {
  return new Promise((resolve, reject) => {
    const titles = [];

    fs.createReadStream(csvPath)
      .pipe(csv())
      .on('data', (row) => {
        const record = extractPaperRecord(row, titles.length);
        if (record) {
          titles.push(record);
        }
      })
      .on('end', () => resolve(titles))
      .on('error', reject);
  });
}

async function openDocumentPage(page, entry) {
  if (entry.paperUrl) {
    await page.goto(entry.paperUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    return;
  }

  if (provider === 'acm') {
    return openAcmDocumentPage(page, entry.title);
  }

  return openIeeeDocumentPage(page, entry.title);
}

async function openIeeeDocumentPage(page, title) {
  const searchTerms = [title, simplifyTitleForSearch(title)].filter((term, index, array) => {
    return term && array.indexOf(term) === index;
  });

  for (const term of searchTerms) {
    const searchUrl = `https://ieeexplore.ieee.org/search/searchresult.jsp?newsearch=true&queryText=${encodeURIComponent(term)}`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    const documentLink = page.locator('a[href*="/document/"]').first();

    try {
      await documentLink.waitFor({ state: 'attached', timeout: 20000 });
    } catch {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      if (/no results|no matching records|0 results/i.test(bodyText)) {
        continue;
      }

      throw new Error(`Search did not expose a document link for query: ${term}`);
    }

    const href = await documentLink.getAttribute('href');
    if (!href) {
      continue;
    }

    const documentUrl = new URL(href, page.url()).toString();
    await page.goto(documentUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    return;
  }

  throw new Error('Search result did not expose a document link');
}

async function openAcmDocumentPage(page, title) {
  const searchTerms = [title, simplifyTitleForSearch(title)].filter((term, index, array) => {
    return term && array.indexOf(term) === index;
  });

  for (const term of searchTerms) {
    const searchUrl = `https://dl.acm.org/action/doSearch?AllField=${encodeURIComponent(term)}`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    const resultLink = page
      .locator('h5.issue-item__title a, .search__item .issue-item__title a, a[href^="/doi/"]')
      .first();

    try {
      await resultLink.waitFor({ state: 'attached', timeout: 20000 });
    } catch {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      if (/no results|0 results|did not match any documents/i.test(bodyText)) {
        continue;
      }

      throw new Error(`Search did not expose a document link for query: ${term}`);
    }

    const href = await resultLink.getAttribute('href');
    if (!href || href.includes('/doi/pdf/')) {
      continue;
    }

    const documentUrl = new URL(href, page.url()).toString();
    await page.goto(documentUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    return;
  }

  throw new Error('Search result did not expose a document link');
}

async function fetchPdfBytes(context, page) {
  if (provider === 'acm') {
    return fetchAcmPdfBytes(context, page);
  }

  return fetchIeeePdfBytes(context, page);
}

async function fetchIeeePdfBytes(context, page) {
  const arnumber = extractArnumber(page.url()) || extractArnumber(await page.content());
  if (!arnumber) {
    throw new Error('Could not determine article number from document page');
  }

  const wrapperUrl = `https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=${arnumber}`;
  const directUrl = `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${arnumber}&ref=`;

  for (const url of [directUrl, wrapperUrl]) {
    const response = await context.request.get(url);

    if (!response.ok()) {
      continue;
    }

    const contentType = response.headers()['content-type'] || '';

    if (contentType.includes('application/pdf')) {
      return await response.body();
    }

    const html = await response.text();
    const iframeSrc = extractIframeSrc(html);

    if (!iframeSrc) {
      continue;
    }

    const pdfUrl = new URL(iframeSrc, url).toString();
    const pdfResponse = await context.request.get(pdfUrl);

    if (!pdfResponse.ok()) {
      continue;
    }

    const pdfContentType = pdfResponse.headers()['content-type'] || '';
    if (pdfContentType.includes('application/pdf')) {
      return await pdfResponse.body();
    }
  }

  throw new Error(`Could not retrieve PDF bytes for arnumber ${arnumber}`);
}

function extractAcmDoi(value) {
  if (!value) {
    return null;
  }

  const match = value.match(/\/doi\/(?:abs\/|full\/|pdf\/)?(10\.\d{4,9}\/[^\s?#"]+)/i);
  return match ? match[1] : null;
}

async function fetchAcmPdfBytes(context, page) {
  const currentUrl = page.url();
  const pageHtml = await page.content();
  const doi = extractAcmDoi(currentUrl) || extractAcmDoi(pageHtml);
  const pdfLink = page.locator('a[href*="/doi/pdf/"]').first();
  let pdfUrl = '';

  if (await pdfLink.count()) {
    const href = await pdfLink.getAttribute('href');
    if (href) {
      pdfUrl = new URL(href, currentUrl).toString();
    }
  }

  if (!pdfUrl && doi) {
    pdfUrl = `https://dl.acm.org/doi/pdf/${doi}`;
  }

  if (!pdfUrl) {
    throw new Error('Could not determine ACM PDF URL from document page');
  }

  for (const candidate of [pdfUrl, `${pdfUrl}?download=true`]) {
    const response = await context.request.get(candidate, { timeout: 45000 });
    if (!response.ok()) {
      continue;
    }

    const contentType = response.headers()['content-type'] || '';
    if (contentType.includes('application/pdf')) {
      return await response.body();
    }
  }

  throw new Error(`Could not retrieve ACM PDF bytes from ${pdfUrl}`);
}

async function main() {
  let titles = await readTitlesFromCsv(csvPath);

  if (TEST_NUMBER) {
    titles = titles.filter((entry, index) => {
      const fallbackNumber = String(index + 1);
      return (entry.number || fallbackNumber) === TEST_NUMBER;
    });
  } else if (TEST_TITLE) {
    const normalizedTestTitle = normalizeText(TEST_TITLE);
    titles = titles.filter((entry) => normalizeText(entry.title) === normalizedTestTitle);
  }

  if (MAX_PAPERS > 0) {
    titles = titles.slice(0, MAX_PAPERS);
  }

  if (!titles.length) {
    throw new Error('No titles selected. Check CSV_PATH, TEST_NUMBER, TEST_TITLE, or MAX_PAPERS.');
  }

  console.log(`Input CSV: ${csvPath}`);
  console.log(`Provider: ${provider}`);
  console.log(`Download directory: ${downloadsDir}`);
  console.log(`Titles selected: ${titles.length}`);
  if (attachToChrome) {
    console.log(`Attach target: ${attachToChrome}`);
  }
  if (browserChannel) {
    console.log(`Browser channel: ${browserChannel}`);
  }
  if (!attachToChrome) {
    console.log(`User data directory: ${userDataDir}`);
  }

  let browser;
  let context;

  if (attachToChrome) {
    browser = await chromium.connectOverCDP(attachToChrome);
    [context] = browser.contexts();
    if (!context) {
      throw new Error('No browser context found on attached Chrome instance');
    }
  } else {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      acceptDownloads: true,
      channel: browserChannel || undefined,
      slowMo: slowMo > 0 ? slowMo : undefined
    });
  }

  try {
    const page = context.pages()[0] || await context.newPage();

    // STEP 1: Login manually
    if (attachToChrome) {
      console.log(`👉 Use the attached Chrome session for ${provider.toUpperCase()} login/access, then leave it open.`);
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(15000);
    } else {
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
      console.log(`👉 Log in with your ${provider.toUpperCase()} account/session...`);
      await page.waitForTimeout(180000);
    }

    for (const entry of titles) {
      const title = entry.title;
      console.log(`Processing: ${title}`);

      try {
        const filename = sanitizeFilename(title);
        const filePath = path.join(downloadsDir, filename);

        if (await hasValidExistingPdf(filePath)) {
          console.log(`⏭️ Skipping existing PDF: ${filename}`);
          continue;
        }

        await openDocumentPage(page, entry);
        const pdfBytes = await fetchPdfBytes(context, page);
        await fs.promises.writeFile(filePath, pdfBytes);

        console.log(`✅ Downloaded: ${filename}`);

        // Slow down (VERY important)
        await page.waitForTimeout(6000);
      } catch (err) {
        console.log(`❌ Failed: ${title}`);
        console.log(`   ${err.message}`);
      }
    }
  } finally {
    if (attachToChrome) {
      await browser.close();
    } else {
      await context.close();
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error:', err);
    process.exitCode = 1;
  });
}

module.exports = { main };
