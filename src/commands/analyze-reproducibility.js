require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { PDFParse } = require('pdf-parse');
const csv = require('csv-parser');
const { createObjectCsvWriter } = require('csv-writer');
const ExcelJS = require('exceljs');
const stringSimilarity = require('string-similarity');
const OpenAI = require('openai');
const { csvDir, outputDir, downloadsRoot } = require('../lib/project-paths');

const CSV_DIR = csvDir;
const DEFAULT_TITLE_CSV_PATH = path.join(CSV_DIR, 'ieee_vr_2025_all_223_titles.csv');
const TITLE_CSV_PATH = path.resolve(process.env.TITLE_CSV_PATH || process.env.CSV_PATH || DEFAULT_TITLE_CSV_PATH);
const OUTPUT_DIR = path.resolve(process.env.OUTPUT_DIR || outputDir);
const INPUT_BASENAME = path.basename(TITLE_CSV_PATH, path.extname(TITLE_CSV_PATH));
const DEFAULT_DOWNLOADS_ROOT = downloadsRoot;
const DEFAULT_PDF_DIR = TITLE_CSV_PATH === DEFAULT_TITLE_CSV_PATH
  ? DEFAULT_DOWNLOADS_ROOT
  : path.join(DEFAULT_DOWNLOADS_ROOT, INPUT_BASENAME);
const PDF_DIR = path.resolve(process.env.PDF_DIR || DEFAULT_PDF_DIR);
const DEFAULT_OUTPUT_PREFIX = TITLE_CSV_PATH === DEFAULT_TITLE_CSV_PATH ? '' : INPUT_BASENAME;
const OUTPUT_PREFIX = String(process.env.OUTPUT_PREFIX || DEFAULT_OUTPUT_PREFIX).trim();

function buildOutputFilename(baseName) {
  return OUTPUT_PREFIX ? `${OUTPUT_PREFIX}_${baseName}` : baseName;
}

const OUTPUT_CSV_PATH = path.join(OUTPUT_DIR, buildOutputFilename('reproducibility_analysis.csv'));
const OUTPUT_XLSX_PATH = path.join(OUTPUT_DIR, buildOutputFilename('reproducibility_analysis.xlsx'));
const UNMATCHED_CSV_PATH = path.join(OUTPUT_DIR, buildOutputFilename('unmatched_titles.csv'));

const MODEL = process.env.OPENAI_MODEL || 'gpt-5.5';
const MATCH_THRESHOLD = Number(process.env.MATCH_THRESHOLD || '0.58');
const API_MAX_RETRIES = Number(process.env.API_MAX_RETRIES || '3');
const API_RETRY_BASE_MS = Number(process.env.API_RETRY_BASE_MS || '2000');
const MAX_FULL_TEXT_CHARS = Number(process.env.MAX_FULL_TEXT_CHARS || '120000');
const MAX_TRIMMED_TEXT_CHARS = Number(process.env.MAX_TRIMMED_TEXT_CHARS || '70000');
const OPENAI_REQUEST_DELAY_MS = Number(process.env.OPENAI_REQUEST_DELAY_MS || '25000');
const TEST_NUMBER = (process.env.TEST_NUMBER || '').trim();
const TEST_TITLE = (process.env.TEST_TITLE || '').trim();
const MAX_PAPERS = Number(process.env.MAX_PAPERS || '0');
const RATE_LIMIT_MAX_RETRIES = 4;

let lastSuccessfulApiCallAt = 0;

const OUTPUT_HEADERS = [
  { id: '#', title: '#' },
  { id: 'Paper Name', title: 'Paper Name' },
  { id: 'Paper Topic', title: 'Paper Topic' },
  { id: 'Replication Package (Y/N)', title: 'Replication Package (Y/N)' },
  { id: 'URL to Repo (if yes)', title: 'URL to Repo (if yes)' },
  { id: 'Replicable from Description (Y/N)', title: 'Replicable from Description (Y/N)' },
  { id: 'Justification', title: 'Justification' }
];

