// Runs against the same production preview as screenshots, without an SSH server.
export async function checkWorkspace(browser, baseUrl) {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => { window.__anixopsE2eTerminals = new Map(); });
  const host = page.getByRole("button", { name: /prod-web-01/ }).first();
  const terminals = page.locator(".xterm-screen:visible");
  const follow = page.getByRole("button", { name: "跟随终端目录", exact: true });
  // Until the first shell report this same control offers to enable the
  // integration. Wait for its actual action, not simply for a mounted button.
  const ready = follow.and(page.locator('[aria-description="文件面板会跟随终端的当前目录"]'));
  const checkPath = (path) => page.waitForFunction((path) =>
    [...document.querySelectorAll("input")].some((el) => el.offsetWidth && el.value === path), path);
  const cd = async (path, screen = terminals.first()) => {
    await screen.click();
    await ready.and(page.locator('[aria-pressed="true"]')).waitFor();
    await page.keyboard.type("cd " + path);
    await page.keyboard.press("Enter");
    await checkPath(path);
  };
  try {
    await page.goto(baseUrl + "/?lang=zh&integration=1");
    await host.dblclick();
    await terminals.first().waitFor();
    await page.keyboard.press("Control+Shift+E");
    await ready.click();
    await cd("/home/deploy/app");
    // Measure the actual xterm grid after opening the file browser.
    await page.getByRole("button", { name: "展开监控", exact: true }).first().waitFor();
    await page.waitForFunction(() => [...window.__anixopsE2eTerminals.values()][0]?.cols >= 80);
    await page.keyboard.press("Control+Shift+S");
    await host.click({ modifiers: ["Control"] });
    await page.getByRole("tab").nth(1).waitFor();
    await terminals.first().waitFor();
    await page.keyboard.press("Control+Shift+E");
    await follow.waitFor();
    await cd("/home/deploy/logs");
    await page.getByRole("tab").first().click();
    await checkPath("/home/deploy/app");

    // Changing focus within a split also changes which folder is followed.
    await page.keyboard.press("Control+Shift+D");
    await terminals.nth(1).waitFor();
    await cd("/home/deploy/logs", terminals.nth(1));
    await terminals.first().click();
    await checkPath("/home/deploy/app");
    console.log("Workspace passed: same-host tabs, focused split, 80-column layout");
  } finally {
    await page.close();
  }
}
