const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { createObjectCsvWriter } = require('csv-writer');
const { csvDir, browserProfilesDir } = require('../lib/project-paths');

const DEFAULT_OUTPUT_DIR = csvDir;
const proceedingsUrl = String(process.env.PROCEEDINGS_URL || process.argv[2] || '').trim();
const outputDir = path.resolve(process.env.OUTPUT_DIR || DEFAULT_OUTPUT_DIR);
const outputName = String(process.env.OUTPUT_NAME || '').trim();
const browserChannel = String(process.env.BROWSER_CHANNEL || '').trim();
const userDataDir = path.resolve(
  process.env.USER_DATA_DIR || path.join(browserProfilesDir, 'collector')
);
const slowMo = Number(process.env.SLOW_MO || '0');
const attachToChrome = String(process.env.ATTACH_TO_CHROME || '').trim();
const WAIT_AFTER_LOAD_MS = Number(process.env.WAIT_AFTER_LOAD_MS || '5000');

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeFilePart(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function inferProvider(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (host.includes('acm.org')) {
    return 'acm';
  }
  if (host.includes('ieee.org')) {
    return 'ieee';
  }
  if (host.includes('ieeevr.org')) {
    return 'conference';
  }
  return 'generic';
}

function inferOutputName(url, provider) {
  if (outputName) {
    return outputName;
  }

  const parsedUrl = new URL(url);
  const pathParts = parsedUrl.pathname.split('/').filter(Boolean).map(sanitizeFilePart).filter(Boolean);
  const tail = pathParts.slice(-2).join('_') || 'proceedings';
  return `${provider}_${tail}.csv`;
}

function buildAbsoluteUrl(baseUrl, href) {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return '';
  }
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^[0-9]+[\s.:_-]+/, '')
    .trim();
}

function parseLeadingNumber(value) {
  const match = String(value || '').trim().match(/^(\d{1,4})\b/);
  return match ? match[1] : '';
}