const UNMATCHED_HEADERS = [
  { id: 'Number', title: 'Number' },
  { id: 'Source CSV Paper Title', title: 'Source CSV Paper Title' },
  { id: 'Best Candidate PDF', title: 'Best Candidate PDF' },
  { id: 'Match Score', title: 'Match Score' },
  { id: 'Reason', title: 'Reason' }
];

const RESPONSE_SCHEMA = {
  name: 'reproducibility_analysis',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      paperTopic: { type: 'string' },
      replicationPackage: { type: 'string', enum: ['Y', 'N'] },
      urlToRepo: { type: 'string' },
      replicableFromDescription: { type: 'string', enum: ['Y', 'N'] },
      justification: { type: 'string' }
    },
    required: [
      'paperTopic',
      'replicationPackage',
      'urlToRepo',
      'replicableFromDescription',
      'justification'
    ]
  }
};

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

function ensureOutputDir() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

function ensurePdfDir() {
  fs.mkdirSync(PDF_DIR, { recursive: true });
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value) {
  return normalizeText(value)
    .split(' ')
    .filter(Boolean);
}

function toFileStem(filename) {
  return path.basename(filename, path.extname(filename));
}

function buildMatchScore(title, pdfFilename) {
  const normalizedTitle = normalizeText(title);
  const normalizedFile = normalizeText(toFileStem(pdfFilename));
  const titleTokens = tokenize(title);
  const fileTokens = tokenize(toFileStem(pdfFilename));
  const titleSet = new Set(titleTokens);
  const fileSet = new Set(fileTokens);
  const commonCount = titleTokens.filter((token) => fileSet.has(token)).length;
  const tokenRecall = titleTokens.length ? commonCount / titleTokens.length : 0;
  const tokenPrecision = fileTokens.length ? commonCount / fileTokens.length : 0;
  const tokenF1 = tokenRecall + tokenPrecision === 0
    ? 0
    : (2 * tokenRecall * tokenPrecision) / (tokenRecall + tokenPrecision);
  const dice = stringSimilarity.compareTwoStrings(normalizedTitle, normalizedFile);

  let containmentBonus = 0;
  if (normalizedFile.includes(normalizedTitle) || normalizedTitle.includes(normalizedFile)) {
    containmentBonus = 0.12;
  } else if (normalizedTitle.startsWith(normalizedFile) || normalizedFile.startsWith(normalizedTitle)) {
    containmentBonus = 0.08;
  }

  return Math.min(1, (dice * 0.6) + (tokenF1 * 0.4) + containmentBonus);
}

function selectBestPdfMatch(title, availablePdfFiles) {
  if (!availablePdfFiles.length) {
    return null;
  }

  const scored = availablePdfFiles.map((pdfFile) => ({
    pdfFile,
    score: buildMatchScore(title, pdfFile)
  }));

  scored.sort((a, b) => b.score - a.score);
  return scored[0];
}

function sanitizeMultiline(value) {
  return String(value || '')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractUrls(text) {
  const matches = String(text || '').match(/https?:\/\/[^\s)>\]]+/g) || [];
  return [...new Set(matches.map((url) => url.replace(/[.,;:]+$/, '')))];
}

