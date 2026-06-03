const path = require('path');
const { spawn } = require('child_process');
const { repoRoot, csvDir } = require('../lib/project-paths');

const proceedingsUrl = String(process.env.PROCEEDINGS_URL || process.argv[2] || '').trim();

function inferProvider(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (host.includes('acm.org')) {
    return 'acm';
  }
  return 'ieee';
}

function sanitizeFilePart(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function inferCsvFilename(url) {
  const provider = inferProvider(url);
  const parsedUrl = new URL(url);
  const pathParts = parsedUrl.pathname.split('/').filter(Boolean).map(sanitizeFilePart).filter(Boolean);
  const tail = pathParts.slice(-2).join('_') || 'proceedings';
  return `${provider}_${tail}.csv`;
}

function runNodeScript(scriptName, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repoRoot, 'src', 'commands', scriptName)], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...extraEnv
      }
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${scriptName} exited with code ${code}`));
    });

    child.on('error', reject);
  });
}

async function main() {
  if (!proceedingsUrl) {
    throw new Error('Missing proceedings URL. Pass PROCEEDINGS_URL or the URL as the first argument.');
  }

  const csvFilename = process.env.OUTPUT_NAME || inferCsvFilename(proceedingsUrl);
  const csvPath = path.join(csvDir, csvFilename);
  const provider = process.env.PROVIDER || inferProvider(proceedingsUrl);

  await runNodeScript('collect-papers.js', {
    PROCEEDINGS_URL: proceedingsUrl,
    OUTPUT_NAME: csvFilename
  });

  await runNodeScript('download-papers.js', {
    CSV_PATH: csvPath,
    TITLE_CSV_PATH: csvPath,
    PROVIDER: provider
  });

  await runNodeScript('analyze-reproducibility.js', {
    CSV_PATH: csvPath,
    TITLE_CSV_PATH: csvPath
  });

  await runNodeScript('summarize-reproducibility.js', {
    CSV_PATH: csvPath,
    TITLE_CSV_PATH: csvPath
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Pipeline failed:', error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };
