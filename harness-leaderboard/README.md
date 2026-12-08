# Harness leaderboard

A single-file leaderboard page that compares coding-agent harnesses running the
same model (GLM-5.3-Flash) on the same Terminal-Bench 2.1 tasks. Built for Part 1
of the AI Dev NYC 2026 harness workshop
(https://github.com/JoelNiklaus/aidev-harness-workshop).

- `index.html` opens by double-click. Plain HTML, CSS and JavaScript, no build step
  and no external scripts.
- `sample-results.json` is the made-up sample data; the same 15 records are bundled
  inside the page and shown with a `mock` badge.
- As soon as a harness has measured results in the Hugging Face bucket
  `https://huggingface.co/buckets/USER/harness-results/resolve/results.json`, the page
  shows only those for that harness. Set `HF_USER` in `index.html`, or open the page
  with `?user=USER`. The page reads the file once a minute while visible, and on the
  "Read now" button.

Views: top-three cards, pass-rate bars, pass rate against cost scatter, ranking
table with cost per solved task, and a tasks-by-harnesses grid.