function cleanExtractedText(text) {
  return String(text || '')
    .replace(/\u0000/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractRelevantSections(fullText) {
  const cleaned = cleanExtractedText(fullText);
  if (cleaned.length <= MAX_FULL_TEXT_CHARS) {
    return cleaned;
  }

  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  const headingPatterns = [
    /^abstract$/i,
    /^introduction$/i,
    /^related work$/i,
    /^method(?:s|ology)?$/i,
    /^system$/i,
    /^implementation$/i,
    /^experiment(?:s|al setup)?$/i,
    /^evaluation$/i,
    /^results?$/i,
    /^discussion$/i,
    /^limitations?$/i,
    /^appendi(?:x|ces)$/i,
    /^supplementary material$/i,
    /^data availability$/i,
    /^code availability$/i,
    /^references$/i
  ];

  const selected = [];
  selected.push(lines.slice(0, 80).join('\n'));

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!headingPatterns.some((pattern) => pattern.test(line))) {
      continue;
    }

    const chunk = [line];
    let cursor = index + 1;
    let linesAdded = 0;

    while (cursor < lines.length && linesAdded < 160) {
      const current = lines[cursor];
      if (headingPatterns.some((pattern) => pattern.test(current))) {
        break;
      }
      chunk.push(current);
      cursor += 1;
      linesAdded += 1;
    }

    selected.push(chunk.join('\n'));
  }

  const urlLines = lines.filter((line) => /https?:\/\//i.test(line));
  if (urlLines.length) {
    selected.push('URL Lines\n' + urlLines.join('\n'));
  }

  const merged = sanitizeMultiline(selected.join('\n\n'));
  if (merged.length <= MAX_TRIMMED_TEXT_CHARS) {
    return merged;
  }

  return merged.slice(0, MAX_TRIMMED_TEXT_CHARS);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeaderValue(headers, key) {
  if (!headers) {
    return null;
  }

  if (typeof headers.get === 'function') {
    return headers.get(key);
  }

  const normalizedKey = key.toLowerCase();
  for (const [headerKey, headerValue] of Object.entries(headers)) {
    if (String(headerKey).toLowerCase() === normalizedKey) {
      return headerValue;
    }
  }

  return null;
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

  return {
    Number: String(number).trim(),
    'Paper Title': title
  };
}

function getRetryAfterMs(error) {
  const retryAfterValue =
    getHeaderValue(error?.headers, 'retry-after') ||
    getHeaderValue(error?.response?.headers, 'retry-after');

  if (!retryAfterValue) {
    return null;
  }

  const numericSeconds = Number(retryAfterValue);
  if (!Number.isNaN(numericSeconds) && numericSeconds > 0) {
    return numericSeconds * 1000;
  }

  const retryDateMs = Date.parse(retryAfterValue);
  if (Number.isNaN(retryDateMs)) {
    return null;
  }

  return Math.max(0, retryDateMs - Date.now());
}

function isRateLimitError(error) {
  return error?.status === 429 || error?.response?.status === 429;
}

function getRateLimitWaitMs(error, retryNumber) {
  const retryAfterMs = getRetryAfterMs(error);
  if (retryAfterMs) {
    return retryAfterMs;
  }

  return retryNumber * 30000;
}

async function enforceRequestDelayBeforeApiCall() {
  if (!lastSuccessfulApiCallAt) {
    return;
  }

  const elapsedMs = Date.now() - lastSuccessfulApiCallAt;
  const waitMs = OPENAI_REQUEST_DELAY_MS - elapsedMs;

  if (waitMs > 0) {
    console.log(`  Waiting ${Math.ceil(waitMs / 1000)} seconds before next API call...`);
    await delay(waitMs);
  }
}

async function readCsvRows(csvPath) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(csvPath)
      .pipe(csv())
      .on('data', (row) => rows.push(row))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

async function loadTitles() {
  const rows = await readCsvRows(TITLE_CSV_PATH);
  return rows
    .map((row, index) => extractPaperRecord(row, index))
    .filter(Boolean)
    .sort((a, b) => {
      const aNum = Number(a.Number);
      const bNum = Number(b.Number);

      if (!Number.isNaN(aNum) && !Number.isNaN(bNum)) {
        return aNum - bNum;
      }

      return a.Number.localeCompare(b.Number, undefined, { numeric: true, sensitivity: 'base' });
    });
}

async function loadExistingOutputRows() {
  if (!fs.existsSync(OUTPUT_CSV_PATH)) {
    return [];
  }
  return readCsvRows(OUTPUT_CSV_PATH);
}

async function loadExistingUnmatchedRows() {
  if (!fs.existsSync(UNMATCHED_CSV_PATH)) {
    return [];
  }
  return readCsvRows(UNMATCHED_CSV_PATH);
}

function buildProcessedSet(rows) {
  return new Set(
    rows
      .filter((row) => {
        const replicationDecision = String(row['Replication Package (Y/N)'] || '').trim().toUpperCase();
        const replicableDecision = String(row['Replicable from Description (Y/N)'] || '').trim().toUpperCase();
        return ['Y', 'N'].includes(replicationDecision) && ['Y', 'N'].includes(replicableDecision);
      })
      .map((row) => String(row.Number || row['#'] || '').trim())
      .filter(Boolean)
  );
}

function buildUsedPdfSet(rows) {
  return new Set(
    rows
      .map((row) => String(row['Matched PDF File'] || '').trim())
      .filter(Boolean)
  );
}

async function appendCsvRow(csvPath, headers, row) {
  const writer = createObjectCsvWriter({
    path: csvPath,
    header: headers,
    append: fs.existsSync(csvPath)
  });
  await writer.writeRecords([row]);
}

async function appendExcelRow(row) {
  const workbook = new ExcelJS.Workbook();
  let worksheet;

  if (fs.existsSync(OUTPUT_XLSX_PATH)) {
    await workbook.xlsx.readFile(OUTPUT_XLSX_PATH);
    worksheet = workbook.getWorksheet('Analysis');
  }

  if (!worksheet) {
    worksheet = workbook.addWorksheet('Analysis');
    worksheet.columns = OUTPUT_HEADERS.map((header) => ({
      header: header.title,
      key: header.id,
      width: 28
    }));
  }

  worksheet.addRow(row);
  await workbook.xlsx.writeFile(OUTPUT_XLSX_PATH);
}

async function extractPdfText(pdfPath) {
  const buffer = await fs.promises.readFile(pdfPath);
  const parser = new PDFParse({ data: buffer });
  try {
    const parsed = await parser.getText();
    return cleanExtractedText(parsed.text || '');
  } finally {
    await parser.destroy();
  }
}

function getResponseText(response) {
  if (typeof response.output_text === 'string' && response.output_text.trim()) {
    return response.output_text.trim();
  }

  const parts = [];
  for (const item of response.output || []) {
    for (const content of item.content || []) {
      if (content.type === 'output_text' && content.text) {
        parts.push(content.text);
      }
    }
  }
  return parts.join('\n').trim();
}

function parseModelJson(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error('No JSON object found in model response');
    }
    return JSON.parse(match[0]);
  }
}

