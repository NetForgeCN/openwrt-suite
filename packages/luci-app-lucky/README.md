# luci-app-lucky

为 NetForgeCN 固件仓库群准备的 Lucky 打包层。**核心二进制在编译期进入固件，刷机后无需联网即可使用**；`lucky` 版本在仓库里钉死并带 sha256，构建可复现。

## 设计约定

| 约定 | 实现 |
|---|---|
| 核心必须存在于编译后的固件 | `lucky/Makefile` 用标准 `PKG_SOURCE` 在 `make download` 阶段下载官方静态二进制，`Package/lucky/install` 把它 `INSTALL_BIN` 到 `/usr/bin/lucky`，随 rootfs 一起打包 |
| 开机零联网 | `lucky/files/lucky.init` 检测不到二进制只写日志并 `return 1`；`init.d` / `uci-defaults` / `postinst` / JS 页面里没有任何下载核心的语句 |
| 可复现 | 版本、发布目录与 **9 个构建架构**的 sha256 写在 `lucky/Makefile` 里：`x86_64`、`i386`、`aarch64`、`armv7`、`armv5`、`mips`、`mipsel`、`mips64`、`riscv64`（`arm` 按 `CPU_TYPE` 选 armv7/armv5）。`make download` 用 `PKG_HASH` 校验，校验不过直接失败 |
| 自动跟进最新版 | 由 CI 每天检查官网并改写这个 pin，**不是**编译期现场探测 |

## 自动更新机制

```
官网目录 https://release.66666.host/
        │  每天 01:30 (北京) 解析 href="./vX.Y.Z/"，取最大稳定版
        ▼
scripts/bump-version.py
        │  下载 13 个 Linux tar.gz → 算 sha256 → 校验包内含可执行 ELF lucky
        │  改写 lucky/assets.json（13 个资产的完整清单）
        │  只把 Makefile 支持的 9 个架构写入 AUTO-GENERATED 块的 PKG_HASH
        ▼
.github/workflows/bump.yml  commit & push
        │
        ├─ openwrt-suite 每日 02:30 同步快照
        ├─ OpenWRT / OpenWrt-ScriptBuild 构建时直接 clone 本仓库
        ▼
固件使用「仓库里锁定的最新版」
```

编译期永远不联网问"最新版"，每天只有版本真的变了才会提交一次。新版 tar 结构若改变（不再是平铺的 `lucky` ELF），脚本报错、workflow 变红、旧 pin 保持不动。若想固定在某个版本，暂停 `bump.yml` 即可。

在 Actions 里手动 `Run workflow` 时勾选 **force**，可强制重新下载并校验全部 13 个资产、刷新 `assets.json` 与 Makefile 中受支持的 9 个架构 pin；不勾选时若已是最新版则不会产生提交。

**架构覆盖口径**：`assets.json` 记录官网发布的全部 13 个 tar.gz（含 `armv6`、`mips_hardfloat`、`mipsle_hardfloat`、`mips64_hardfloat`），但 `lucky/Makefile` 只为上表 9 个架构生成 `PKG_HASH`。未 pin 的 4 个架构不在本仓库的构建目标内——`Build/Prepare` 遇到不支持的 `ARCH` 会 `exit 1`，`DEPENDS` 也限定在这 9 个架构，不会出现"下载了却校验失败"的静默坏包。x86_64 是主要目标，其他架构沿用上游默认行为。

当前版本：**3.8.1**（`v3.8.1/3.8.1_lucky/`），x86_64 核心 17.08 MiB，静态链接（ELF 无 `PT_INTERP` / `PT_DYNAMIC`），固件约增加 17 MiB。

## 产生的包

| 包 | 菜单位置 | 说明 |
|---|---|---|
| `lucky` | Network | 核心二进制 + `/etc/init.d/lucky` + `/etc/config/lucky` |
| `luci-app-lucky` | LuCI → Applications | 纯客户端 JS 界面（状态、启停、端口/安全入口、后台链接） |
| `luci-i18n-lucky-zh-cn` | LuCI → Translations | 由 `luci.mk` 依据 `po/zh_Hans/lucky.po` 自动生成 |

默认后台 `http://<路由器>:16601`，配置目录 `/etc/config/lucky.daji`，UCI 在 `/etc/config/lucky`。LuCI 页面只做服务管理，端口转发 / DDNS / 反代 / ACME / WOL 都在 Lucky 自带后台里。

