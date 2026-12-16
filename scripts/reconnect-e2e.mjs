import assert from "node:assert/strict";

/** Keep replies under test control so early output and late prompts can be
 *  exercised independently, without a daemon or a real SSH connection. */
export async function checkReconnect(browser, baseUrl) {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10000);
  try {
    await page.addInitScript(() => {
      localStorage.setItem("anixops-ssh.monitor-open", "false");
      window.__anixopsE2eTerminals = new Map();
      const test = window.reconnectTest = {
        sessions: [],
        retries: [],
        leftText() {
          const first = window.__anixopsE2eTerminals.values().next().value;
          const buffer = first.buffer.active;
          return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true)).join("\n");
        },
      };
      window.__anixopsE2eSession = {
        async open(_hostId, _cols, _rows, emit) {
          const session = {
            id: crypto.randomUUID(),
            engine: "russh",
            emit,
            input: "",
            write(data) { session.input += data; },
            resize() {},
            close() { session.closed = true; },
            detach() {},
            drop() { emit({ kind: "exit", code: null, reason: "disconnected" }); },
          };
          if (test.hold) {
            await new Promise((resolve, reject) => test.retries.push({ session, resolve, reject }));
          } else {
            test.sessions.push(session);
            emit({ kind: "data", data: "ready\r\n" });
          }
          return session;
        },
      };
    });
    await page.goto(baseUrl + "/?lang=zh");
    await page.getByRole("button", { name: /prod-web-01/ }).first().dblclick();
    const screens = page.locator(".xterm-screen:visible");
    const tab = page.getByRole("tab");
    await tab.locator('[aria-label="已连接"]').waitFor();
    await page.keyboard.press("Control+Shift+D");
    await screens.nth(1).click();
    await tab.locator('[aria-label="已连接"]').waitFor();
    await page.evaluate(() => {
      const t = window.reconnectTest;
      // Development StrictMode also opens and disposes a throwaway session.
      const [left, right] = t.sessions.filter((session) => !session.closed);
      t.right = right;
      t.hold = true;
      right.emit({ kind: "prompted" });
      left.drop();
      window.dispatchEvent(new Event("online"));
    });
    await page.waitForFunction(() => window.reconnectTest.retries.length === 1);
    await page.keyboard.type("keep");
    assert.match(await page.evaluate(() => window.reconnectTest.right.input), /keep/, "retry stole the other pane's input");

    await screens.first().click();
    await page.evaluate(() => {
      window.reconnectTest.retries[0].session.emit({ kind: "data", data: "early diagnostic\r\n" });
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    await tab.locator('[aria-label="正在连接"]').waitFor();
    await page.evaluate(() => window.reconnectTest.retries[0].reject(new Error("connection timed out")));
    await page.waitForFunction(() => window.reconnectTest.leftText().includes("early diagnostic"));
    assert.doesNotMatch(await page.evaluate(() => window.reconnectTest.leftText()), /已重新连接/);

    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => window.reconnectTest.retries.length === 2);
    await page.evaluate(() => {
      const retry = window.reconnectTest.retries[1];
      retry.session.emit({ kind: "prompted" });
      retry.session.emit({ kind: "data", data: "fresh shell\r\n" });
      retry.resolve();
    });
    await tab.locator('[aria-label="已连接"]').waitFor();
    await page.waitForFunction(() => window.reconnectTest.leftText().includes("fresh shell"));
    const text = await page.evaluate(() => window.reconnectTest.leftText());
    assert.equal(text.match(/已重新连接/g)?.length, 1);
    assert.match(text, /early diagnostic.*已重新连接.*fresh shell/s);
    // A prompt before the reply (left) and one after it (right) both
    // require manual intervention on the next disconnect.
    await page.evaluate(() => {
      window.reconnectTest.retries[1].session.drop();
      window.reconnectTest.right.drop();
    });
    await page.getByRole("button", { name: "重新连接", exact: true }).nth(1).waitFor();
    assert.equal(await page.getByRole("button", { name: "立即重连", exact: true }).count(), 0);
    console.log("Reconnect passed: split focus, pending output, failed and successful retries, per-session prompts");
  } finally {
    await page.close();
  }
}
