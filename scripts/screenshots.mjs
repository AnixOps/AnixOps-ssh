// Captures the UI with preview data in light and dark, for review in CI.
// Usage: node scripts/screenshots.mjs <base-url> <out-dir>
import { checkReconnect } from "./reconnect-e2e.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { checkWorkspace } from "./workspace-e2e.mjs";
import { auditLayout } from "./layout-audit.mjs";

const [baseUrl = "http://localhost:4173", outDir = "screenshots"] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });

// Productivity scenes (paste history, composer, notes, tab groups, the hotkey setting) drive the page with `act(page, { name })`.
const pasteInto = (page, text) =>
  page.evaluate((value) => {
    const data = new DataTransfer();
    data.setData("text", value);
    document.querySelector(".xterm-helper-textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
/** Selects tabs by Ctrl+click, right-clicks the last one and groups them under `title`. */
async function groupTabs(page, { name }, tabs, title, { color } = {}) {
  await page.getByRole("tab", { name: new RegExp(tabs[0]) }).click();
  for (const tab of tabs.slice(1)) await page.getByRole("tab", { name: new RegExp(tab) }).click({ modifiers: ["Control"] });
  await page.getByRole("tab", { name: new RegExp(tabs.at(-1)) }).click({ button: "right" });
  await page.getByRole("menuitem", { name: name("添加到新分组") }).click();
  if (color !== undefined) await page.getByRole("radio").nth(color).click();
  await page.getByRole("textbox", { name: name("分组名称") }).fill(title);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
}
const manyTabs = async (page, count) => {
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Control+Shift+T");
    await page.waitForTimeout(150);
  }
};
const groupedTabs = async (page, helpers, front, locals = 4) => {
  await manyTabs(page, locals);
  await groupTabs(page, helpers, ["prod-db", "staging-api"], "Prod", { color: 6 });
  await groupTabs(page, helpers, ["prod-web-01", "home-nas"], "Dev");
  await (front ? page.getByRole("tab", { name: new RegExp(front) }) : page.getByRole("tab").last()).click();
  await page.waitForTimeout(300);
};

const scenes = [
  { name: "home", query: "" },
  { name: "terminal", query: "", open: ["prod-db", "staging-api", "prod-web-01"], type: ["ls"] },
  {
    name: "split",
    query: "",
    open: ["prod-web-01"],
    panes: ["Control+Shift+D", "Control+Shift+O", "Control+Shift+B"],
    type: ["ls", "df -h"],
  },
  { name: "exited", query: "", open: ["prod-db"], type: ["exit"] },
  { name: "find", query: "", open: ["prod-web-01"], find: "Ubuntu" },
  { name: "local", query: "", local: true, type: ["ls"] },
  { name: "files", query: "", open: ["prod-web-01"], type: ["ls"], files: true },
  { name: "monitor", query: "", open: ["prod-web-01"], type: ["ls"], wait: 13000 },
  { name: "processes", query: "", open: ["prod-web-01"], wait: 4000, clicks: [{ name: "全部进程" }], waitText: "node /srv/app/server.js", wide: true },
  { name: "search", query: "", search: "prod" },
  // Inline images (imgcat's OSC 1337), copy mode (Ctrl+Shift+X; V selects the line) and the
  // smart-selection menu on a path, at the narrowest window too.
  { name: "inline-image", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["imgcat logo.png"], wait: 800, imageLayer: true },
  { name: "copy-mode", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["cat notes.txt"], press: ["Control+Shift+X", "k", "k", "k", "k", "k", "V"], copyPill: true },
  { name: "menu-smart", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["cat notes.txt"], rightClickToken: "/etc/nginx/nginx.conf" },
  // tmux control mode (`tmux -CC` typed in a host's terminal): the window becomes a tab, a split makes a second tmux pane,
  // and the gateway terminal collapses to a status bar. The preview's stand-in tmux answers.
  { name: "tmux-window", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["tmux -CC"], wait: 1500, tmuxTabs: 2 },
  { name: "tmux-panes", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["tmux -CC"], wait: 800, tmuxTabs: 2, tmuxSplit: true, type2: ["ls"] },
  { name: "tmux-gateway", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["tmux -CC"], wait: 1500, tab: "prod-web-01", tmuxTabs: 2 },
  // The app's own right-click menus (never the web view's), at the narrowest window.
  { name: "menu-terminal", query: "", size: { width: 860, height: 520 }, open: ["prod-web-01"], type: ["ls"], waitText: "deploy.sh", waitTextEn: "deploy.sh", rightClick: { css: ".xterm-screen", at: { x: 0.95, y: 0.7 } } },
  { name: "menu-tab", query: "", size: { width: 860, height: 520 }, open: ["prod-db", "staging-api"], rightClick: { role: "tab", name: "prod-db" } },
  // Command marks, timestamps and the toolbelt. `integration=1` makes the preview's shell report prompts,
  // exit codes and folders like the integration script; `make` takes a moment and fails.
  { name: "marks", query: "integration=1", open: ["prod-web-01"], type: ["ls", "cd /srv/app", "nosuch", "df -h", "make"], wait: 1700 },
  { name: "marks-timestamps", query: "integration=1", open: ["prod-web-01"], type: ["ls", "cd /srv/app", "nosuch", "df -h", "make"], wait: 1700, palette: { zh: "显示时间戳", en: "Show timestamps" } },
  { name: "toolbelt-history", query: "integration=1", open: ["prod-web-01"], type: ["ls", "cd /srv/app", "nosuch", "df -h", "make"], wait: 1700, toolbelt: "history" },
  { name: "toolbelt-dirs", query: "integration=1", open: ["prod-web-01"], type: ["ls", "cd /srv/app", "cd /var/log", "cd ..", "cd /etc/nginx"], wait: 600, toolbelt: "dirs" },
  { name: "toolbelt-sidebar", query: "integration=1", open: ["prod-web-01"], type: ["ls", "nosuch", "make"], wait: 1700, toolbelt: "history", sidebar: true },
  { name: "toolbelt-setup", query: "", open: ["prod-web-01"], type: ["ls"], toolbelt: "history" },
  { name: "menu-command", query: "integration=1", open: ["prod-web-01"], type: ["df -h"], rightClickToken: "/dev/vda1" },
  { name: "broadcast-production", query: "", size: { width: 860, height: 520 }, open: ["staging-api", "prod-db"], keys: "Control+Shift+B" },
  { name: "menu-host", query: "", size: { width: 860, height: 520 }, rightClick: { role: "button", name: "prod-web-01" } },
  { name: "menu-field", query: "lang=en", size: { width: 860, height: 520 }, search: "prod", rightClick: { role: "textbox" } },
  { name: "mcp-approval", query: "mcp=approval", waitText: "要运行的命令" },
  { name: "mcp-approval-allow", query: "mcp=approval-dev", waitText: "要输入终端的文字" },
  { name: "askpass", query: "askpass=1" },
  { name: "askpass-touch", query: "askpass=touch" },
  { name: "askpass-pin", query: "askpass=pin" },
  { name: "host-editor", query: "", clicks: [{ name: "更多", exact: false }, { name: "编辑主机|保存到主机列表", role: "menuitem", regex: true }] },
  { name: "forwards", query: "", nav: "端口转发" },
  { name: "tunnel-editor", query: "", nav: "端口转发", click: "新建隧道" },
  { name: "palette", query: "", open: ["prod-web-01"], keys: "Control+Shift+K", typeText: "prod" },
  // Settings: one page per section beside the list (`section` picks it).
  { name: "settings", query: "", nav: "设置" },
  {
    name: "settings-licenses", query: "", nav: "设置", clicks: [{ name: "查看许可" }],
    act: async (page) => {
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("searchbox").fill("@xterm/xterm");
      await dialog.getByRole("button", { name: /@xterm\/xterm@/ }).first().click();
      await dialog.getByRole("region").filter({ hasText: /----- \[\d+\] -----/ }).waitFor();
    },
  },
  { name: "settings-terminal", query: "", nav: "设置", section: "terminal" },
  { name: "settings-files", query: "", nav: "设置", section: "files" },
  { name: "settings-connections", query: "", nav: "设置", section: "connections", scrollEnd: true },
  { name: "settings-security", query: "", nav: "设置", section: "security" },
  // Triggers and alerts: the page, the rule dialog (a send-text rule that names a password prompt is refused), the tab status dots.
  { name: "settings-triggers", query: "", nav: "设置", section: "triggers" },
  { name: "settings-triggers-end", query: "", nav: "设置", section: "triggers", scrollEnd: true },
  { name: "trigger-editor", query: "", nav: "设置", section: "triggers", clicks: [{ name: "添加规则" }] },
  {
    name: "trigger-editor-send",
    query: "",
    nav: "设置",
    section: "triggers",
    clicks: [{ name: "添加规则" }],
    selects: [{ label: "动作", value: "sendText" }],
    fills: [{ placeholder: "\\berror\\b", value: "Password:" }],
  },
  { name: "trigger-highlight", query: "", open: ["prod-web-01"], type: ["build"] },
  { name: "tab-status", query: "", open: ["prod-db", "staging-api", "prod-web-01", "home-nas"], openType: { "prod-db": "osc 6973 status=running", "staging-api": "osc 6973 status=waiting", "prod-web-01": "osc 6973 status=error", "home-nas": "osc 6973 status=done" } },
  { name: "host-triggers", query: "", clicks: [{ name: "更多", exact: false }, { name: "编辑主机|保存到主机列表", role: "menuitem", regex: true }], advanced: true, click: "编辑本主机的规则" },
  // MCP: off (the default), then on with a client that connected, and the token shown.
  { name: "settings-mcp-off", query: "", nav: "设置", section: "mcp" },
  { name: "settings-mcp", query: "mcp=on", nav: "设置", section: "mcp", waitText: "正在监听", waitTextEn: "Listening on" },
  { name: "settings-mcp-token", query: "mcp=on", nav: "设置", section: "mcp", clicks: [{ name: "显示令牌" }], waitText: "3f9c1b7a52d84e60", waitTextEn: "3f9c1b7a52d84e60", scrollEnd: true },
  // Triggers and alerts: the page, the rule dialog (a send-text rule that names a password prompt is refused), the tab status dots.
  { name: "settings-triggers", query: "", nav: "设置", section: "triggers" },
  { name: "settings-triggers-end", query: "", nav: "设置", section: "triggers", scrollEnd: true },
  { name: "trigger-editor", query: "", nav: "设置", section: "triggers", clicks: [{ name: "添加规则" }] },
  {
    name: "trigger-editor-send",
    query: "",
    nav: "设置",
    section: "triggers",
    clicks: [{ name: "添加规则" }],
    selects: [{ label: "动作", value: "sendText" }],
    fills: [{ placeholder: "\\berror\\b", value: "Password:" }],
  },
  { name: "trigger-highlight", query: "", open: ["prod-web-01"], type: ["build"] },
  { name: "tab-status", query: "", open: ["prod-db", "staging-api", "prod-web-01", "home-nas"], openType: { "prod-db": "osc 6973 status=running", "staging-api": "osc 6973 status=waiting", "prod-web-01": "osc 6973 status=error", "home-nas": "osc 6973 status=done" } },
  { name: "host-triggers", query: "", clicks: [{ name: "更多", exact: false }, { name: "编辑主机|保存到主机列表", role: "menuitem", regex: true }], advanced: true, click: "编辑本主机的规则" },
  { name: "settings-logs", query: "", nav: "设置", section: "logs" },
  { name: "settings-sync", query: "", nav: "设置", section: "sync", scrollEnd: true },
  { name: "settings-privacy", query: "", nav: "设置", section: "privacy" },
  { name: "settings-search", query: "", nav: "设置", settingsSearch: "字" },
  // Over a session (the session keeps running underneath), and with the
  // sidebar hidden: the page header then carries the section picker.
  { name: "settings-session", query: "", open: ["prod-web-01"], wait: 4000, nav: "设置", section: "terminal" },
  { name: "settings-collapsed", query: "", open: ["prod-web-01"], nav: "设置", section: "general", keys: "Control+b" },
  { name: "settings-update", query: "update=found", nav: "设置", waitText: "有新版本" },
  { name: "settings-update-installing", query: "update=installing", nav: "设置", waitText: "正在下载" },
  { name: "settings-update-package", query: "update=package", nav: "设置", waitText: "打开下载页" },
  { name: "settings-update-off", query: "update=off", nav: "设置", waitText: "此版本没有配置更新验证密钥", waitTextEn: "This build has no update" },
  // Productivity: the hotkey setting (with a refused shortcut), paste history, the composer (and with broadcast on),
  // session notes, and tab groups open and folded with many tabs, all at the narrowest window too.
  {
    name: "settings-hotkey",
    query: "",
    size: { width: 860, height: 520 },
    nav: "设置",
    act: async (page, { name }) => {
      await page.getByRole("switch", { name: name("热键窗口") }).click();
      await page.locator("[data-hotkey-value]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-hotkey-refused",
    query: "",
    size: { width: 860, height: 520 },
    nav: "设置",
    act: async (page, { name }) => {
      await page.getByRole("switch", { name: name("热键窗口") }).click();
      await page.getByRole("button", { name: name("录制"), exact: true }).click();
      await page.keyboard.press("Control+Alt+K");
      await page.locator("[data-hotkey-error]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "paste-history",
    query: "",
    size: { width: 860, height: 520 },
    open: ["home-nas"],
    act: async (page) => {
      await pasteInto(page, "journalctl -u nginx --since '10 min ago' | tail -n 50");
      await pasteInto(page, "kubectl get pods -n prod -o wide");
      await pasteInto(page, "systemctl restart nginx\nsystemctl status nginx");
      await page.keyboard.press("Escape");
      await pasteInto(page, "tar czf backup-$(date +%F).tar.gz /srv/data");
      await page.keyboard.press("Control+Shift+Y");
      await page.getByRole("listbox").getByRole("option").first().waitFor();
    },
  },
  {
    name: "composer",
    query: "",
    size: { width: 860, height: 520 },
    open: ["home-nas"],
    act: async (page, { name }) => {
      await page.keyboard.press("Control+Shift+M");
      await page.getByRole("textbox", { name: name("命令编辑器") }).fill("cd /srv/app\ngit pull --ff-only\nsystemctl restart app");
    },
  },
  {
    name: "composer-broadcast",
    query: "",
    size: { width: 860, height: 520 },
    open: ["home-nas"],
    panes: ["Control+Shift+D", "Control+Shift+B"],
    act: async (page, { name }) => {
      await page.keyboard.press("Control+Shift+M");
      await page.getByRole("textbox", { name: name("命令编辑器") }).fill("uptime\ndf -h /");
    },
  },
  {
    name: "session-notes",
    query: "",
    size: { width: 860, height: 520 },
    open: ["home-nas"],
    type: ["ls"],
    act: async (page, { name }) => {
      await page.keyboard.press("Control+Shift+L");
      await page.getByRole("textbox", { name: name("会话笔记") }).fill("# home-nas\n- 备份窗口 02:00-03:30，别重启\n- 跳板机: bastion-eu\n- 磁盘 /dev/sdb 换过一次");
    },
  },
  {
    name: "tab-groups",
    query: "",
    size: { width: 860, height: 520 },
    open: ["prod-db", "staging-api", "prod-web-01", "home-nas"],
    openType: { "prod-db": "osc 6973 status=waiting", "staging-api": "osc 6973 status=running" },
    act: (page, helpers) => groupedTabs(page, helpers, "prod-web-01"),
  },
  {
    name: "tab-groups-collapsed",
    query: "",
    size: { width: 860, height: 520 },
    open: ["prod-db", "staging-api", "prod-web-01", "home-nas"],
    openType: { "prod-db": "osc 6973 status=waiting", "staging-api": "osc 6973 status=running" },
    act: async (page, helpers) => {
      await groupedTabs(page, helpers, undefined, 2);
      // Fold both groups: each chip shows how many tabs it holds, and the most urgent status among them.
      await page.locator("[data-group]").first().click();
      await page.locator("[data-group]").last().click();
      await page.waitForTimeout(300);
    },
  },
  {
    name: "tab-group-editor",
    query: "",
    size: { width: 860, height: 520 },
    open: ["prod-db", "staging-api", "home-nas"],
    act: async (page, helpers) => {
      await groupTabs(page, helpers, ["prod-db", "staging-api"], "Prod", { color: 2 });
      await page.locator("[data-group]").first().click({ button: "right" });
      await page.getByRole("dialog").waitFor();
    },
  },
  { name: "no-ssh", query: "ssh=missing" },
  { name: "sync-setup", query: "", nav: "设置", section: "sync", click: "开始设置" },
  { name: "snippets", query: "", open: ["prod-web-01"], nav: "命令片段", run: "磁盘用量", runEn: "磁盘用量" },
  { name: "new-host", query: "hosts=empty", click: "新建主机" },
  {
    name: "host-credentials",
    query: "",
    search: "prod-db",
    clicks: [{ name: "更多" }, { name: "^编辑主机", role: "menuitem", regex: true }],
    act: async (page, { name }) => {
      const editor = page.getByRole("dialog");
      await editor.getByRole("button", { name: name("登录凭据"), expanded: true }).waitFor();
      const password = editor.getByLabel(name("保存密码"), { exact: true });
      await password.waitFor();
      if (await password.inputValue()) throw new Error("The host editor must never display a saved password");
    },
  },
  {
    name: "host-proxy-conflict",
    query: "hosts=empty",
    clicks: [{ name: "新建主机" }],
    advanced: true,
    act: async (page, { name }) => {
      const editor = page.getByRole("dialog");
      await editor.getByLabel(name("主机"), { exact: true }).fill("test.example");
      await editor.getByRole("button", { name: /AnixOps Net/ }).click();
      await editor.getByRole("switch", { name: name("X11 转发") }).click();
      await editor.getByRole("alert").filter({ hasText: /X11/ }).waitFor();
      if (await editor.getByRole("button", { name: name("保存并连接") }).isEnabled()) throw new Error("X11 and the app's proxy cannot be used together");
      await page.keyboard.press("Control+s");
      await editor.getByRole("alert").waitFor();
    },
  },
  { name: "first-run", query: "hosts=empty" },
  {
    name: "quick-connect-empty",
    query: "hosts=empty",
    search: "user@example.com",
    act: async (page, { name }) => {
      await page.getByRole("button", { name: /user@example\.com/ }).waitFor();
      if (await page.getByRole("button", { name: name("新建主机"), exact: true }).count() !== 1) throw new Error("Duplicate first-run host actions");
    },
  },
  {
    name: "import",
    query: "",
    clicks: [{ name: "添加主机" }, { name: "^导入主机", role: "menuitem", regex: true }, { name: "从 ~/.ssh/config 导入" }],
    waitText: "legacy-switch",
    waitTextEn: "legacy-switch",
  },
  {
    name: "import-service",
    query: "",
    clicks: [{ name: "添加主机" }, { name: "^导入主机", role: "menuitem", regex: true }, { name: "AnixOps Control" }],
    fills: [{ placeholder: "https://panel.example.com", value: "https://panel.example.com" }, { placeholder: "anixadm_…", value: "anixadm_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG" }],
    waitText: "测试连接",
  },
  {
    name: "import-jumpserver",
    query: "lang=en",
    clicks: [{ name: "Add host" }, { name: "^Import hosts", role: "menuitem", regex: true }, { name: "JumpServer" }],
    fills: [
      { placeholder: "https://panel.example.com", value: "https://jms.example.com" },
      { label: "^Access Key ID", value: "7a1b2c3d-1111-4222-8333-444455556666" },
      { label: "^Access Key Secret$", value: "0f0e0d0c-aaaa-4bbb-8ccc-123456789abc" },
      { label: "^JumpServer user name", value: "alice" },
    ],
    waitText: "Test connection",
  },
  {
    name: "import-jumpserver-preview",
    query: "lang=en",
    clicks: [{ name: "Add host" }, { name: "^Import hosts", role: "menuitem", regex: true }, { name: "JumpServer" }],
    fills: [
      { placeholder: "https://panel.example.com", value: "https://jms.example.com" },
      { label: "^Access Key ID", value: "7a1b2c3d-1111-4222-8333-444455556666" },
      { label: "^Access Key Secret$", value: "0f0e0d0c-aaaa-4bbb-8ccc-123456789abc" },
      { label: "^JumpServer user name", value: "alice" },
    ],
    clicksAfter: [{ name: "Preview" }],
    waitText: "HK-edge-01",
  },
  {
    name: "import-service-preview",
    query: "lang=en",
    clicks: [{ name: "Add host" }, { name: "^Import hosts", role: "menuitem", regex: true }, { name: "AnixOps Control" }],
    fills: [{ placeholder: "https://panel.example.com", value: "https://panel.example.com" }, { placeholder: "anixadm_…", value: "anixadm_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG" }],
    clicksAfter: [{ name: "Preview" }],
    waitText: "old-sg-02",
  },
  { name: "terminal-en", query: "lang=en", open: ["prod-web-01", "home-nas"] },
  // Last: folding the monitor is remembered for the rest of this context.
  { name: "monitor-rail", query: "", open: ["prod-web-01"], wait: 4000, clicks: [{ name: "收起监控" }], wide: true },
];

// The touch UI of the mobile app (components/mobile), forced on with ?mobile=1.
// Sizes: a phone, then a tablet that crosses the md breakpoint (834 px).
const mobileScenes = [
  { name: "mobile-hosts", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 } },
  { name: "mobile-hosts-empty", query: "mobile=1&lang=en&hosts=empty", viewport: { width: 390, height: 844 } },
  { name: "mobile-add-host", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, click: "Add host" },
  { name: "mobile-terminal", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, open: "prod-web-01", type: ["ls"] },
  { name: "mobile-terminal-monitor", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, open: "prod-web-01", taps: ["^Monitor$"], waitText: "Load", wait: 4500 },
  { name: "mobile-terminal-ctrl", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, open: "prod-web-01", pressCtrl: true },
  { name: "mobile-bar-editor", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, taps: ["^Settings$", "Customise the key bar"] },
  { name: "mobile-terminal-landscape", query: "mobile=1&lang=en", viewport: { width: 844, height: 390 }, open: "prod-web-01", type: ["ls"] },
  { name: "mobile-add-host-login", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, click: "Add host", scrollEnd: true },
  { name: "mobile-vault-first-run", query: "mobile=1&lang=en&vault=first-run", viewport: { width: 390, height: 844 } },
  { name: "mobile-vault-locked", query: "mobile=1&lang=en&vault=locked", viewport: { width: 390, height: 844 } },
  { name: "mobile-vault-locked-bio", query: "mobile=1&lang=en&vault=bio", viewport: { width: 390, height: 844 } },
  { name: "mobile-settings", query: "mobile=1&lang=en&vault=bio-off", viewport: { width: 390, height: 844 }, click: "Settings" },
  { name: "mobile-settings-passphrase", query: "mobile=1&lang=en&vault=bio-off", viewport: { width: 390, height: 844 }, click: "Settings", click2: "Change passphrase", scrollEnd: true },
  { name: "mobile-hostkey", query: "mobile=1&lang=en&hostkey=changed", viewport: { width: 390, height: 844 } },
  { name: "mobile-tablet", query: "mobile=1&lang=en", viewport: { width: 1024, height: 768 }, open: "prod-web-01", type: ["ls"] },
  // `steps` are taps in order: a button by name, or another role.
  { name: "mobile-host-menu", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "More: prod-web-01" }] },
  { name: "mobile-edit-host", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "More: prod-web-01" }, { role: "menuitem", name: "Edit" }] },
  { name: "mobile-files", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "More: prod-web-01" }, { role: "menuitem", name: "Files" }], waitText: "deploy.sh" },
  { name: "mobile-files-menu", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "More: prod-web-01" }, { role: "menuitem", name: "Files" }, { name: "More: deploy.sh" }], waitText: "deploy.sh" },
  { name: "mobile-files-folder", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "More: prod-web-01" }, { role: "menuitem", name: "Files" }, { name: "logs", exact: false }], waitText: "access.log" },
  { name: "mobile-forwards", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "Forwards" }] },
  { name: "mobile-forward-form", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "Forwards" }, { name: "New tunnel" }] },
  { name: "mobile-sync", query: "mobile=1&lang=en", viewport: { width: 390, height: 844 }, steps: [{ name: "Sync" }] },
  { name: "mobile-sync-in", query: "mobile=1&lang=en&sync=in", viewport: { width: 390, height: 844 }, steps: [{ name: "Sync" }] },
  // The narrowest common phone (360 wide), where long English labels wrap first.
  { name: "mobile-hosts-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 } },
  { name: "mobile-settings-360", query: "mobile=1&lang=en&vault=bio-off", viewport: { width: 360, height: 740 }, click: "Settings" },
  { name: "mobile-licenses-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 }, steps: [{ name: "Settings" }, { name: "View licenses" }], waitText: "Full text" },
  { name: "mobile-add-host-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 }, click: "Add host", scrollEnd: true },
  { name: "mobile-files-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 }, steps: [{ name: "More: prod-web-01" }, { role: "menuitem", name: "Files" }], waitText: "deploy.sh" },
  { name: "mobile-forward-form-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 }, steps: [{ name: "Forwards" }, { name: "New tunnel" }] },
  { name: "mobile-terminal-360", query: "mobile=1&lang=en", viewport: { width: 360, height: 740 }, open: "prod-web-01", type: ["ls"] },
];

// Button names in the scenes are Chinese; the English pass looks each one up
// in src/lib/i18n.ts (same key in the zh and en tables).
const i18n = await readFile(new URL("../src/lib/i18n.ts", import.meta.url), "utf8");
const table = (start, stop) => {
  const map = new Map();
  for (const [, key, value] of i18n.slice(start, stop).matchAll(/^\s+(\w+): "((?:[^"\\]|\\.)*)",?$/gm)) map.set(key, value);
  return map;
};
const enStart = i18n.indexOf("const en:");
const zhTable = table(0, enStart);
const enTable = table(enStart, i18n.length);
// One Chinese string can stand for several English ones (文件: "Files", "File").
const toEnglish = new Map();
for (const [key, value] of zhTable) if (enTable.has(key)) toEnglish.set(value, [...new Set([...(toEnglish.get(value) ?? []), enTable.get(key)])]);
const englishName = (name) =>
  name
    .split("|")
    .map((part) => {
      const [, head, body, tail] = part.match(/^(\^?)(.*?)(\$?)$/);
      const english = toEnglish.get(body);
      if (english === undefined) throw new Error(`no English string for "${body}"`);
      return `${head}(?:${english.map((text) => text.replace(/[.*+?()[\]{}|\\]/g, "\\$&")).join("|")})${tail}`;
    })
    .join("|");
const englishStep = (step) => ({ ...step, name: englishName(step.name) });

/** Plays one desktop scene in a fresh page; returns the page. */
async function playScene(context, scene, { en = false } = {}) {
  // In English, a button is found by any of its translations, whole name.
  const name = en ? (value) => new RegExp(`^${englishName(value)}$`) : (value) => value;
  const step = en ? englishStep : (value) => value;
  const page = await context.newPage();
  if (scene.size) await page.setViewportSize(scene.size);
  const query = en && !scene.query.includes("lang=") ? [scene.query, "lang=en"].filter(Boolean).join("&") : scene.query;
  // The terminal's buffer, for scenes that point at text (never set in the app).
  if (scene.rightClickToken) await page.addInitScript(() => (window.__anixopsE2eTerminals = new Map()));
  await page.goto(`${baseUrl}/?${query}`);
  await page.waitForLoadState("networkidle");
  for (const host of scene.open ?? []) {
    // With a session open the host list has made way; the rail brings it back.
    if (!(await page.getByRole("button", { name: new RegExp(host) }).first().isVisible()))
      await page.getByRole("button", { name: /^(?:主机|Hosts)$/ }).click();
    await page.getByRole("button", { name: new RegExp(host) }).first().dblclick();
    await page.waitForTimeout(300);
    if (scene.openType?.[host]) {
      await page.locator(".xterm-screen").last().waitFor();
      await page.waitForTimeout(400);
      await page.keyboard.type(scene.openType[host]);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
    }
  }
  if (scene.local) await page.getByRole("button", { name: name("打开本地终端") }).click();
  if (scene.open || scene.local) await page.locator(".xterm-screen").last().waitFor();
  await page.waitForTimeout(300);
  for (const chord of scene.panes ?? []) {
    await page.keyboard.press(chord);
    await page.waitForTimeout(400);
  }
  for (const command of scene.type ?? []) {
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  }
  // After tmux took over, the focused pane (a tmux pane) is what typing reaches.
  if (scene.tmuxTabs) await page.waitForFunction((n) => document.querySelectorAll("[role=tab]").length >= n, scene.tmuxTabs);
  if (scene.tmuxSplit) {
    await page.waitForTimeout(700);
    await page.keyboard.press("Control+Shift+D");
    await page.waitForFunction(() => document.querySelectorAll(".xterm-screen").length >= 2);
    await page.waitForTimeout(500);
  }
  for (const command of scene.type2 ?? []) {
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  }
  if (scene.tab) await page.getByRole("tab", { name: new RegExp(scene.tab) }).first().click();
  // The terminal parses output a frame later; copy mode starts at the cursor once it is there.
  if (scene.press) await page.waitForTimeout(400);
  for (const chord of scene.press ?? []) {
    await page.keyboard.press(chord);
    await page.waitForTimeout(80);
  }
  if (scene.find) {
    await page.keyboard.press("Control+Shift+F");
    await page.keyboard.type(scene.find);
    await page.keyboard.press("Enter");
  }
  if (scene.files) {
    await page.getByRole("button", { name: name("文件"), exact: true }).click();
    await page.getByText("deploy.sh").waitFor();
    await page.getByText("backup-2026-10-13.tar.gz").dblclick();
    await page.getByRole("button", { name: name("上传"), exact: true }).click();
    await page.waitForTimeout(1200);
  }
  // The monitor samples every 3 s; its charts need a few points.
  if (scene.wait) await page.waitForTimeout(scene.wait);
  if (scene.palette) {
    await page.keyboard.press("Control+Shift+K");
    await page.keyboard.type(en ? scene.palette.en : scene.palette.zh);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
  }
  // The sidebar back beside the terminal (a session hides it), then the toolbelt.
  if (scene.sidebar) {
    await page.keyboard.press("Control+Shift+S");
    await page.waitForTimeout(400);
  }
  if (scene.toolbelt) {
    await page.keyboard.press("Control+Shift+J");
    await page.locator("[data-toolbelt]").waitFor();
    if (scene.toolbelt === "dirs") await page.getByRole("radio", { name: name("最近目录") }).click();
    await page.waitForTimeout(300);
  }
  if (scene.search) await page.getByRole("textbox").first().fill(scene.search);
  if (scene.nav) await page.getByRole("button", { name: name(scene.nav) }).click();
  if (scene.section) await page.locator(`[data-settings-nav="${scene.section}"]`).click();
  if (scene.settingsSearch) await page.getByRole("textbox").first().fill(scene.settingsSearch);
  if (scene.run) await page.getByRole("button", { name: new RegExp(en ? (scene.runEn ?? englishName(scene.run)) : scene.run) }).first().click();
  if (scene.keys) {
    await page.keyboard.press(scene.keys);
    await page.keyboard.type(scene.typeText ?? "");
  }
  for (const raw of scene.clicks ?? []) {
    const click = scene.query.includes("lang=en") ? raw : step(raw);
    await page.getByRole(click.role ?? "button", { name: click.regex || en ? new RegExp(click.regex ? click.name : `^${click.name}$`) : click.name, exact: click.regex || en ? undefined : (click.exact ?? true) }).first().click();
  }
  if (scene.advanced) await page.locator("details > summary").first().click();
  for (const choice of scene.selects ?? [])
    await page.getByLabel(en ? new RegExp(`^${englishName(choice.label)}$`) : choice.label, { exact: !en }).selectOption(choice.value);
  for (const field of scene.fills ?? [])
    await (field.label ? page.getByLabel(new RegExp(field.label)) : page.getByPlaceholder(field.placeholder)).first().fill(field.value);
  for (const click of scene.clicksAfter ?? [])
    await page.getByRole(click.role ?? "button", { name: click.regex ? new RegExp(click.name) : click.name, exact: click.regex ? undefined : (click.exact ?? true) }).first().click();
  if (scene.waitText) await page.getByText(scene.query.includes("lang=en") || !en ? scene.waitText : (scene.waitTextEn ?? new RegExp(englishName(scene.waitText)))).first().waitFor();
  if (scene.click) await page.getByRole("button", { name: name(scene.click), exact: true }).first().click();
  if (scene.scrollEnd) await page.evaluate(() => document.querySelectorAll("aside .overflow-y-auto, [data-settings-page]").forEach((element) => (element.scrollTop = element.scrollHeight)));
  if (scene.act) await scene.act(page, { name, en });
  if (scene.rightClickToken) {
    await page.waitForTimeout(400);
    // The terminal's own buffer says where the text is: cells are two columns for CJK.
    const spot = await page.evaluate((needle) => {
      const terminal = [...window.__anixopsE2eTerminals.values()].at(-1);
      const buffer = terminal.buffer.active;
      for (let y = buffer.viewportY; y < buffer.viewportY + terminal.rows; y++) {
        const text = buffer.getLine(y)?.translateToString(true) ?? "";
        const at = text.indexOf(needle);
        if (at < 0) continue;
        let cell = 0;
        for (const char of text.slice(0, at + 4)) cell += char.codePointAt(0) > 0x2e80 ? 2 : 1;
        const box = document.querySelector(".xterm-screen").getBoundingClientRect();
        return { x: box.x + ((cell + 0.5) * box.width) / terminal.cols, y: box.y + ((y - buffer.viewportY + 0.5) * box.height) / terminal.rows };
      }
      return null;
    }, scene.rightClickToken);
    if (!spot) throw new Error(`"${scene.rightClickToken}" is not on screen`);
    await page.mouse.click(spot.x, spot.y, { button: "right" });
    await page.getByRole("menu").waitFor();
  } else if (scene.rightClick) {
    const { css, role, name: target, at } = scene.rightClick;
    const element = css ? page.locator(css).last() : page.getByRole(role, target ? { name: new RegExp(target) } : undefined).first();
    // `at`: where in the target, as fractions of its box (near an edge, to see the menu stay on screen).
    // Let Playwright check the target is stable and no popup intercepts the click.
    const box = at && (await element.boundingBox());
    const position = at && { x: box.width * at.x, y: box.height * at.y };
    await element.click({ button: "right", position });
    await page.getByRole("menu").waitFor();
  } else await page.mouse.move(0, 0);
  await page.waitForTimeout(500);
  if (scene.imageLayer && (await page.locator(".xterm-image-layer").count()) === 0) throw new Error("no picture was drawn");
  if (scene.copyPill) await page.locator("[data-copy-mode-pill]").waitFor();
  return page;
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
if (!process.env.ONLY || process.env.ONLY.split(",").includes("workspace")) await checkWorkspace(browser, baseUrl);
const errors = [];
const layout = [];
let saved = 0;

if (!process.env.ONLY || process.env.ONLY.split(",").includes("reconnect")) await checkReconnect(browser, baseUrl);

async function checkLayout(page, label) {
  for (const problem of await auditLayout(page)) layout.push(`${label}: ${problem}`);
}

// Light and dark at the default window size, then the smallest window the app
// allows (src-tauri/tauri.conf.json minWidth/minHeight) in Chinese and English,
// where long labels and the monitor squeeze everything else.
const passes = [
  { suffix: "light", colorScheme: "light", viewport: { width: 1200, height: 760 } },
  { suffix: "dark", colorScheme: "dark", viewport: { width: 1200, height: 760 } },
  { suffix: "min", colorScheme: "light", viewport: { width: 860, height: 520 } },
  { suffix: "min-en", colorScheme: "dark", viewport: { width: 860, height: 520 }, en: true },
];
for (const pass of passes) {
  if (process.env.PASSES && !process.env.PASSES.split(",").includes(pass.suffix)) continue;
  const context = await browser.newContext({
    viewport: pass.viewport,
    deviceScaleFactor: Number(process.env.DSF || 2),
    colorScheme: pass.colorScheme,
    locale: pass.en ? "en-US" : "zh-CN",
  });
  for (const scene of scenes) {
    if (process.env.ONLY && !process.env.ONLY.split(",").includes(scene.name)) continue;
    // In the smallest window the monitor is folded for the terminal's sake
    // (workspaceFit.ts), so scenes that use the full monitor run wide only.
    if (scene.wide && pass.viewport.width < 1000) continue;
    const label = `${scene.name}/${pass.suffix}`;
    const pageErrors = [];
    context.on("page", (page) => {
      page.on("pageerror", (error) => pageErrors.push(`${label}: ${error.message}`));
      page.on("console", (message) => message.type() === "error" && pageErrors.push(`${label}: ${message.text()}`));
    });
    let page;
    try {
      page = await playScene(context, scene, { en: pass.en });
    } catch (error) {
      errors.push(`${label}: ${error.message.split("\n").slice(0, 3).join(" ")}`);
      context.removeAllListeners("page");
      continue;
    }
    context.removeAllListeners("page");
    errors.push(...pageErrors);
    await checkLayout(page, label);
    await page.screenshot({ path: join(outDir, `${scene.name}-${pass.suffix}.png`) });
    saved++;
    await page.close();
  }
  await context.close();
}
for (const colorScheme of ["light", "dark"]) {
  for (const scene of mobileScenes) {
    if (process.env.ONLY && !process.env.ONLY.split(",").includes(scene.name)) continue;
    const context = await browser.newContext({
      viewport: scene.viewport,
      deviceScaleFactor: Number(process.env.DSF || 2),
      colorScheme,
      hasTouch: true,
      isMobile: true,
      locale: "en-US",
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(`${scene.name}/${colorScheme}: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(`${scene.name}/${colorScheme}: ${message.text()}`);
    });
    await page.goto(`${baseUrl}/?${scene.query}`);
    await page.waitForLoadState("networkidle");
    if (scene.click) await page.getByRole("button", { name: scene.click, exact: true }).first().click();
    if (scene.click2) await page.getByRole("button", { name: scene.click2, exact: true }).first().click();
    if (scene.scrollEnd) {
      await page.evaluate(() => {
        for (const element of document.querySelectorAll("form, [role=dialog]"))
          for (const child of element.querySelectorAll("div")) child.scrollTop = child.scrollHeight;
      });
    }
    if (scene.open) {
      await page.getByRole("button", { name: new RegExp(scene.open) }).first().click();
      await page.locator(".xterm-screen").waitFor();
      await page.waitForTimeout(300);
      for (const command of scene.type ?? []) {
        await page.keyboard.type(command);
        await page.keyboard.press("Enter");
      }
    }
    for (const step of scene.steps ?? [])
      await page.getByRole(step.role ?? "button", { name: step.name, exact: step.exact ?? true }).first().click();
    if (scene.waitText) await page.getByText(scene.waitText).first().waitFor();
    if (scene.steps) await page.waitForTimeout(300);
    if (scene.wait) await page.waitForTimeout(scene.wait);
    if (scene.pressCtrl) await page.getByRole("button", { name: /^Ctrl/ }).click();
    for (const name of scene.taps ?? []) await page.getByRole("button", { name: new RegExp(name) }).first().click();
    // Wait for the modal to reach its final scale. networkidle does not wait
    // for the change-key prompt or its opening animation.
    if (scene.name === "mobile-hostkey") {
      await page.waitForFunction(() => {
        const panel = document.querySelector('[aria-labelledby="hostkey-title"]');
        if (!panel || !panel.getClientRects().length) return false;
        const transform = getComputedStyle(panel).transform;
        return transform === "none" || new DOMMatrixReadOnly(transform).isIdentity;
      }, null, { timeout: 10000 });
    }
    // Every touch control is at least 44 x 44 px (layout.md); report any that is not.
    const small = await page.evaluate(() =>
      [...document.querySelectorAll("button, input")]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => ({ label: element.getAttribute("aria-label") || element.textContent?.trim() || element.tagName, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.height < 43.5 || box.width < 43.5)
        .map(({ label, box }) => `${label} ${Math.round(box.width)}x${Math.round(box.height)}`),
    );
    if (small.length > 0) errors.push(`${scene.name}/${colorScheme}: touch targets under 44 px: ${small.join(", ")}`);
    await checkLayout(page, `${scene.name}/${colorScheme}`);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, `${scene.name}-${colorScheme}.png`) });
    saved++;
    await context.close();
  }
}
await browser.close();

if (layout.length > 0) console.error(`Layout problems (scripts/layout-audit.mjs):\n${layout.join("\n")}`);
if (errors.length > 0) console.error(errors.join("\n"));
console.log(`Saved ${saved} screenshots to ${outDir}`);
if (errors.length > 0 || layout.length > 0) process.exit(1);
