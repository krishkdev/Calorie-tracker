# Reproduce the local diary demo

Use Node 22 and an empty browser profile. Run `npm ci && npm run build && npm run preview -- --host 127.0.0.1`. Open the printed localhost URL. Use the production build so the service worker is present.

1. Complete onboarding with fictitious values. Add a manual food entry of 100 kcal. Record the remaining calories.
2. Wait until the service worker is active. Reload once online, select Offline in browser network tools, then reload. The diary entry and remaining calories should agree.
3. Add a second 100 kcal entry offline. Check for a 100 kcal change after reload. Delete that entry and check the first remains.
4. Reconnect. Export a backup and check the provider key is blank. Clear only the disposable profile when finished.

The service worker precaches the app shell. IndexedDB stores the diary and settings per origin. Clearing site data can erase them. New barcode lookups and AI require connectivity. No provider key is needed here. Keys in browser storage are readable by scripts on this origin. A configured proxy receives the Authorization header, so use only a trusted endpoint.

Run `npm test` for database, export, UI and mocked provider regressions. In a disposable headless Chromium profile, the production app reopened offline after onboarding. Adding a 100 kcal Test pear offline and reloading offline preserved the entry and showed 100 of 2340 kcal eaten. The second entry, restore and live provider calls were not part of that browser check.

## Automated browser check

With Python Playwright and Chromium available, run `npm ci && npm run build` then `python scripts/offline-demo.py` from the project root. If needed, install Playwright in a temporary virtual environment with `python -m pip install playwright` and `python -m playwright install chromium`. The check starts a loopback server, completes onboarding in a disposable profile, switches offline and verifies a saved 100 kcal entry after reload. It requires no credentials.
