# 本地实时语音实验的七日对比

## 打开本地真人场景

先确认本机的普通 GuaJi 开发环境及登录可用。以下命令在仓库根目录运行。实验 Compose 文件按需加载，Audio 服务仅监听容器内网。Mac 上的 Audio、Omni 和 Recall 试听均使用北京端点，密钥来自根目录环境中的 `QWEN3_OMNI_API_KEY`。guaji-1 的新加坡配置见[生产发布说明](../../docs/guaji-1-release.md)。

```bash
(cd client && npm run build)
docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.audio-experiment.yml \
  up -d --build ai-audio-flash-service ai-omni-service comms-service audio-trial-report
```

打开 [localhost 的发现页](http://localhost:5001/discovery)，登录本地账号并进入一个已解锁的真人场景。页面的「本地语音测试」支持 Auto、Omni、Audio；旁边显示实际连接的模型。首次手测可在该场景 URL 加上 `&audio_trial=audio` 或 `&audio_trial=omni`，首条连接即计为手动测试。用相同的话分别测试两个模型，再在导师说话时按录音按钮，检查停播、自己的字幕、导师的字幕和声音。Android 真机可在 USB 调试授权后执行 `adb reverse tcp:5001 tcp:5001`，用手机 Chrome 打开同一 localhost 地址。

Auto 使用已认证用户 ID 稳定分配约 10% 到 Audio。手动切换会重连业务 WebSocket。在目标页的「AI 导师音色」中分别选择 Audio 和 Omni，下次连接生效。Audio 默认用龙安灵心，Pro 也可选龙安欢、许南川和龙安风悦。Audio 按当前目标语言配置实时语音输出，模型支持的语种见[实时接口参数](https://help.aliyun.com/zh/model-studio/fun-audiochat-client-events)。两组都沿用页面现有的点击录音、发送提交机制。Audio 上游在就绪前连接失败时，网关会尝试 Omni，使用保存的 Omni 音色。页面已就绪后断线，按现有业务重连逻辑处理。

恢复普通本地服务可运行以下命令。实验卷保留已采集的事件和报告。

```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.audio-experiment.yml \
  stop ai-audio-flash-service audio-trial-report
docker compose up -d --no-deps ai-omni-service comms-service
```

## 查看报告

从已运行本地实验的项目目录执行下列命令，把 `2026-12-01` 改为实际开始的 UTC 日期。管道直接输出按组汇总的 JSON。原始事件保存在本地 Compose 的 `audio-trial-data` 卷中，普通容器重建后仍可读取。

```bash
set -o pipefail
docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.audio-experiment.yml \
  exec -T comms-service cat /trial/events.jsonl | \
  python3 scripts/audio-realtime-experiment/report.py --start 2026-12-01
```

工具也接受一个或多个本地 JSONL 文件。重复导入同一事件会按随机或派生事件 ID 去重。默认观察截止于最后一条有效事件。连续采集并核对日志完整性后，可显式指定截止时刻，如 `--as-of 2026-12-15T00:00:00Z`。用 `python3 -m unittest discover -s scripts/audio-realtime-experiment` 检查报告计算。

## 自动出报告

本地 worker 的入口为 `python3 /experiment/scheduled_report.py`。它从 `/trial/events.jsonl` 读取事件，首次启动时把 UTC 入组起始日期持久化到 `/trial/reports/enrollment.json`。首次运行的日期默认取当天；既有实验首次接入 worker 时，可用 `--start YYYY-MM-DD` 指定已知起始日期。之后的重启沿用存档。

默认从首次启动满 168 小时起生成 `/trial/reports/week-one.json`，覆盖最初七个 UTC 入组日期，观察截止于第八个 UTC 日期零时。首日中途启动时，首日仅覆盖启用后的时段。第十四个 UTC 日期结束后生成 `/trial/reports/mature-d7.json`，同一入组人群的 D7 此时均已到期。提前知道入组起始日时，指定的首日零时是计时起点。

默认每 5 分钟核对截止时间。Mac 休眠、Docker 停止或容器重建后，在下次启动时补发已到期的报告，各报告按原定观察截止点计算。已写入的报告保留原样。两份报告发布后 worker 每小时检查一次文件是否存在，`--once` 可在单次检查后退出。Docker 停止期间的未采集活动无法补录。可运行以下命令仅读取汇总：

```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.audio-experiment.yml \
  exec -T comms-service cat /trial/reports/week-one.json
```

## 如何读结果

- **每会话模型成本**。分母为七个 UTC 日内收到服务就绪通知的自动分流业务连接。浏览器重连另计一次，同一连接内的上游重连仍计入原会话。仅在有结束事件、至少观察到一份响应、每份响应都有可定价用量时，该会话才有完整成本。任何会话未计全时，全组均值和总额显示 `null`，同时列出计全会话的均值、计全会话数、可定价响应数以及已知费用小计。
- **打断延迟**。报告客户端发现正在播放的 AI 语音被打断，到 Web Audio 确认停播所用毫秒的最近秩 p50 / p95；同时列出尝试与确认数。未确认的尝试不参加分位数计算。
- **D1 / D7 留存**。按首次获服务端确认的真实录音活动入组，统计第 1 / 7 个 UTC 日再次有录音活动的去重人数。分母仅含对应回访日已经完整结束的参与者。七日入组结束时，首日的 D7 回访日尚未结束；所有入组者的 D7 需要持续采集至第 14 个 UTC 日结束。未成熟分母的比例显示 `null`。
- **分组和采集质量**。`audio_minus_omni` 为 Audio 减 Omni 的估算差值，留存差值使用比例单位。手动指定模型、连接前回退、混用分组及同一参与者跨自动组的记录单列排除计数。样本与实际流量以报告为准。采集缺口、丢失的卷、改变分流密钥或停用实验都会影响比较；特别是完全未被采集的会话无法从日志重建。

## 费用口径

2026-12-01 核对阿里云人民币公开目录价。单位为元 / 百万 Token，以实际 WebSocket 接入域名识别计价地域。两组的四项单价相同，实际费用差异取决于每轮输入输出用量和语音伴随文本的计价方式。[Omni 实时模型价目](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash-realtime) 与 [Audio 实时模型价目](https://help.aliyun.com/zh/model-studio/model-pricing)

| 接入地域 | 输入文本 | 输入音频 | 输出文本 | 输出音频 |
| --- | ---: | ---: | ---: | ---: |
| 北京 | 1.5 | 6 | 4.5 | 12 |
| 新加坡 | 1.677 | 6.781 | 5.104 | 13.636 |

使用每个 `response.done` 的输入 / 输出文本与音频 Token 明细，包含服务端计入该轮的历史上下文。Omni 3.8 语音输出同时计文本和音频；Audio 3.1 Flash 输出音频时只计输出音频，纯文本输出按文本计。缺少明细、未知地域或模型、已启动但未返回用量的响应均计作未定价。只在总量与已知模态完全相等时，才把缺失模态核为零。实际账单可受免费额度、折扣和账户币种影响。本指标仅覆盖两种实时模型的推理，用量未覆盖的独立 ASR、TTS、评分、基础设施或其他服务费用需要单独核账。[服务端用量与取消事件](https://help.aliyun.com/en/model-studio/qwen-audio-realtime-server-events)

## 事件边界

持久化事件使用 `0600` 本地文件。参与者标识为服务端基于已认证身份生成的实验专用 HMAC，会话标识按连接随机生成。费用事件仅记录这些关联键、时间、分组、模型、地域及整数用量。无法定价的模型统一记录为 `unpriced`。报告只输出分组计数与汇总数值。对外分享报告时导出汇总 JSON，原始事件留在本地。
