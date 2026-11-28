# Heartmate 心率房间

面向电脑浏览器的五人实时心率房间。用昵称创建或加入房间，通过 Web Bluetooth 共享手环的心率，查看个人曲线、全员曲线并导出整场 PNG。

## 本地运行

网页、实时图表和 PNG 导出使用小米 MiSans 字体。安装依赖时会从 [misans](https://www.npmjs.com/package/misans) 复制简体中文可变字体，随站点静态资源提供。

使用 Node.js 22.12+ 或 24 LTS。在仓库根目录运行以下 PowerShell 命令。首次从 GitHub 克隆时先复制配置，本机已有 `esing.toml` 时直接使用。

```powershell
Copy-Item wrangler.toml.example esing.toml
npm ci
npm run dev
```

打开 Wrangler 输出的 localhost 地址。用另一浏览器或独立标签页输入同一个房间号即可加入。刷新当前标签页会恢复原席位。默认空房保留 30 分钟；本地可在 `.dev.vars` 中设置 `ROOM_IDLE_SECONDS=1800` 或缩短时间验证清理。

在 `esing.toml` 的 `[vars]` 中设置 `ROOM_CODE_LENGTH = "4"` 可调整新房间号的长度，支持 3 至 8 的整数。未设置或值无效时使用 4 位。调整后，已有房间仍可用原房间号加入或重连。

```powershell
npm test
npm run check:worker
```

测试会启动独立的临时 Wrangler 服务，验证同时加入、满房、实时广播、重复归档、补图、重连、席位复用及空房过期。部署时先在个人配置设置所需 Worker 名称，使用 `npx wrangler login` 登录后运行 `npm run deploy`。Git 忽略个人配置、开发变量和 Wrangler 本地状态。

## 连接手环

1. 在小米手环 11 NFC 版设置中开启心率广播（Share HR）。
2. 使用带蓝牙的 Windows 电脑，在 Chrome 或 Edge 中打开 HTTPS 页面或 localhost。
3. 加入房间，点击 **连接并共享心率**，在浏览器设备选择器中选中手环。
4. 验证连续读数，停止共享再重连，检查缺测处留空以及个人图和总图时间一致。

设备需提供可连接的标准 GATT Heart Rate Service（0x180D）和 Heart Rate Measurement 通知（0x2A37）。[小米官方 FAQ](https://www.mi.com/global/support/faq/details/KA-731995/)

## 房间与数据

- Worker 提供静态页面并按随机房间号路由到 SQLite 型 Durable Object。房间独立接纳成员，查看者同样占席。异常断线保留席位 20 秒，主动离开释放席位。
- 每位成员最多每秒发布一个读数。浏览器用服务器时间校准采样，当前读数走 WebSocket，待归档样本临时保存在本机。常规情况下每人每分钟归档一行；停止共享、重连或有人加入时可以提前提交。以成员和分钟去重，确认后清除本机待传包。
- 图表按分钟显示时间刻度，实时窗口默认最近 10 分钟。稀疏或中断的信号保留空档。总图支持点选时刻和突出单人曲线，导出始终采用整场数据。
- 每场随机分配固定色系。主题在浏览器本地保存，支持跟随系统、浅色与深色。默认导出白底 PNG，也可导出当前主题。
- 最后一位成员离开后，房间设置到期闹钟。期间有人返回会取消清理。连续空房达到期限后清除本场成员、凭据和归档。