`LUCI_DEPENDS:=+lucky +luci-base +rpcd +rpcd-mod-file`：`+lucky` 是硬约束，保证选界面必然带上核心；后两项是 `fs.exec` / 服务状态查询所需。rpcd ACL 只放行 `/usr/bin/lucky -info` 和 `/usr/libexec/lucky-gate info|set|wait-idle|ack-first-login *`，**不再**把核心的 `-baseConfInfo *` / `-setconf *` 暴露给 LuCI 会话。核心 3.8.1 的 `-baseConfInfo` 实际并不输出 `AdminAccount` / `AdminPassword`，所以 `lucky-gate` 把凭据强弱记在配置目录里的 root-only 状态文件（`.netforge-cred-state`）中，并据此注入 `WeakCredential` / `FirstLoginRequired`；写入仍校验键名、取值、强口令和 WAN 前置条件。`configdir` 在界面、gate 和 init 脚本里都做白名单校验，并拒绝符号链接。核心 CLI 只接受 `-value <argv>`，因此新密码写入时仍会短暂出现在核心进程 argv 中，但 LuCI 会话已无法再读回明文密码。

## 首次登录与 666/666

`666/666` 是 **Lucky 内核自带的默认账号**，不是本仓库写进配置的（`e250fd3` 早已删掉硬编码）。只靠浏览器/WAN 开关拦不住它：内核只要发现配置里没有账号，就仍然接受 666。已在构建机上用 3.8.1 内核二进制实测确认：全新配置目录初始化后直接用 666 就能登录管理后台。

刷机/升级后第一次开机，`root/etc/uci-defaults/66_luci-lucky` 调用 `lucky-gate seed`：

1. 从 `/dev/urandom` 生成随机账号（`adm` + 10 位）和 24 位强密码（含大小写、数字、符号）；
2. 用内核 `-setconf` 写入配置目录——此时守护进程尚未启动，不会撞目录锁；
3. 写 root-only 状态文件并落下 `.first-login-required` 标记；
4. 初始密码另存一份到 `/etc/lucky-initial-credentials`（0600），供设置对话框被关掉后重新打开时取回；用户一旦写入自己的 `AdminPassword`（或 `ack-first-login` 成功），这份明文立即删除——播种密码在那之后已经作废，留在 flash 上只剩风险。

随机密码只用于**过渡**。LuCI 页面检测到 `FirstLoginRequired` 会自动弹出设置密码对话框，要求改成自己的账号密码；保存成功后 `ack-first-login` 清掉标记。对话框提供账号/密码「随机生成」按钮；每个密码框都套用 LuCI 自带密码控件的结构（`cbi-input-password` + `.control-group` + `∗` 显示按钮），账号、密码、确认密码三行左对齐、输入框等宽。已装机器的升级同样会重新播种一次（若状态文件存在则幂等跳过）。

配置写入还有一处 25.12 特有坑：Lucky 的 `-setconf` 会启动自己的 host 并独占配置目录，守护进程在跑时直接调用会报 `configuration directory is already in use by another Lucky process ... context deadline exceeded`。因此 LuCI 的所有配置写入**无条件**走「`stop` → `lucky-gate wait-idle`（最多等 30 秒且要求进程真的退出）→ 写入 → `start`」，不依赖 `service.list` 的运行状态判断（它会滞后或漏报实例，一旦误判就会直接撞锁）；`lucky.init` 本身尊重 UCI 的 `enabled=0`，所以服务原本停止时多调一次 `start` 也不会把它拉起来。失败时兜底把服务拉回来。25.12 已删除 `ucitrack`，uci-defaults 不再写不存在的 `ucitrack` 配置；重载走 `lucky.init` 里 `procd_add_reload_trigger`。

凭据通道还有一处**内核侧无法回避**的限制：Lucky 内核只提供 `-setconf -key K -value V`，没有从 stdin 或文件读值的开关（3.8.1 的 x86_64 二进制经 UPX 加壳，参数无法静态枚举，只能用实测到的这几个）。因此写入密码时明文会短暂出现在两个 root 进程的 argv 里：`/usr/libexec/lucky-gate set AdminPassword …` 和 `lucky -setconf … -value …`。窗口就是一次调用的时长，但任何能在本机读到 `/proc/<pid>/cmdline` 的用户都可能撞见。OpenWrt 默认只有 root 能登录 shell，实际风险面很小；如果确实给过别人非 root 账号，请注意这一点。更彻底的做法是绕过 CLI 直接写内核配置文件，但那要先逆清它的序列化方式并在真机上验证，目前不做。


## 全功能审查（r4 顺带修掉的问题）

