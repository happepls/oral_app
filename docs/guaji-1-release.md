# guaji-1 发布与每日备份

## 生产发布

在 GitHub Actions 的 `guaji-1 production release` 中，从 `master` 选择 `backend`。默认 dry run 会列出该提交的工作流结果与三份后端 GHCR 镜像摘要。执行实际发布时取消 dry run，由 production 环境的审核人核对摘要并批准。受保护环境需要 `GUAJI_SSH_HOST`、`GUAJI_SSH_USER`、专用 `GUAJI_SSH_KEY` 和通过可信渠道核对的 `GUAJI_SSH_KNOWN_HOSTS`。主机名要与 known_hosts 条目匹配。后端部署成功后，同一工作流构建专供生产的客户端镜像并发布 `guaji-<完整提交 SHA>` 标签。客户端阶段只接受由该标签解析出的摘要。构建从仓库变量 `GUAJI_GOOGLE_CLIENT_ID` 读取公开 OAuth 客户端 ID。

主机使用 SSH 用户的 `~/oral-app-migration`，依次加载 `.env`、`source-settings.env`、`providers.env`、`stripe-live.env` 和 `notification-live.env`，合并 `compose.yaml`、`compose.app.yaml`、`compose.production.yaml`，启用 `ai` profile。发布程序将选中服务的摘要写回 `compose.app.yaml`，各服务使用宿主已有的配置和挂载。

Actions 专用公钥在 SSH 用户的 `authorized_keys` 中带有 `restrict,command="/usr/bin/python3 -EsB /usr/local/lib/guaji-release/guaji_rollout.py"`。运维管理员通过已有管理连接将仓库的 `guaji_rollout.py`、`guaji_approval.py`、`release_gates.py` 安装到此目录，目录和文件由 root 拥有。修改这三个脚本后，发布前须从评审通过的版本同步。主机只接受包含运行 ID、尝试次数、工件名和阶段的发布命令，自行从 GitHub 验证审批并取回清单，核对已安装脚本的 SHA-256。更换密钥时应生成新专用密钥，验证强制命令限制后替换环境 Secret 并移除旧公钥。

后端阶段依次检查 workflow-service、ai-omni-service、user-service 的实际镜像与健康状态。用合成账号完成一次三轮评分，核对数据库增量、REST 恢复和页面进度后，再对同一提交运行并批准 `client` 阶段。该阶段会重查三个运行中的后端。最后用移动端完成一次 Recall 试听、跟读与评分反馈验收。

每次运行在主机的 `release-history/` 保存改动前的镜像引用与容器镜像 ID，工作流日志也记录这些值。服务启动或健康探针失败时，程序恢复原 Compose 并重启此次已尝试更新的服务。需要人工回退时，核对相应 receipt 与本机保留的镜像 ID，将受影响服务的 image 恢复为该引用，使用上述 Compose 参数执行 `up -d --no-deps --no-build --pull never --wait <service>` 并复验业务。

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
