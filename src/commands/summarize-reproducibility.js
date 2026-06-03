const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const { createObjectCsvWriter } = require('csv-writer');
const { csvDir, outputDir } = require('../lib/project-paths');

const DEFAULT_TITLE_CSV_PATH = path.join(csvDir, 'ieee_vr_2025_all_223_titles.csv');
const TITLE_CSV_PATH = path.resolve(process.env.TITLE_CSV_PATH || process.env.CSV_PATH || DEFAULT_TITLE_CSV_PATH);
const OUTPUT_DIR = path.resolve(process.env.OUTPUT_DIR || outputDir);
const INPUT_BASENAME = path.basename(TITLE_CSV_PATH, path.extname(TITLE_CSV_PATH));
const DEFAULT_OUTPUT_PREFIX = TITLE_CSV_PATH === DEFAULT_TITLE_CSV_PATH ? '' : INPUT_BASENAME;
const OUTPUT_PREFIX = String(process.env.OUTPUT_PREFIX || DEFAULT_OUTPUT_PREFIX).trim();

function buildOutputFilename(baseName) {
  return OUTPUT_PREFIX ? `${OUTPUT_PREFIX}_${baseName}` : baseName;
}

const INPUT_CSV_PATH = path.join(OUTPUT_DIR, buildOutputFilename('reproducibility_analysis.csv'));
const OUTPUT_CSV_PATH = path.join(OUTPUT_DIR, buildOutputFilename('reproducibility_summary.csv'));

function readCsvRows(csvPath) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(csvPath)
      .pipe(csv())
      .on('data', (row) => rows.push(row))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

function getValue(row, ...keys) {
  for (const key of keys) {
    if (row[key] !== undefined) {
      return String(row[key]).trim();
    }
  }
  return '';
}

function normalizeDecision(value) {
  return String(value || '').trim().toUpperCase();
}

function percentage(count, total) {
  if (!total) {
    return '0.0%';
  }
  return `${((count / total) * 100).toFixed(1)}%`;
}

async function main() {
  const rows = await readCsvRows(INPUT_CSV_PATH);

  const replicationPackage = (row) => normalizeDecision(
    getValue(row, 'Replication Package (Y/N)', 'Replication Package')
  );
  const replicableFromDescription = (row) => normalizeDecision(
    getValue(row, 'Replicable from Description (Y/N)', 'Replicable from Description')
  );
  const repoUrl = (row) => getValue(row, 'URL to Repo (if yes)');

  const totalRows = rows.length;
  const analyzableRows = rows.filter((row) => {
    const pkg = replicationPackage(row);
    const desc = replicableFromDescription(row);
    return ['Y', 'N'].includes(pkg) && ['Y', 'N'].includes(desc);
  });
  const analyzableTotal = analyzableRows.length;

  const metrics = [
    {
      Metric: 'Total reports in output',
      Count: totalRows,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Analyzable reports',
      Count: analyzableTotal,
      PercentOfAnalyzable: analyzableTotal ? '100.0%' : ''
    },
    {
      Metric: 'Error rows',
      Count: totalRows - analyzableTotal,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Replication package = Y',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'Y').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Replication package = N',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'N').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Replicable from description = Y',
      Count: analyzableRows.filter((row) => replicableFromDescription(row) === 'Y').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Replicable from description = N',
      Count: analyzableRows.filter((row) => replicableFromDescription(row) === 'N').length,
      PercentOfAnalyzable: ''
    }
  ];

  const twoByTwo = [
    {
      Metric: '2x2: package Y and replicable Y',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'Y' && replicableFromDescription(row) === 'Y').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: '2x2: package Y and replicable N',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'Y' && replicableFromDescription(row) === 'N').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: '2x2: package N and replicable Y',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'N' && replicableFromDescription(row) === 'Y').length,
      PercentOfAnalyzable: ''
    },
    {
      Metric: '2x2: package N and replicable N',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'N' && replicableFromDescription(row) === 'N').length,
      PercentOfAnalyzable: ''
    }
  ];

  const other = [
    {
      Metric: 'Distinct repository/artifact URLs',
      Count: new Set(
        analyzableRows
          .map((row) => repoUrl(row))
          .filter((value) => /^https?:\/\//i.test(value))
      ).size,
      PercentOfAnalyzable: ''
    },
    {
      Metric: 'Package Y rows with valid URL',
      Count: analyzableRows.filter((row) => replicationPackage(row) === 'Y' && /^https?:\/\//i.test(repoUrl(row))).length,
      PercentOfAnalyzable: ''
    }
  ];

  const summaryRows = [...metrics, ...twoByTwo, ...other].map((row) => ({
    ...row,
    PercentOfAnalyzable: row.PercentOfAnalyzable || (
      row.Metric === 'Total reports in output'
        ? ''
        : percentage(row.Count, analyzableTotal)
    )
  }));

  const writer = createObjectCsvWriter({
    path: OUTPUT_CSV_PATH,
    header: [
      { id: 'Metric', title: 'Metric' },
      { id: 'Count', title: 'Count' },
      { id: 'PercentOfAnalyzable', title: 'Percent of analyzable reports' }
    ]
  });

  await writer.writeRecords(summaryRows);

  console.log(`Wrote summary to ${OUTPUT_CSV_PATH}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Failed to summarize reproducibility output:', error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };
