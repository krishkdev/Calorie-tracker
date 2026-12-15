"""Run with Python Playwright and Chromium after npm ci && npm run build."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
from threading import Thread
from playwright.sync_api import sync_playwright


def demonstrate(page):
    def click(label):
        page.get_by_text(label, exact=True).first.click()

    click("Continue")
    click("Continue")
    click("Start tracking")
    page.get_by_role("navigation").first.wait_for()
    page.evaluate("navigator.serviceWorker.ready.then(() => true)")
    page.reload()
    page.get_by_role("navigation").first.wait_for()
    page.context.set_offline(True)
    page.reload()
    page.get_by_role("navigation").first.wait_for()
    click("Log your first meal")
    click("Add manually")
    page.get_by_label("Food name").fill("Test pear")
    click("0 kcal")
    page.get_by_label("kcal", exact=True).fill("100")
    click("Save entry")
    page.get_by_text("Test pear", exact=True).first.wait_for()
    page.reload()
    page.get_by_text("Test pear", exact=True).first.wait_for()
    detail = page.locator(".calorie-detail").inner_text()
    assert detail.startswith("100 of "), detail
    assert not page.evaluate("navigator.onLine")
    print("Offline reload passed:", detail)


if __name__ == "__main__":
    if not Path("dist/sw.js").is_file():
        raise SystemExit("Run from Calorie-tracker after npm run build")
    handler = partial(SimpleHTTPRequestHandler, directory="dist")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
        try:
            page = browser.new_page()
            page.goto(f"http://127.0.0.1:{server.server_port}")
            demonstrate(page)
        finally:
            browser.close()
            server.shutdown()