| 功能 | 症状 | 处理 |
|---|---|---|
| 状态轮询 | `poll.add()` 会同步 step 一次，那时页面尚未挂载，旧守卫立刻 `remove()`，状态再也不刷新 | 容忍前 3 次未挂载 tick，挂载后清零计数 |
| 弱凭据徽章 / WAN 开关 | 内核 3.8.1 的 `-baseConfInfo` 根本不返回账号密码，前端 `isWeakCredential(conf.*)` 恒为真，徽章永远是「弱凭据」、WAN 永远无法开启 | 只使用 `lucky-gate` 注入的 `WeakCredential`；读取失败按弱处理 |
| 首次登录弹窗 | 依赖 250 ms 定时器，视图切换时可能丢失 | `renderDashboard()` 之后直接弹出 |
| Safe URL 清空 | 前端允许空、gate 拒绝空；且内核实测不接受 `?` `#` `:` `%` | gate 接受空值，前后端白名单统一为内核真正接受的字符集 |
| 后台访问端口 | 与凭据写入同样撞目录锁；链接还引用了内核不存在的 `AdminWebListenTLSPort` | 统一走 stop → wait-idle → write → start；链接只用 `AdminWebListenPort` |
| 服务启停按钮 | `fs.exec` 返回非 0 时仍报成功；`uci.apply()` 触发 procd reload 和显式动作竞态 | `serviceAction()` 检查 `res.code`；只 `uci.save()` |
| 配置目录白名单 | 字符集合漏了 1/2/3/4，含这些数字的路径被静默回退到默认目录 | 三处统一为 `A-Za-z0-9` |
| 未保存的编辑 | `refreshAll()` 里的 `uci.unload()` 会丢弃 Basic Settings 里尚未保存的改动 | 去掉 `uci.unload()` |

## 在 OpenWrt 源码树里用

本仓库根目录就是包目录（根 `Makefile` = LuCI 包，`lucky/` = 核心子包）。**直接 clone 到 `package/`，不要挂成 feed**：

```bash
# 官方 feed 照常准备：两条 Makefile 只依赖 rules.mk 与 feeds/luci/luci.mk，
# 不要删 luci feed，也不需要为本包新增任何 src-git 条目
./scripts/feeds update -a
./scripts/feeds install -a

git clone https://github.com/NetForgeCN/luci-app-lucky.git package/luci-app-lucky
make menuconfig   # 勾选 LuCI → Applications → luci-app-lucky
```

后续更新本地检出：

```bash
git -C package/luci-app-lucky pull --ff-only
```

`.config` 由使用者自己维护；建议 `CONFIG_PACKAGE_lucky=y`、`CONFIG_PACKAGE_luci-app-lucky=y`（界面靠 `+lucky` 硬依赖自动带上核心）。也可单独编译：

```bash
make package/luci-app-lucky/compile V=s
```

预下载（可选，便于离线/国内网络）：

```bash
wget -O dl/lucky_3.8.1_Linux_x86_64.tar.gz \
  https://release.66666.host/v3.8.1/3.8.1_lucky/lucky_3.8.1_Linux_x86_64.tar.gz
```

## 验收

```bash
sh scripts/check.sh                  # 静态断言 + shell/node/JSON 语法检查
python3 scripts/verify-bundle.py     # 静态检查：pin / hash / +lucky / 零运行时下载
python3 scripts/bump-version.py      # 手动检查官网最新版（已是最新则不动）
```

前端回归用真实 25.12 LuCI 客户端（jsdom，只伪造 ubus 传输）驱动整页，47 条断言：

```bash
npm install --prefix /tmp/luci-check jsdom
LUCI_RES=/path/to/openwrt/feeds/luci/modules/luci-base/htdocs/luci-static/resources \
  node scripts/luci-client-check.mjs
# jsdom 若不在 Node 解析路径里：ln -s /tmp/luci-check/node_modules node_modules
```

`--sabotage` 会还原「不先停服务就写配置」的旧顺序，用来证明测试不是空转：47/47 变 37/48。

CI（`.github/workflows/verify.yml`）现在也跑这套：先按 `.github/luci-pin` 里钉住的 commit 浅取目标 LuCI 客户端、装同文件钉住版本的 jsdom，再以 `LUCI_REQUIRE=1` 调 `sh scripts/check.sh`。此前这个 workflow 只做四个语法/契约步骤，`check.sh` 从未在 CI 里执行过，等于静态断言和整页 DOM 断言都只有本地跑。`LUCI_REQUIRE=1` 的作用是把"缺 jsdom / 缺 LuCI 树"（脚本 exit 2）从跳过升级为失败——本地不设它，没有 jsdom 的机器照样能跑；CI 里既然装好了，跳过只可能是环境坏了。升级目标 OpenWrt 版本时改 `.github/luci-pin` 一处即可（与 hevsocks5、oxidns 共用同一个 LuCI commit）。

编译后确认核心真的在固件里：

```bash
file build_dir/target-*/root-*/usr/bin/lucky     # statically linked
# 或解包 squashfs 后查找 /usr/bin/lucky
```

刷机后**拔网线**启动，`/etc/init.d/lucky start` 应能起来，`:16601` 可访问。

## 许可

见 [LICENSE](LICENSE)（GPL-3.0 全文）、[lucky/LICENSE](lucky/LICENSE)（核心/打包层的 MIT 文本）与 `NOTICE`（三部分的版权/许可归属）。核心二进制来自 `gdy666/lucky`（MIT），LuCI 界面衍生自 `FloatingDream528/luci-app-lucky`（GPL-3.0-only），打包脚本由 NetForgeCN 维护。
