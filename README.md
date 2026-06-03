# XR Reproducibility and Replicability Pipeline

This repository contains the code and derived metadata used to collect XR conference paper titles, retrieve paper PDFs for locally authorized analysis, extract paper text, and generate structured reproducibility/replicability assessments.

## License

This project is released under the MIT License. See [`LICENSE`](./LICENSE).

The project was used to analyze papers from:

- IEEE VR 2025
- IEEE ISMAR 2025
- ACM VRST 2025

## What This Repository Includes

- Conference title CSVs in [`csv/`](./csv)
- Automation scripts for title collection, PDF retrieval, analysis, and summary generation
- Derived analysis outputs in [`output/`](./output)
- Report source files:
  - [`reports/faculty_report_updated.md`](./reports/faculty_report_updated.md)
  - [`reports/faculty_report_overleaf.tex`](./reports/faculty_report_overleaf.tex)
- Topic-summary audit script:
  - [`scripts/compute_topic_summary.py`](./scripts/compute_topic_summary.py)

## What This Repository Does Not Include

This repository does **not** redistribute full-text publisher PDFs.

Downloaded papers from IEEE Xplore and the ACM Digital Library are excluded from version control because they are publisher-hosted copyrighted content and may be subject to license or subscription restrictions. The code can reproduce the workflow for users who have lawful access to those papers, but the paper files themselves should not be published in a public repository.

## Workflow Overview

The workflow has four main stages:

1. Collect paper titles from official conference program or proceedings pages.
2. Retrieve full-text PDFs from IEEE Xplore or ACM Digital Library.
3. Extract paper text and analyze each paper with the OpenAI API.
4. Summarize outputs into conference-level and topic-level results.

## Repository Structure

- [`src/commands/`](./src/commands): main pipeline commands
- [`src/lib/`](./src/lib): shared path and project utilities
- [`scripts/`](./scripts): auxiliary audit scripts
- [`reports/`](./reports): manuscript and faculty report artifacts
- [`csv/`](./csv): collected conference title data
- [`output/`](./output): generated analysis and summary artifacts

## Setup

Install dependencies:

```bash
npm install
```

Create an environment file:

```bash
cp .env.example .env
```

Then add your OpenAI API key to `.env`.

## Environment Variables

The main variables are:

- `OPENAI_API_KEY`: required for analysis
- `OPENAI_MODEL`: model used for structured classification
- `OPENAI_REQUEST_DELAY_MS`: delay between API calls
- `MATCH_THRESHOLD`: threshold for title-to-PDF matching
- `API_MAX_RETRIES`: number of analysis retries
- `API_RETRY_BASE_MS`: retry backoff base
- `MAX_FULL_TEXT_CHARS`: full-text threshold before section trimming
- `MAX_TRIMMED_TEXT_CHARS`: trimmed analysis payload limit

See [`.env.example`](./.env.example) for the current defaults.

## Usage

### 1. Collect titles

```bash
npm run collect -- "https://ieeevr.org/2025/program/papers/"
```

### 2. Download PDFs

```bash
CSV_PATH=csv/ieee_program_papers.csv npm run download
```

### 3. Analyze reproducibility

```bash
CSV_PATH=csv/ieee_program_papers.csv npm run analyze
```

### 4. Generate summaries

```bash
CSV_PATH=csv/ieee_program_papers.csv npm run summarize
```

### 5. Run the full pipeline

```bash
npm run pipeline -- "https://ieeevr.org/2025/program/papers/"
```

## Notes on Access and Reproducibility

- PDF retrieval may require an authenticated browser session with institutional or personal access to IEEE Xplore or ACM Digital Library.
- The workflow processes papers sequentially and writes outputs incrementally so interrupted runs can be resumed.
- Analysis results are derived from extracted paper text and should be treated as structured research outputs rather than a substitute for manual reading.

## Public Release Guidance

If you publish this repository on GitHub, keep the following excluded:

- `.env`
- `downloads/`
- browser profile/session directories
- local office exports such as `.docx`, `.xlsx`, and `.numbers`

That preserves the code and derived metadata needed for transparency without redistributing copyrighted full-text articles.
