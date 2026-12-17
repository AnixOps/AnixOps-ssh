| 方面 | 检查 | 主流终端 | 结果 |
|---|---|---|---|
| 连接 | `connect` | 打开主机即得到远端 shell 提示符 | ✅ TERM=xterm-256color COLORTERM= LANG=C.UTF-8 |
| 显示 | `cjk-emoji-width` | 中文、emoji 各占两格，后面的字符和光标对齐（wcwidth / Unicode 11+） | ✅ 中/文/😀 各占 2 格，竖线与下一行第 9 列对齐 |
| 显示 | `truecolor` | 24 位真彩色（38;2;r;g;b）按原色显示 | ✅ 前景色 #ff6400 按 RGB 保存 |
| 显示 | `ansi-black-contrast` | ANSI 黑色是深色，htop 表头、tmux 状态栏这类“彩色底黑字”清楚可读 | ✅ 黑色 #1c1c1e，彩色底上最低对比度 8.3:1，最低对比度保护 4.5 |
| 窗口 | `sidebar-toggle` | 打开会话后主机列表让位给终端（Termius）；点图标栏的主机图标浮在终端上，不改变终端宽度；Esc 收回且键盘回到终端；可固定在旁边 | ✅ 终端 117 列；浮出时不变，Esc 收回回到终端；固定后 76 列 |
| 窗口 | `shortcuts-everywhere` | 界面上显示的快捷键在哪里按都生效：终端外和终端内同一组（Windows Terminal） | ✅ 首页提示 Ctrl+Shift+K；终端内外都打开命令面板，Ctrl+Shift+, 终端外也打开设置 |
| 窗口 | `focus-returns` | 关掉命令面板、快捷键列表、设置、文件面板、监控后，直接打字仍进终端（Windows Terminal、iTerm2） | ✅ 命令面板、设置（齿轮 + Esc）、文件面板（按钮开关）、设置（打开过文件面板之后）、点标签之后打字都进了终端 |
| 窗口 | `focus-mode` | 突出终端：打开会话后侧栏让位，终端里 Ctrl+Shift+S 浮出主机列表；专注模式（F11，macOS ⌃⌘Z）只留标签和终端，重开后记住 | ✅ 会话打开后 117 列 → 专注模式 126 列；快捷键和“退出专注模式”按钮可用，重开后记住 |
| 复制粘贴 | `copy-shortcut` | 选中后 Ctrl+Shift+C（macOS ⌘C）复制 | ✅ 双击选中整词，快捷键复制 |
| 复制粘贴 | `ctrl-c-copies-selection` | Windows Terminal：有选中时 Ctrl+C 复制（并清除选中），无选中时发送 ^C | ✅ 有选中复制，无选中中断 |
| 复制粘贴 | `ctrl-v-pastes` | Windows Terminal：Ctrl+V 粘贴；Ctrl+Shift+V 也粘贴 | ✅ 两种快捷键都把剪贴板内容送进远端 |
| 复制粘贴 | `multiline-paste` | 多行粘贴：shell 开了括号粘贴（bash 5.1+）时直接粘贴不执行；否则先确认 | ✅ bash 括号粘贴：两行一起放进命令行，按回车才执行 |
| 复制粘贴 | `paste-history` | 粘贴历史（iTerm2 Paste History）：Ctrl+Shift+Y（⌘⇧Y）列出最近粘贴的文字，搜索后回车再次粘贴 | ✅ 两次粘贴都在历史里，搜索 ph- 只剩一条，回车粘回并执行得到 ph-21 |
| 复制粘贴 | `composer` | 命令编辑器（iTerm2 Composer）：多行输入，Ctrl+Enter（⌘↵）整段发送，Shift+Enter 换行，Esc 关闭回到终端 | ✅ 两行一起发送并执行；Shift+Enter 换行；↑ 调出历史；Esc 关闭后键盘回终端 |
| 复制粘贴 | `osc52` | 远端程序（tmux、vim、nvim）用 OSC 52 写本机剪贴板 | ✅ 剪贴板得到 from-osc52 |
| 通知 | `osc9-notification` | 远端程序用 OSC 9 发通知（iTerm2、Windows Terminal），标题带主机名 | ✅ 通知：prod-web-01 / hello-from-osc9 |
| 通知 | `osc777-notification` | OSC 777 notify;标题;正文（VTE、urxvt、Ghostty） | ✅ 通知：prod-web-01: Deploy / all;hosts updated |
| 通知 | `osc-notification-rate-limit` | 服务器刷屏发通知时有频率限制（每个标签页 10 秒内最多 3 条） | ✅ 8 条里只有前 3 条变成通知 |
| 标签页 | `status-osc6973` | 程序用 OSC 6973;status=… 设置标签页状态点（iTerm2 3.7 的会话状态）；输入或回到标签页后清除 | ✅ waiting → 键入后清除；error → clear 清除；未知值忽略 |
| 触发器 | `trigger-status-and-notify` | 终端出现匹配的一行时执行规则：提示 [y/N] 设为“等待输入”，“build succeeded”发通知（iTerm2 Triggers） | ✅ 通知：prod-web-01: Build done；提示行没有换行也能触发，标签页变为“等待输入”，键入回答后清除 |
| 触发器 | `trigger-never-answers-password` | 自动回复规则不会匹配密码提示：保存被拒绝，对话框里写明原因 | ✅ 规则被拒绝，对话框保持打开并说明原因 |
| 通知 | `alert-on-next-mark` | 标签页菜单“命令结束时提醒我”：下一条命令结束时发通知（iTerm2 Alert on next mark，需要 Shell 集成） | ✅ 通知：prod-web-01: 命令已结束：sleep 1; true; echo done-''7cprnp / 用时 1 秒 · 退出码 0 |
| 命令标记 | `marks-error-and-tooltip` | 每个提示符左边有一条标记，非零退出码为红色，悬停显示命令、退出码、用时和完成时间（iTerm2 Shell Integration marks） | ✅ 红色标记：sh -c 'echo oops; exit 3' \| 退出码 3 · 用时 0 ms · 完成于 10:08:09 |
| 命令标记 | `marks-jump-and-copy-output` | 跳到上一个提示符（Ctrl+Shift+PageUp），命令面板“复制上一条命令的输出”得到那条命令的输出（iTerm2 Select Output of Last Command） | ✅ 上一个提示符在视口顶部；复制的输出恰为 oops |
| 命令标记 | `marks-context-menu-output` | 在某条命令的输出上右键：“复制此命令的输出”只复制这一条（不是最后一条） | ✅ 右键 beta 所在的输出，复制得到 alpha\nbeta |
| 命令标记 | `toolbelt-history` | 工具带（Ctrl+Shift+J）的命令历史列出本终端的命令、退出码和用时；点一条跳到它；筛选可用 | ✅ 两条命令都在列表里，失败的带退出码，筛选和点击可用 |
| 命令标记 | `toolbelt-dirs-and-type` | 最近目录：cd 之后目录出现在列表里，点一下把 cd 输入到终端但不回车；命令历史的“输入到终端”同样不回车 | ✅ 点击后输入了 cd -- '/tmp/e2e-belt-3e2a02'（没有回车） |
| 复制粘贴 | `right-click-menu` | 右键：应用自己的菜单（复制/粘贴/清屏…），不是浏览器默认菜单 | ✅ 菜单项：复制、粘贴、粘贴历史、全选、在终端中查找、清屏 |
| 选择 | `triple-click-line` | 三击选中整行 | ✅ 整行选中 |
| 选择 | `shift-click-extend` | Shift+单击扩展选区 | ✅ 选区扩展到点击处 |
| 图片 | `inline-image` | imgcat（iTerm2 的 OSC 1337 内联图片）在终端里显示图片，后面的提示符接在图片下面（iTerm2、WezTerm） | ✅ 图片层 1 个 |
| 复制模式 | `copy-mode` | 复制模式（iTerm2 Copy Mode、tmux copy-mode）：快捷键进入，k 上移，V 选整行，y 复制并退出；期间按键不进远端 | ✅ V 选中整行，y 复制到剪贴板并退出；k/V/y 没有出现在命令行 |
| 选择 | `smart-selection` | 智能选择（iTerm2 Smart Selection）：四击选中光标下的路径、网址、IP 等整体；右键给出对应操作 | ✅ 四击选中 /etc/hostname；右键菜单：在文件面板中打开、复制路径；文件面板跳到 /etc |
| 选择 | `select-in-mouse-app` | 程序开了鼠标（tmux/htop）时，Shift+拖动（macOS ⌥+拖动）仍可选文字 | ✅ Shift+拖动选中 "mouse-mod" |
| 滚动 | `wheel-scrollback` | 滚轮翻看历史输出 | ✅ 向上滚动 167 行 |
| 滚动 | `shift-pageup` | Shift+PageUp / Shift+PageDown 按页翻历史 | ✅ 翻上一页（37 行） |
| 滚动 | `wheel-in-less` | less/man（备用屏、未开鼠标）中滚轮翻页而不是翻命令历史 | ✅ 滚动后首行为 51 |
| 搜索 | `find` | Ctrl+Shift+F（⌘F）在输出中查找，显示匹配数，回车跳下一个 | ✅ 匹配计数 2/4（缓冲区 4 处） |
| 链接 | `url-click` | 普通 URL：Ctrl+单击（⌘+单击）用系统浏览器打开 | ✅ 打开 https://example.com/plain-link |
| 链接 | `osc8-hyperlink` | OSC 8 超链接（ls --hyperlink、gcc、systemd）：Ctrl+单击打开，不弹浏览器确认框 | ✅ 打开 https://example.com/osc8 |
| 标题与提醒 | `title` | 远端用 OSC 0/2 设置标题，标签上能看到 | ✅ 标签显示主机名，远端标题在悬停提示里（同 Termius；Windows Terminal 直接显示标题） |
| 输入 | `ime-insert` | 输入法上屏的中文直接进入远端 | ✅ 组字后上屏的“你好世界”被远端回显 |
| 输入 | `keys` | 方向键、Home/End、Ctrl+←/→ 按词移动、Alt+. 取上一个参数 | ✅ 编辑结果正确 |
| 全屏程序 | `vim` | vim：备用屏、颜色、退出后恢复原屏幕 | ✅ 进出 vim 正常，原屏幕恢复 |
| 全屏程序 | `tmux` | tmux：状态栏、Ctrl+B % 分屏、窗口大小随终端变化 | ✅ 状态栏显示，分出两个窗格 |
| 全屏程序 | `tmux-control-mode` | tmux 集成（iTerm2 的 tmux -CC）：窗口成为标签页，在应用里分屏就在 tmux 里多一个窗格；分离后会话还在，再接入又回来 | ✅ 两个窗格，分离后会话仍在，重新接入恢复 |
| 全屏程序 | `htop` | htop/btop：全屏 TUI 正确绘制（鼠标点击见另一线程） | ✅ htop 正常绘制 |
| 标签与分屏 | `close-busy` | 关掉还在运行程序的标签前先确认，空闲的直接关（iTerm2、macOS 终端） | ✅ 运行 less 时询问「关闭正在运行程序的会话？」，空闲时直接关闭 |
| 窗口 | `resize` | 窗口变化后远端 stty size 跟着变 | ✅ stty size = 27 74 |
| 字体 | `zoom` | Ctrl+=/Ctrl+-/Ctrl+0（⌘+/⌘-/⌘0）放大、缩小、复位字号 | ✅ 字号 13 → 14 → 12 → 13 |
| 字体 | `ctrl-wheel-zoom` | Ctrl+滚轮缩放字号（Windows Terminal、WezTerm） | ✅ 字号 13 → 14 |
| 字体 | `ligatures` | 连字：Fira Code、Cascadia Code 等字体把 => != 显示成连字（Windows Terminal、WezTerm、iTerm2） | ✅ DOM 渲染，font-variant-ligatures: common-ligatures contextual |
| 标签与分屏 | `split` | Ctrl+Shift+D 分屏后新窗格也连上同一主机 | ✅ 两个窗格各有一个会话 |
| 标签与分屏 | `split-active-pane` | 分屏时一眼看出活动窗格：活动窗格有边框、其余变暗，生产标记只在标签上（Windows Terminal、iTerm2） | ✅ 活动窗格有边框、另一个变暗，点哪个哪个变活动；生产标记只在标签 |
| 标签与分屏 | `tab-switch` | Ctrl+Tab / Ctrl+Shift+Tab 切换标签 | ✅ staging-api ⇄ prod-web-01 |
| 标签与分屏 | `duplicate-tab` | 标签右键“复制标签”再开一个同主机会话（Windows Terminal、Termius、MobaXterm） | ✅ 两个标签，各自一个会话 |
| 标签与分屏 | `open-host-new-tab` | 同一主机再开一个标签（主机右键“在新标签中打开”） | ✅ 同一主机两个标签 |
| 标签与分屏 | `tab-drag` | 拖动标签调整顺序 | ✅ prod-web-01 \| staging-api → staging-api \| prod-web-01 |
| 标签与分屏 | `tab-groups` | 标签页分组（iTerm2 3.7、Chrome）：Ctrl+单击选多个标签，右键“添加到新分组”，点分组名折叠（显示标签数），再点展开；折叠时当前标签不会被藏起来 | ✅ 分组、折叠（当前标签移出）、展开、拖入分组都正常 |
| 标签与分屏 | `tab-rename` | 给标签改名：双击标签名或右键“重命名标签”（Windows Terminal、iTerm2、MobaXterm） | ✅ 右键或双击改名，回车确认，Esc 取消 |
| 会话 | `login-refused-reconnect` | 服务器要求改用别的用户（云主机拒绝 root）：说明原因，点「重新连接」按钮能重连 | ✅ 提示改用 debian，按钮点得到，重连成功 |
| 会话 | `exit-reconnect` | 会话结束后显示原因，按回车重新连接 | ✅ 回车后重新连上，屏幕干净 |
| 会话 | `reconnect-divider` | 重新连接后出现一行淡色分隔线，说明这是新的 shell；首次连接没有 | ✅ 重连后有分隔线 |
| 会话 | `keep-session-tmux` | 保留会话（tmux）：断开后重连回到同一屏幕，之前的输出还在 | ✅ 重连回到同一个 tmux 会话，之前的输出还在 |
| 性能 | `bulk-output` | 大量输出（20 万行）不卡死，几秒内结束 | ✅ 1.1 秒 |
| 文件 | `sftp-browse` | 打开文件面板列出远端目录：文件夹在前，显示大小、时间、权限（Termius、FinalShell、MobaXterm） | ✅ sub — Dec 17 10:09 / .hidden 0 B Dec 17 10:09 / a.txt 6 B Dec 17 10:09 / big.bin 293 KB Dec 17 10:09 |
| 文件 | `sftp-navigate` | 双击文件夹进入，“上级目录”和 Backspace 返回（FinalShell、MobaXterm、WinSCP） | ✅ 双击进入 sub，上级目录返回，Backspace 返回 /tmp |
| 文件 | `sftp-upload` | 上传本地文件到当前目录，完成后列表里出现，内容一致 | ✅ upload-1797502188045.txt（130 KB）上传后 md5 一致，列表自动刷新 |
| 文件 | `sftp-download` | 下载文件到本地“下载”文件夹，传输列表显示进度和完成 | ✅ big.bin 300000 字节，传输列表显示完成 |
| 文件 | `sftp-mkdir-rename-delete` | 新建文件夹、F2 重命名、Delete 删除（带确认），远端随之改变 | ✅ 远端现在：big.bin made-here sub |
| 文件 | `sftp-chmod` | 属性里改权限（八进制或勾选），远端 ls -l 随之改变 | ✅ a.txt → 750 |
| 文件 | `sftp-multi-select` | Ctrl+点击多选、Shift+点击连选，批量下载 | ✅ Shift 连选 3 项，Ctrl 取消 1 项 |
| 文件 | `sftp-path` | 路径栏输入 ~、绝对路径、文件路径都能打开（FinalShell、WinSCP） | ✅ ~ → /home/keyuser；文件路径打开其目录并选中 |
| 文件 | `sftp-follow-osc7` | 终端报告当前目录（OSC 7，fish、Fedora/Ubuntu 的 VTE 配置会发）时，文件面板可以跟随（Windows Terminal、WezTerm、iTerm2 都读 OSC 7） | ✅ 开启跟随后，终端 cd sub，文件面板随之打开 sub |
| 文件 | `sftp-follow-integration` | 没开 Shell 集成时点“跟随终端目录”，可以直接为这台主机开启；重连后跟随（FinalShell 默认就跟随） | ✅ 确认开启 → 重连 → 终端 cd sub，文件面板随之打开 sub |
| 文件 | `sftp-many-tabs` | 同一台服务器开 12 个标签后，文件面板和下载照常可用（OpenSSH 每个连接最多 10 个会话；Termius、FinalShell 不受影响） | ✅ 12 个终端时文件面板照常打开、下载 |
| 文件 | `sftp-double-click` | 双击文件用编辑器打开，保存后传回（FinalShell、MobaXterm、WinSCP；设置里可改成下载） | ✅ a.txt 出现在“正在编辑”里 |
| 文件 | `sftp-double-click-binary` | 双击二进制文件（压缩包、程序、图片）直接下载，不用编辑器打开，免得卡住 | ✅ big.bin 双击后下载完成，右键菜单没有“编辑” |
| 文件 | `sftp-cancel` | 大文件传输可以取消，状态显示已取消 | ✅ 取消后显示“已取消” |
| 文件 | `sftp-resume` | 传输中途取消后点“继续”，从断点接着传，最终文件与服务器一致 | ✅ 继续后 sha256 一致（行内显示了续传说明） |
| 文件 | `sftp-verify` | 传输完成后可点“校验”比较本地与服务器的 SHA-256，显示一致 | ✅ 校验显示“SHA-256 一致” |
| 文件 | `sftp-context-menu` | 在文件上右键弹出菜单：下载、重命名、属性、删除、复制路径（FinalShell、MobaXterm） | ✅ 下载、用编辑器打开、复制路径、重命名、属性、删除 |
| 文件 | `sftp-sort` | 点列头按名称、大小、修改时间排序（FinalShell、MobaXterm、WinSCP） | ✅ sub / big.bin / a.txt / .hidden |
| 文件 | `sftp-hidden` | 可以隐藏或显示以 . 开头的文件（Termius、MobaXterm、WinSCP） | ✅ 开关切换 .hidden 的显示 |
| 连接管理 | `host-double-click` | 单击主机只选中，双击或回车才连接（Termius、FinalShell、MobaXterm）；设置里可改成单击连接 | ✅ 单击选中不连接，回车连接；双击连接见其余各项 |
| 连接管理 | `new-host-form` | 新建主机：地址和凭据在前、其余收进“高级”，保存后在列表里选中新主机，“保存并连接”直接打开（Termius） | ✅ 焦点在地址栏，凭据在名称前，高级项折叠；保存后新主机选中可见；保存并连接直接连上 |
| 连接管理 | `host-new-session` | Ctrl+单击或中键单击主机，在已打开的旁边再开一个会话（浏览器、Windows Terminal 复制标签） | ✅ prod-web-01 共 3 个标签 |
| 连接管理 | `quick-connect` | 在主机搜索框输入 user@host:port 回车直接连接（Termius、MobaXterm、Tabby 的快速连接） | ✅ 回车后打开标签“keyuser@10.20.30.40:2200”并连上 |
| 连接管理 | `quick-connect-saved` | 粘贴已有主机的 SSH 命令，侧栏和命令面板都优先使用已保存的配置 | ✅ 两处都匹配 prod-web-01，没有新增临时连接 |
| 连接管理 | `search-enter` | 搜索主机后回车连接第一个结果（Termius、Royal TSX） | ✅ 回车打开 staging-api |
| 连接管理 | `duplicate-host` | 主机右键“复制主机”，得到设置相同的新主机（Termius、MobaXterm、FinalShell） | ✅ 新主机“prod-web-02 副本”，地址相同 |
| 端口转发 | `forward-local` | 本地转发（-L）：打开后本机端口直通服务器那边的目标，关掉后端口释放 | ✅ 127.0.0.1:43831 → 服务器 127.0.0.1:22，读到 SSH-2.0-OpenSSH_9.2p…；关掉后端口释放 |
| 端口转发 | `forward-socks` | 动态转发（-D，SOCKS5）：浏览器或工具经它访问服务器那边 | ✅ SOCKS5 127.0.0.1:40385 → 服务器 127.0.0.1:22 |
| 端口转发 | `forward-remote` | 远程转发（-R）：服务器上的端口直通本机的服务 | ✅ 服务器 127.0.0.1:28119 → 本机 34363 |
| 设置 | `settings-search` | 设置可以搜索，只留下匹配的项（Windows Terminal、VS Code、Termius） | ✅ 搜“连字”只剩连字；搜“终端”显示终端组 23 项；搜不到时提示 |
| 设置 | `settings-live` | 改字号立刻作用到已打开的终端，不用重连（Windows Terminal、iTerm2） | ✅ 字号 13 → 15，会话不断 |
| 设置 | `terminal-scheme` | 浅色应用里终端默认深色，可改浅色或跟随应用，立刻生效（iTerm2、Windows Terminal、Termius） | ✅ 默认 #000，跟随应用后 #fbfbfd |