async function collectIeeePapers(page) {
  return page.evaluate(() => {
    function textOf(element) {
      return (element?.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function numberFromCard(card) {
      const selectors = [
        '[data-partition="results-list"] .stats-document-abstract-doi',
        '.stats-document-abstract-pubdate',
        '.result-item-bib',
        '.description'
      ];

      for (const selector of selectors) {
        const text = textOf(card.querySelector(selector));
        const match = text.match(/(?:^|\b)(\d{1,4})(?:\b|[.:])/);
        if (match) {
          return match[1];
        }
      }

      return '';
    }

    const seen = new Set();
    const rows = [];
    const candidates = Array.from(
      document.querySelectorAll('a[href*="/document/"], .List-results-items a.result-item-title-link')
    );

    for (const link of candidates) {
      const title = textOf(link);
      const href = link.getAttribute('href') || '';
      if (!title || !href.includes('/document/')) {
        continue;
      }

      const normalized = title.toLowerCase();
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);

      const card =
        link.closest('.List-results-items') ||
        link.closest('.result-item') ||
        link.closest('article') ||
        link.parentElement;

      rows.push({
        number: numberFromCard(card),
        title,
        paperUrl: href
      });
    }

    return rows;
  });
}

async function collectAcmPapers(page) {
  return page.evaluate(() => {
    function textOf(element) {
      return (element?.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function extractNumber(card, title) {
      const numberSelectors = [
        '.issue-item__citation',
        '.issue-item__detail',
        '.issue-item__meta'
      ];

      for (const selector of numberSelectors) {
        const text = textOf(card.querySelector(selector));
        const match = text.match(/(?:^|\b)(\d{1,4})(?:\b|[.:])/);
        if (match) {
          return match[1];
        }
      }

      const titleMatch = title.match(/^(\d{1,4})\b/);
      return titleMatch ? titleMatch[1] : '';
    }

    const seen = new Set();
    const rows = [];
    const cards = Array.from(document.querySelectorAll('.issue-item, .search__item, article'));

    for (const card of cards) {
      const link = card.querySelector('h5.issue-item__title a, .issue-item__title a, a[href^="/doi/"]');
      const href = link?.getAttribute('href') || '';
      const title = textOf(link);

      if (!title || !href.startsWith('/doi/')) {
        continue;
      }

      const normalized = title.toLowerCase();
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);

      rows.push({
        number: extractNumber(card, title),
        title,
        paperUrl: href
      });
    }

    return rows;
  });
}

async function collectGenericPapers(page) {
  return page.evaluate(() => {
    function textOf(element) {
      return (element?.textContent || '').replace(/\s+/g, ' ').trim();
    }

    const seen = new Set();
    const rows = [];
    const links = Array.from(document.querySelectorAll('a[href]'));

    for (const link of links) {
      const title = textOf(link);
      const href = link.getAttribute('href') || '';
      if (!title || title.length < 12 || href.startsWith('#')) {
        continue;
      }

      const normalized = title.toLowerCase();
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);

      rows.push({
        number: '',
        title,
        paperUrl: href
      });
    }

    return rows;
  });
}

async function collectConferenceProgramPapers(page) {
  const bodyText = await page.locator('body').innerText().catch(() => '');
  const lines = bodyText
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  function isMarker(line) {
    return /^\[?input\]?\s*abstract$/i.test(line) || /^abstract$/i.test(line);
  }

  function isMetadata(line) {
    return /^(date|room|session chair|paper presentations)\b/i.test(line) || /^session\s+\d+/i.test(line);
  }

  function looksLikeAuthorLine(line) {
    if (!line) {
      return false;
    }

    if ((line.match(/;/g) || []).length >= 1) {
      return true;
    }

    if ((line.match(/,/g) || []).length >= 3) {
      return true;
    }

    return /\b(university|institute|laboratory|school|college|department|lab|corporation|inc\.|ltd\.|gmbh)\b/i.test(line);
  }

  function isLikelyTitle(line) {
    if (!line) {
      return false;
    }

    if (line.length < 12 || line.length > 260) {
      return false;
    }

    if (!/[A-Za-z]/.test(line)) {
      return false;
    }

    if (isMarker(line) || isMetadata(line) || looksLikeAuthorLine(line)) {
      return false;
    }

    if (/^(papers|session|date|room)\b/i.test(line)) {
      return false;
    }

    return true;
  }

  const rows = [];
  const seen = new Set();

  for (let index = 0; index < lines.length; index += 1) {
    if (!isMarker(lines[index])) {
      continue;
    }

    let title = '';
    for (let cursor = index - 1; cursor >= 0 && cursor >= index - 5; cursor -= 1) {
      const candidate = lines[cursor];
      if (isLikelyTitle(candidate)) {
        title = candidate;
        break;
      }
    }

    if (!title) {
      continue;
    }

    const normalized = normalizeText(title);
    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    rows.push({
      number: '',
      title,
      paperUrl: ''
    });
  }

  return rows;
}

function finalizeRows(rows, baseUrl) {
  const seen = new Set();
  const finalized = [];

  for (const row of rows) {
    const title = cleanTitle(row.title);
    if (!title) {
      continue;
    }

    const normalizedTitle = normalizeText(title);
    if (!normalizedTitle || seen.has(normalizedTitle)) {
      continue;
    }
    seen.add(normalizedTitle);

    const paperUrl = buildAbsoluteUrl(baseUrl, row.paperUrl);
    const number = row.number || parseLeadingNumber(title) || String(finalized.length + 1);

    finalized.push({
      Number: String(number).trim(),
      'Paper Title': title,
      'Paper URL': paperUrl
    });
  }

  return finalized;
}

async function collectPapers(page, provider) {
  if (provider === 'ieee') {
    return collectIeeePapers(page);
  }
  if (provider === 'acm') {
    return collectAcmPapers(page);
  }
  if (provider === 'conference') {
    return collectConferenceProgramPapers(page);
  }
  return collectGenericPapers(page);
}

async function main() {
  if (!proceedingsUrl) {
    throw new Error('Missing proceedings URL. Pass PROCEEDINGS_URL or the URL as the first argument.');
  }

  const provider = inferProvider(proceedingsUrl);
  const filename = inferOutputName(proceedingsUrl, provider);
  const outputPath = path.join(outputDir, filename);

  fs.mkdirSync(outputDir, { recursive: true });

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
      acceptDownloads: false,
      channel: browserChannel || undefined,
      slowMo: slowMo > 0 ? slowMo : undefined
    });
  }

  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(proceedingsUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(WAIT_AFTER_LOAD_MS);

    const rawRows = await collectPapers(page, provider);
    const rows = finalizeRows(rawRows, proceedingsUrl);

    if (!rows.length) {
      throw new Error(`No papers found on page for provider ${provider}. Check selectors or login state.`);
    }

    const writer = createObjectCsvWriter({
      path: outputPath,
      header: [
        { id: 'Number', title: 'Number' },
        { id: 'Paper Title', title: 'Paper Title' },
        { id: 'Paper URL', title: 'Paper URL' }
      ]
    });

    await writer.writeRecords(rows);

    console.log(`Provider: ${provider}`);
    console.log(`Proceedings URL: ${proceedingsUrl}`);
    console.log(`Papers collected: ${rows.length}`);
    console.log(`CSV written: ${outputPath}`);
  } finally {
    if (attachToChrome) {
      await browser.close();
    } else {
      await context.close();
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Failed to collect papers:', error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };
