# guaji-1 发布与每日备份

## 生产发布

合并到 `master` 后，Actions 等待同一提交的 CI Pipeline、Docker Build and Push、Security Scan 和 SDLC Governance 全部通过，再自动申请后端发布。production 环境的审核人核对提交、检查结果和镜像摘要后批准。后端完成后，Actions 用同一提交和仓库变量 `GUAJI_GOOGLE_CLIENT_ID` 构建生产前端镜像，发布 `guaji-<完整提交 SHA>` 标签，再自动申请第二次审批。审批前可以用合成账号完成三轮评分，核对落库和 REST 进度。前端批准上线后，在移动端完成 Recall 试听、跟读和反馈验收。

后端依次更新 user-service、history-analytics-service、media-processing-service、conversation-service、workflow-service、ai-omni-service、comms-service、developer-api-service、api-gateway。切换 client-app 前再次核对这九个服务的运行镜像和健康状态。PostgreSQL、MongoDB、Redis 保持运行。若 `master` 已前移，旧提交停止推进。若某次审批被拒或发布失败，可在 `guaji-1 production release` 中手动选择阶段重试。手动入口默认 dry run，可先预览摘要。

Actions 在 CI 构建镜像。主机从 GHCR 按摘要拉取，检查提交标签，然后使用 `~/oral-app-migration` 下的 `compose.yaml`、`compose.app.yaml`、`compose.production.yaml` 和 `ai` profile 逐个切换容器。生产环境依次加载 `.env`、`source-settings.env`、`providers.env`、`stripe-live.env` 和 `notification-live.env`。网关和前端使用 Docker 内网 DNS。首次更新前端时会移除旧源码目录中的 nginx 配置挂载，保留生产资源权限脚本，并核对运行容器的配置与镜像一致。

production 环境保存 `GUAJI_SSH_HOST`、`GUAJI_SSH_USER`、专用 `GUAJI_SSH_KEY` 与已核对主机指纹的 `GUAJI_SSH_KNOWN_HOSTS`。在主机将 `scripts/release/guaji-release-entry.sh` 安装为 root 拥有的 `/usr/local/lib/guaji-release-entry`（0755）。Actions 公钥在 SSH 用户的 `authorized_keys` 使用 `restrict,command="/usr/local/lib/guaji-release-entry"`。原 `guaji-release` 命令使用 `/usr/local/lib/guaji-release/`，新的 `guaji-app-release` 使用 `/usr/local/lib/guaji-app-release/`。两个目录均由 root 拥有，各自保存对应版本的 `guaji_rollout.py`、`guaji_approval.py`、`release_gates.py`。更新主机脚本时须核对仓库版本。入口只接受受限发布命令，主机从 GitHub 验证活动任务、审批与清单，并核对三个脚本摘要。

如果切换失败，程序恢复原 Compose，重启本次已切换的服务并核对镜像 ID。人工回退时，在主机的 `release-history/` 找到该次发布对应的 `.json` 镜像记录与同名私有 `.yaml` 配置快照。核对其后的发布，按需恢复受影响服务的 image 和挂载，以原 Compose 参数执行 `up -d --no-deps --no-build --pull never --wait <service>`。回退网关后重载前端 nginx，复验公网健康接口和业务。

## 实时口语的 DashScope 地域与 Audio 主备发布

guaji-1 的生产调用使用新加坡端点和对应工作空间的密钥。Audio 的服务端配置为：

```ini
AUDIO_FLASH_ADAPTER=true
AUDIO_FLASH_PROVIDER_WS_URL=wss://ws-apadg96g31j9nnwh.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime
```

将工作空间配套密钥经 guaji-1 的 `providers.env` 注入 Audio 容器的 `DASHSCOPE_API_KEY`。适配器建连时追加 `?model=qwen-audio-3.1-realtime-flash`，并在首次会话配置中发送目标页选择的 Audio 音色，默认 `longanlingxin_v3.1`。Omni 备用服务使用同地域的 `DASHSCOPE_WS_URL`、配套密钥和单独保存的 Omni 音色。Recall 试听独立使用新加坡的 `DASHSCOPE_HTTP_BASE` 与配套密钥。Mac 的实验配置仅供本地使用。[阿里云 WebSocket 接入说明](https://help.aliyun.com/zh/model-studio/audio-realtime-websocket-access)

观察期结束后的发布步骤：

1. 核对自动分组样本、每会话模型成本、打断延迟和已成熟的留存。用生产候选配置分别验证新加坡 Audio 和 Omni 的真实语音回复，并验证 Recall HTTP 试听返回可播放音频。鉴权失败时先核对工作空间、密钥和模型访问权限。
2. 通过 PR 为生产 Compose 增加内网 Audio 实例，将其纳入受限发布入口、镜像摘要计划和健康检查。comms 的 `AUDIO_FLASH_WS_URL` 指向该实例的 `/stream`。为现有固定 10% 的分流增加可配置比例和 0% 回滚档，生产关闭手动选组。
3. 合并并通过检查后，按 production 环境审批发布。先在新加坡小流量验证，受控提升至 100% 真人场景。演练两种故障：Audio 就绪前失败应只切一次 Omni，且录音只发送一次；就绪后断开沿客户端重连路径恢复，检查无重复录音、扣额或评分。当前实现的自动回退覆盖就绪前，持续性故障可将新会话流量调回 0%。

## 腾讯云 CLI

guaji-1 的 `ubuntu` 用户使用 `~/.local/bin/tccli`，独立 Python 环境位于 `~/.local/share/guaji-tccli`。地域为新加坡 `ap-singapore`。在自己的终端运行以下命令，交互填写专用 CAM 身份的 SecretId 和 SecretKey，保留该地域。凭据保存在 `ubuntu` 的私有配置目录。

```bash
ssh -t guaji1 'umask 077; ~/.local/bin/tccli configure'
```

在 guaji-1 登录终端运行以下命令，将实例占位符替换为第一条返回的 ID。实例和防火墙查询分别使用 `lighthouse:DescribeInstances`、`lighthouse:DescribeFirewallRules`。免登录命令由自动化助手 TAT 执行，需要对应实例上的 `tat:RunCommand` 权限，查询执行结果使用 `tat:DescribeInvocationTasks`。[腾讯云 CLI 配置](https://cloud.tencent.com/document/product/440/34012) · [TAT RunCommand](https://cloud.tencent.com/document/api/1340/52676)

```bash
tccli lighthouse DescribeInstances --Limit 1
tccli lighthouse DescribeFirewallRules --InstanceId lhins-EXAMPLE
tccli tat RunCommand --InstanceIds '["lhins-EXAMPLE"]' --Username ubuntu --Content "$(printf %s hostname | base64)"
tccli tat DescribeInvocationTasks --Filters '[{"Name":"invocation-id","Values":["inv-EXAMPLE"]}]' --HideOutput false
```

## 每日备份和恢复

`scripts/guaji-backup/` 是主机备份与 Mac 拉取脚本的版本来源。在主机将 `daily-backup.sh` 安装到 `/home/ubuntu/guaji-operations/`（0700），沿用该目录已有的 age 公钥。将同目录两个 systemd 单元安装到 `/etc/systemd/system/`。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now guaji-daily-backup.timer
sudo systemctl disable --now guaji-monthly-backup.timer
systemctl list-timers guaji-daily-backup.timer
sudo systemctl start guaji-daily-backup.service
```

每天北京时间 03:15 生成带日期和时分秒的加密目录。服务完成文件校验并原子发布后，在生产应用数据库写入 `monitor_backup_success.completed_at`。超过 26 小时会触发每日监控告警。

Mac 已登录用户的 LaunchAgent 每天本地时间 06:25 执行 `~/Library/Application Support/Guaji/pull-backups.py`。把仓库中的同名脚本安装至该路径。Mac 将日档和旧月档按归档名中的北京时间一起排序，只拉取缺少的最新副本。最近三份全部通过 SHA-256 校验后，才清理更早的本机归档。可用归档不足三份时全部保留。断网、拉取或校验失败时，原有副本保留到下次成功运行。可手动运行以下命令，从 Mac 加密副本经 SSH 流式恢复到禁止联网的一次性容器。

```bash
python3 "$HOME/Library/Application Support/Guaji/pull-backups.py"
python3 scripts/guaji-backup/restore-drill.py
```

2026-11-30 实际演练使用 `daily-20261130T170920+0800`。PG 应用库恢复了 25 张表、89 个用户和 3,711 条任务，MongoDB 历史库恢复了 220 条会话和 4 个索引。生产完成记录为北京时间 17:09:37。

手动触发候选分支的 daily 工作流，读取了 2026-11-29 完整 UTC 日的 1,436 个采样分钟、592 次请求、0 次 5xx。归档记录距聚合生成时间 232 秒，结果为 `observe`。使用该工件在本地把备份年龄调为 27 小时，触发 `diagnose / backup_stale`。[Actions 运行与脱敏工件](https://github.com/happepls/oral_app/actions/runs/46388484699) · [每日监控](daily-monitoring.md)
