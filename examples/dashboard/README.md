# Muad'Dib Offline Web Dashboard

A single static HTML file ([index.html](./index.html)) with **no build step** and **zero external network requests**. Open it directly in any modern browser from disk (`file://`) to visualize your opt-in `~/.muaddib/journal.jsonl` locally.

## Features

- **File picker & drag-and-drop:** Reads `journal.jsonl` client-side using the browser's `FileReader` API—nothing is ever uploaded or sent over the network.
- **Inline SVG charts (zero external JS/CSS/fonts):**
  - 7-day Sessions & Watch Minutes grouped bar chart
  - Alert Frequency & 7-day Trend horizontal bar chart (`increasing` / `decreasing` / `stable`)
  - Tracked Goals timeline spanning `first_seen` to `last_seen` with `days_active` and mention table
- **Offline demo button:** Click **Load Sample Demo Data** inside the page to preview all charts before enabling `MUADDIB_JOURNAL=1`.

## Usage

1. Enable Muad'Dib's opt-in local journal (`MUADDIB_JOURNAL=1`) so `~/.muaddib/journal.jsonl` records sanitized sessions, alerts, and goals.
2. Double-click [index.html](./index.html) (or open it in Chrome/Edge/Firefox).
3. Drag `~/.muaddib/journal.jsonl` onto the dropzone or click **Choose journal.jsonl**.
