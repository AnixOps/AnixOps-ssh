# AnixOps SSH 使用指南

AnixOps SSH 是一个 Termius 风格的 SSH 客户端，背后运行的是你电脑上自带的 OpenSSH。
它不自己实现 SSH 协议，也不保存密码和私钥；`~/.ssh/config`、跳板机、`known_hosts`、
系统 SSH agent 和 1Password SSH agent 都和在终端里用时一模一样。

![终端标签页和主机列表](screenshots/terminal-dark.png)

## 安装

到 [Releases](https://github.com/AnixOps/EasySSH/releases/latest) 下载对应平台的安装包：
Windows 用 `.exe`，macOS（Apple 芯片）用 `.dmg`，Linux 用 `.deb` 或 `.AppImage`。

安装包暂未签名：Windows 首次运行时在 SmartScreen 里点“更多信息 → 仍要运行”；
macOS 首次打开请右键应用选择“打开”。

需要系统装有 OpenSSH 客户端（`ssh`、`sftp`）。macOS 和常见 Linux 桌面自带；
Windows 10/11 在“设置 → 系统 → 可选功能 → 添加 OpenSSH 客户端”。应用启动时和设置页里会检查。

## 主机

- 左侧列表包括你保存的主机，以及 `~/.ssh/config` 里的每个 `Host`。
- 点 **+** 新建主机：可以填地址、端口、用户名，或直接用 SSH 配置里的别名；还能设跳板机、分组、标签、颜色和备注。
- 主机编辑器里的“代理”可以让这台主机经 SOCKS5（可带用户名和密码）或 HTTP CONNECT（可带基本认证）连接，适合只能经 AnixOps Net 等本地代理到达的服务器；“AnixOps Net 本地代理”一键填入 `127.0.0.1:7890`（SOCKS5）。主机名不会在本机解析，而是原样交给代理；使用跳板机时，代理只用于第一跳。代理密码和主机密码一样加密保存在本机，不会同步。代理只在内置引擎下可用：OpenSSH 引擎无法安全地使用代理（它会绕过代理直连），所以会直接报错，而不是悄悄忽略。
- 鼠标移到主机上会出现编辑和收藏按钮；`~/.ssh/config` 里的主机可以“保存到主机列表”后再编辑。

![主机编辑器](screenshots/host-editor-light.png)

## 终端

- 点一台主机就在新标签页打开终端；已经打开的会直接切过去。
- `Ctrl+Shift+T` 打开本地终端（Windows 上优先用 PowerShell 7）。
- 复制粘贴 `Ctrl+Shift+C / V`，查找 `Ctrl+Shift+F`。查找支持区分大小写、全字匹配和正则表达式。字体、行高、光标样式、字号和滚动缓冲在设置里调。
- **内联图片**：远端的 `imgcat`（iTerm2 协议，OSC 1337）和 sixel（`img2sixel`、`chafa -f sixel`）输出会直接画在终端里；设置 → 终端 →“显示内联图片”可关闭。单张最多约 1600 万像素，最多缓存 64 MB，更旧的图片变成占位符；会话日志里只有原始字节，回放时不显示图片。用法：在服务器上装 [imgcat](https://iterm2.com/utilities/imgcat) 脚本后 `imgcat 图片.png`，或不装脚本直接 `printf '\e]1337;File=inline=1;width=20:%s\a\n' "$(base64 -w0 图片.png)"`（macOS 的 base64 没有 `-w0`，用 `base64 -i 图片.png`）。
- **复制模式**（iTerm2 Copy Mode / tmux copy-mode）：`Ctrl+Shift+X`（macOS `⌘⇧C`）进入，用键盘在屏幕和回滚里移动光标：`h j k l` 或方向键，`w b e` 按词，`0 ^ $` 行首/首个非空/行尾，`g` / `G` 顶部/底部，`Ctrl+U / Ctrl+D` 半页，`PageUp / PageDown` 整页；`v` 选字符，`V` 选整行；`/` 向后、`?` 向前搜索，`n / N` 重复；`y` 或回车复制并退出，`Esc` 或 `q` 退出。复制模式里按键不会发给远端；暂不支持块选择。
- **智能选择**（iTerm2 Smart Selection）：四击选中光标下的整个网址、路径（`/` 或 `~` 开头）、邮箱、IPv4/IPv6（可带端口）、`主机:端口`、Git 哈希、UUID 或引号内的文字；中文字符和全角标点会截断词。在这类内容上右键，菜单最前面给出对应操作：路径“在文件面板中打开”（远程主机）、地址“快速连接”、网址“打开链接”，都可“复制”。
- 连接断开后，底部会出现“重新连接”和“在系统终端中打开”。
- 应用快捷键都带 Shift（macOS 用 ⌘），在哪里按都一样；`Ctrl+W`、`Ctrl+K` 这些仍然交给 shell。

## 文件

在主机标签页点右上角“文件”或按 `Ctrl+Shift+E`，终端右侧会打开 SFTP 面板：

- 双击文件夹进入，双击文件下载到“下载”文件夹；
- 把文件拖进面板上传，或点上传按钮选择；
- 鼠标移到文件上可以下载、重命名、删除（删除需要确认）；
- 底部的传输队列显示进度，可以取消，下载完成后能“在文件夹中显示”。

![文件面板](screenshots/files-light.png)

## 密码

- 终端里的密码就在终端里输入，和平时一样。
- 文件面板和端口转发没有终端，需要密码、密钥口令或确认主机指纹时会弹出对话框。
  输入的内容直接交给 OpenSSH，**不会保存**，只用于这一次连接。

## 命令片段

左侧图标栏的“命令片段”：把常用命令存下来，点一下就在当前终端执行；
鼠标移上去可以只粘贴不执行。打开底部的开关，可以一次发到所有已连接的终端。

## 端口转发

左侧图标栏的“端口转发”：

- **本地**（`ssh -L`）：本机端口 → 从服务器能访问到的目标，常用于连远程数据库；
- **远程**（`ssh -R`）：服务器端口 → 从本机能访问到的目标；
- **SOCKS**（`ssh -D`）：本机 SOCKS 代理，流量经服务器转发。

每条隧道一个开关。本地和 SOCKS 隧道在本机端口真正可连接后才显示“运行中”；
失败时会显示 ssh 的原始报错。退出应用时所有隧道都会停止。

![端口转发](screenshots/forwards-dark.png)

## 命令面板

按 `Ctrl+Shift+K`（macOS 为 `⌘⇧K`；在终端外也可用 `⌘K`，终端内 `⌘K` 用于清屏），在一个搜索框里找主机、命令片段、隧道和常用操作，回车执行。

![命令面板](screenshots/palette-dark.png)

### 快速连接

在命令面板里直接输入地址就能连，不用先保存主机：`host`、`user@host`、`user@host:port`、
`[::1]:2222`、`ssh://user@host:port`，或者粘贴一行 `ssh -p 2222 user@host`。第一项会是
“连接到 user@host:port”，回车就在新标签页打开终端。连上后标签页顶部有“保存为主机”，
点一下会带着这些值打开主机编辑器。输入的地址如果就是已保存的主机，会直接排在最前，不会重复出现。
粘贴的命令里只认 `-p` 和 `-l`；带 `-o`、`-J` 或要执行的命令的一律不识别。

### anixops-ssh:// 链接

安装后系统会把 `anixops-ssh://` 交给 AnixOps SSH（已经在运行时，链接发给正在运行的窗口）：

- `anixops-ssh://connect?host=<主机 id 或名称>`：已保存的主机直接打开。
- `anixops-ssh://user@host:port`：如果这个地址就是已保存的主机，直接打开；
  否则弹出确认，写明用户、主机和端口，点“连接”才会连，从不自动连接。
- 链接只能带主机或地址，不接受任何别的参数（没有 ProxyCommand、命令或 `-o`），多出来的参数会让整个链接被拒绝。
- AppImage 会在启动时自己注册；deb、Windows 安装包和 macOS 应用在安装时注册。

## 从服务导入主机

“添加主机 → 导入主机 → 从服务导入”可以直接读取你自己运行的服务的主机清单。

**AnixOps Control**：填面板地址（必须是 https；只有 localhost 可以用 http 测试）和一个管理员 API 令牌
（面板“API 令牌”里创建，权限选 `read` 即可），再选默认用户（默认 `root`，端口 22）。令牌加密保存在保险库里，
只放在请求头里发送，不会出现在地址里，也不会显示出来。点“测试连接”确认地址和令牌，点“预览”查看节点。

- 只导入已审批的节点；地址取节点的 `host`（为空时用 `server_ip`）。
- 分组是“面板域名 / 节点组名”，节点不属于任何节点组时放进“AnixOps Control”；节点标签会成为主机标签。
- 预览里可以选择要导入的节点、目标分组和重复主机的处理方式。
- “再次同步”会更新之前导入的主机（按面板和节点 ID 对应，地址变了也不会重复添加）。
  面板里已经不存在的节点只会列出来提醒，不会自动删除。
- 如果填了密钥文件路径，它会写入主机备注，文件本身不会被读取。

**JumpServer**：填 JumpServer 地址（同样必须是 https）、Access Key ID 和 Access Key Secret
（JumpServer“个人信息 → API Key”里创建），组织 ID 留空表示默认组织。Secret 加密保存在保险库里，
只用来给每个请求签名（HTTP Signature），不会出现在地址里。

- 导入资产（主机）：名称、地址、SSH 端口（取资产的 `ssh` 协议，没有协议信息时用 22），
  分组是“JumpServer 域名 / 资产的节点路径”。已停用的资产、没有 SSH 协议的资产（例如用 RDP 的 Windows）
  会被跳过，并在警告里列出。
- **通过 KoKo SSH 网关连接**（默认开启）：导入的主机都连接到 JumpServer 的 KoKo 网关
  （网关地址默认是 JumpServer 的地址，端口默认 2222），填你的 JumpServer 用户名和资产账号（默认 `root`）。
  每个主机的 SSH 用户名是 `JumpServer用户名@资产账号@资产地址`（等同于
  `ssh -p2222 admin@root@192.168.1.10@jms.example.com`），连接后直接进入该资产；
  这是 JumpServer 2.x 和 3.x 文档里的直接登录写法，很旧的版本格式可能不同。
  资产账号留空时，用户名只有 JumpServer 用户名，连上后在 KoKo 菜单里选择资产（输入 `/` 加资产名搜索，回车进入）。
  JumpServer 的密码和 MFA 验证码不会被保存，由 KoKo 在连接时询问，在 AnixOps SSH 里和平常一样弹出输入框。
  关闭这个选项时，主机直接连接资产的地址，用你填的默认用户。

## 设置、备份与同步

- 主题（跟随系统 / 浅色 / 深色）、语言、终端字号和滚动缓冲；
- SSH 环境检查：OpenSSH 版本、sftp、SSH agent 里的密钥、`~/.ssh/config` 主机数；
- **导出 / 导入**：把主机、分组、命令片段和隧道存成一个 JSON 文件，导入时按 ID 合并；
- **Git 同步**：选一个本地文件夹作为仓库（可填远程地址），之后可以推送和拉取。
  拉取会用仓库内容替换本机列表，执行前会确认。认证交给系统的 git。

导出文件和同步内容都不包含密码和密钥。

![设置](screenshots/settings-light.png)

## 快捷键

| 操作 | Windows / Linux | macOS |
|---|---|---|
| 命令面板 | Ctrl+Shift+K（终端外也可 Ctrl+K） | ⌘⇧K（终端外也可 ⌘K） |
| 清屏并清除回滚 | — | ⌘K |
| 本地终端 | Ctrl+Shift+T | ⌘T |
| 关闭标签页 | Ctrl+Shift+W | ⌘W |
| 文件面板 | Ctrl+Shift+E | ⌘E |
| 终端内查找 | Ctrl+Shift+F | ⌘F |
| 复制模式 | Ctrl+Shift+X | ⌘⇧C |
| 复制 / 粘贴 | Ctrl+Shift+C / V | ⌘C / ⌘V |
| 设置 | Ctrl+Shift+,（终端外也可 Ctrl+,） | ⌘, |
| 查看全部快捷键 | Ctrl+Shift+/（终端外也可 Ctrl+/） | ⌘/ |

## 遇到问题

到 [Issues](https://github.com/AnixOps/EasySSH/issues) 反馈，附上系统版本、`ssh -V` 的输出和出错时的提示。
请不要贴出密码、私钥或完整的服务器地址。