function validateAnalysisShape(data) {
  const requiredKeys = [
    'paperTopic',
    'replicationPackage',
    'urlToRepo',
    'replicableFromDescription',
    'justification'
  ];

  for (const key of requiredKeys) {
    if (!(key in data)) {
      throw new Error(`Missing key in model response: ${key}`);
    }
  }

  if (!['Y', 'N'].includes(data.replicationPackage)) {
    throw new Error('replicationPackage must be Y or N');
  }
  if (!['Y', 'N'].includes(data.replicableFromDescription)) {
    throw new Error('replicableFromDescription must be Y or N');
  }
  if (data.replicationPackage === 'N' && data.urlToRepo !== 'N/A') {
    throw new Error('urlToRepo must be N/A when replicationPackage is N');
  }
  if (data.replicationPackage === 'Y' && !/^https?:\/\//i.test(data.urlToRepo)) {
    throw new Error('urlToRepo must be a URL when replicationPackage is Y');
  }

  return data;
}

async function analyzePaperWithRetry(payload) {
  let lastError;
  const maxAttempts = Math.max(API_MAX_RETRIES, RATE_LIMIT_MAX_RETRIES);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const developerPrompt = [
        'You are evaluating one conference paper for reproducibility and replicability.',
        'Use only the extracted PDF text supplied in the prompt.',
        'Do not use external knowledge, assumptions, prior knowledge, or web search.',
        'If evidence is not explicit in the paper text, treat it as absent.',
        'If uncertain, choose N.',
        'Paper Topic must be one concise sentence based only on the paper text.',
        'Justification must be concise and about 3 to 5 sentences.',
        'If replicationPackage is N, urlToRepo must be exactly "N/A".',
        'Return valid JSON only.'
      ].join(' ');

      const userPrompt = [
        `Official source title: ${payload.paperTitle}`,
        '',
        'Decide both of the following strictly from the extracted PDF text:',
        '1. Replication Package = Y only if the paper explicitly provides a direct repository, dataset, code, or downloadable artifact intended for reproduction.',
        'If Replication Package = Y, include the direct code, dataset, artifact, or repository URL in urlToRepo.',
        'If Replication Package = N, urlToRepo must be exactly "N/A".',
        '2. Replicable from Description = Y only if a different research team could reasonably recreate the experiment, system, prototype, or analysis using only the paper description.',
        '',
        'Do not give credit for vague supplementary mentions, a DOI alone, citations alone, or a project site without explicit downloadable artifacts.',
        '',
        'Extracted PDF text follows.',
        '',
        '===== BEGIN PAPER TEXT =====',
        payload.paperText,
        '===== END PAPER TEXT =====',
        '',
        'URLs found anywhere in the full extracted text:',
        payload.urls.length ? payload.urls.join('\n') : 'None found'
      ].join('\n');

      await enforceRequestDelayBeforeApiCall();

      const response = await client.responses.create({
        model: MODEL,
        input: [
          {
            role: 'developer',
            content: [{ type: 'input_text', text: developerPrompt }]
          },
          {
            role: 'user',
            content: [{ type: 'input_text', text: userPrompt }]
          }
        ],
        max_output_tokens: 1200,
        text: {
          format: {
            type: 'json_schema',
            ...RESPONSE_SCHEMA
          }
        }
      });

      lastSuccessfulApiCallAt = Date.now();
      const rawText = getResponseText(response);
      const parsed = validateAnalysisShape(parseModelJson(rawText));
      return { parsed, rawText };
    } catch (error) {
      lastError = error;

      if (isRateLimitError(error)) {
        if (attempt < RATE_LIMIT_MAX_RETRIES) {
          const waitMs = getRateLimitWaitMs(error, attempt);
          console.warn(
            `  Rate limit hit. Waiting ${Math.ceil(waitMs / 1000)} seconds before retry ${attempt}/${RATE_LIMIT_MAX_RETRIES}...`
          );
          await delay(waitMs);
          continue;
        }
      } else if (attempt < API_MAX_RETRIES) {
        const waitMs = API_RETRY_BASE_MS * (2 ** (attempt - 1));
        console.warn(`  API attempt ${attempt}/${API_MAX_RETRIES} failed. Retrying in ${waitMs}ms.`);
        await delay(waitMs);
        continue;
      }

      break;
    }
  }

  throw lastError;
}

