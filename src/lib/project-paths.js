const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

module.exports = {
  repoRoot,
  csvDir: path.join(repoRoot, 'csv'),
  outputDir: path.join(repoRoot, 'output'),
  downloadsRoot: path.join(repoRoot, 'downloads'),
  browserProfilesDir: path.join(repoRoot, '.browser-profile')
};