function buildErrorRow(number, title, message) {
  return {
    '#': number,
    'Paper Name': title,
    'Paper Topic': 'N/A',
    'Replication Package (Y/N)': 'ERROR',
    'URL to Repo (if yes)': 'N/A',
    'Replicable from Description (Y/N)': 'ERROR',
    Justification: sanitizeMultiline(message)
  };
}

function buildSuccessRow(number, title, analysis) {
  return {
    '#': number,
    'Paper Name': title,
    'Paper Topic': sanitizeMultiline(analysis.paperTopic),
    'Replication Package (Y/N)': analysis.replicationPackage,
    'URL to Repo (if yes)': sanitizeMultiline(analysis.urlToRepo),
    'Replicable from Description (Y/N)': analysis.replicableFromDescription,
    Justification: sanitizeMultiline(analysis.justification)
  };
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is missing. Add it to your .env file.');
  }

  ensureOutputDir();
  ensurePdfDir();

  console.log(`Input CSV: ${TITLE_CSV_PATH}`);
  console.log(`PDF directory: ${PDF_DIR}`);
  console.log(`Output CSV: ${OUTPUT_CSV_PATH}`);

  let titles = await loadTitles();

  if (TEST_NUMBER) {
    titles = titles.filter((row) => String(row.Number).trim() === TEST_NUMBER);
  } else if (TEST_TITLE) {
    const normalizedTestTitle = normalizeText(TEST_TITLE);
    titles = titles.filter((row) => normalizeText(row['Paper Title']) === normalizedTestTitle);
  }

  if (MAX_PAPERS > 0) {
    titles = titles.slice(0, MAX_PAPERS);
  }

  if (!titles.length) {
    throw new Error('No titles selected. Check TEST_NUMBER, TEST_TITLE, or MAX_PAPERS.');
  }
  const existingOutputRows = await loadExistingOutputRows();
  const existingUnmatchedRows = await loadExistingUnmatchedRows();
  const processedNumbers = buildProcessedSet(existingOutputRows);
  const usedPdfFiles = buildUsedPdfSet(existingOutputRows);
  const unmatchedNumbers = new Set(existingUnmatchedRows.map((row) => String(row.Number).trim()));

  const allPdfFiles = (await fs.promises.readdir(PDF_DIR))
    .filter((file) => file.toLowerCase().endsWith('.pdf'))
    .sort((a, b) => a.localeCompare(b));

  const stats = {
    totalTitles: titles.length,
    totalPdfs: allPdfFiles.length,
    processed: 0,
    skipped: 0,
    unmatched: 0,
    errors: 0
  };

  for (let index = 0; index < titles.length; index += 1) {
    const row = titles[index];
    const number = String(row.Number).trim();
    const paperTitle = row['Paper Title'];

    if (processedNumbers.has(number)) {
      stats.skipped += 1;
      continue;
    }

    console.log(`Processing ${index + 1}/${titles.length}: ${paperTitle}`);

    const availablePdfFiles = allPdfFiles.filter((file) => !usedPdfFiles.has(file));
    const match = selectBestPdfMatch(paperTitle, availablePdfFiles);

    if (!match || match.score < MATCH_THRESHOLD) {
      stats.unmatched += 1;
      console.log(`  Missing/unmatched title`);
      console.log(`  Best candidate: ${match ? match.pdfFile : 'None'}`);
      console.log(`  Match score: ${match ? match.score.toFixed(3) : 'N/A'}`);

      if (!unmatchedNumbers.has(number)) {
        await appendCsvRow(UNMATCHED_CSV_PATH, UNMATCHED_HEADERS, {
          Number: number,
          'Source CSV Paper Title': paperTitle,
          'Best Candidate PDF': match ? match.pdfFile : '',
          'Match Score': match ? match.score.toFixed(3) : '',
          Reason: match
            ? `Best score below threshold ${MATCH_THRESHOLD.toFixed(2)}`
            : 'No candidate PDF available'
        });
        unmatchedNumbers.add(number);
      }

      continue;
    }

    const matchedPdfFile = match.pdfFile;
    const matchScore = match.score;
    const pdfPath = path.join(PDF_DIR, matchedPdfFile);

    console.log(`  Matched PDF filename: ${matchedPdfFile}`);
    console.log(`  Match score: ${matchScore.toFixed(3)}`);

    try {
      const fullText = await extractPdfText(pdfPath);
      if (!fullText) {
        throw new Error('PDF extraction produced no text');
      }

      const urls = extractUrls(fullText);
      const analysisText = extractRelevantSections(fullText);
      const { parsed } = await analyzePaperWithRetry({
        paperTitle,
        paperText: analysisText,
        urls
      });

      const outputRow = buildSuccessRow(number, paperTitle, parsed);
      await appendCsvRow(OUTPUT_CSV_PATH, OUTPUT_HEADERS, outputRow);
      await appendExcelRow(outputRow);

      console.log('  Saved result');
      stats.processed += 1;
      processedNumbers.add(number);
      usedPdfFiles.add(matchedPdfFile);
    } catch (error) {
      const errorRow = buildErrorRow(number, paperTitle, error.message || String(error));
      await appendCsvRow(OUTPUT_CSV_PATH, OUTPUT_HEADERS, errorRow);
      await appendExcelRow(errorRow);

      console.log(`  Error saved: ${error.message || String(error)}`);
      stats.errors += 1;
      processedNumbers.add(number);
      usedPdfFiles.add(matchedPdfFile);
    }
  }

  console.log('');
  console.log(`Total titles in CSV: ${stats.totalTitles}`);
  console.log(`Total PDFs found: ${stats.totalPdfs}`);
  console.log(`Total processed: ${stats.processed}`);
  console.log(`Total skipped because already completed: ${stats.skipped}`);
  console.log(`Total unmatched: ${stats.unmatched}`);
  console.log(`Total errors: ${stats.errors}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error:', error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };
