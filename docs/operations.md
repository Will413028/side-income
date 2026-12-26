# 操作手冊：自建 VM

正式系統是 `web/` 這個 Next.js 專案加 Postgres，以 Docker Compose 跑在自建 VM，只經 Tailscale 連線（[`docs/plans/2026-11-15-self-hosted-rebuild.md`](plans/2026-11-15-self-hosted-rebuild.md)，以下稱「計畫」）。本頁只寫能從程式或計畫對到的程序。

## 舊系統

先前的 Vercel 部署（commit `ce1254d`）與 Cloudflare D1 已在計畫步驟 10 切換後退役，`dev` 上沒有它的原始碼（計畫 D23）；它的操作手冊與程式用 `git show ce1254d:docs/operations.md`、`git show ce1254d:<路徑>` 查。沒有回滾到舊系統的路徑（計畫 D5），出問題只能往前修。

## 自建 VM

在 VM 起容器、裝排程或設定 Tailscale Serve 都要先取得 Will 授權。VM 的檔案位置、env 檔與 Tailscale Serve 設定見 [`deploy/README.md`](../deploy/README.md)。合併 `dev`→`main` 會自動部署，所以合併前要先取得 Will 授權；手動跑 `deploy.sh` 也一樣。

### 自動部署

`main` 有新 commit 時：CI 建映像並測試，全部 job 通過後才把三個映像以完整 commit sha 為名發佈到公開的 GHCR（`ghcr.io/will413028/side-income-web`）。VM 的 `side-income-deploy.timer` 每 5 分鐘跑一次 `deploy/auto-deploy.sh`，看到 `main` 最新 commit 的映像存在就呼叫 `deploy.sh`。VM 不需要 GitHub 憑證，CI 也連不進 VM。

- 不部署的時候：台灣時間 08:45–09:30、10:45–11:05，以及每日執行還在跑時；時間過了自動接著做。
- 每個 commit 只試一次，記在 `/var/lib/side-income-deploy/attempted`。失敗不會自己重試，查完原因後刪掉這個檔就會再試。網路、GHCR 或部署鎖的問題不算試過，下一輪再試。
- **手動回滾**：`sudo /opt/side-income/deploy/deploy.sh <前一版 sha>`。回滾會維持到 `main` 出現新 commit 為止。主機上保留現行與前一版的映像，回滾不需要下載。
- **暫停**：`sudo systemctl stop side-income-deploy.timer`；恢復用 `start`。
- **不自動部署的 migration**：含 `-- contract:` 的（刪欄、刪表）只發通知。確認正在跑的版本已不使用後，手動跑 `deploy.sh`。
- 部署中途被中斷（重開機、逾時）時自動部署會停住並通知。確認網站正常或手動部署後，刪掉 `/var/lib/side-income-deploy/deploying` 恢復。
- 每日執行還在跑時，`deploy.sh` 不會開始（exit 75），手動部署也一樣。
- 通知：部署失敗或中途被中斷、版本等了超過 2 小時還沒部署、拒絕部署、systemd 單元檔需要重新安裝，以及每日執行時發現超過 2 小時沒有正常檢查。`/etc/side-income/deploy.env` 的 `NOTIFY_COMMAND` 是收一個訊息參數的程式，沒送達要以非 0 結束，下一輪會再送；沒設就只寫進 journal。
- **首次啟用**：第一次發佈後，到 GitHub 的 `side-income-web` 套件設定把可見性改成 public（新套件預設私有），用未登入的 `docker manifest inspect ghcr.io/will413028/side-income-web:<sha>` 確認，再裝定時器。
- 手動回滾到還沒有 `auto-deploy.sh` 的版本（2026-12-27 之前）會讓自動部署停住，因為定時器跑的是 checkout 裡的檔案；恢復時要手動部署一次新版。
- 記錄：`journalctl -u side-income-deploy`。

### 部署

自動部署呼叫的就是這支腳本；手動時以 root 執行 `/opt/side-income/deploy/deploy.sh <sha 或 origin 的分支名>`（commit 要在 `main` 上而且已發佈映像，或映像還在主機上；分支名一律解析成剛 fetch 的 `origin/<分支>`）。同時只能有一個部署（`flock` 鎖 env 檔旁的 `.lock`）。腳本用的是**目前** checkout 裡的版本：改 `deploy.sh` 本身的 commit，從下一次部署才生效。它依序：

1. 把 checkout 切到該 commit（detached），從 GHCR 拉三個映像並標成 `side-income-web:<短 sha>`（以及 `-browser`、`-stealth`）；已在主機上的不拉。拉不到就停，什麼都沒動，以 exit 75 結束。
2. 用**新**映像跑 `migrate-pg`。失敗就停：env 檔的 `APP_IMAGE` 和正在跑的 `web` 都沒動，checkout 切回原本的 commit。drizzle 把所有待套的 migration 放在同一個交易裡，失敗時結構維持原樣。
3. 把 `APP_IMAGE` 改成新 tag、重建 `web`，等 compose 的健康檢查（`/healthz`，最多 180 秒）。
4. 重建失敗或不健康就把 `APP_IMAGE` 和 checkout 改回前一個、重建 `web`，以 exit 1 結束。`web` 與 `daily` 讀同一個 `APP_IMAGE`，所以回滾兩者一起回去。

輸出最後一行是 `deployed …`、`rolled back to …` 或 `ROLLBACK UNHEALTHY`（前一版也起不來，要人看 `compose ps` 與 log）。回滾不會撤銷已套用的 migration，所以下一條規則才是讓回滾安全的前提。

### 信件來源

`compose.yaml` 只把 env 檔的 `RESEND_API_KEY`、`RESEND_INBOX` 傳給 `daily` 服務（`web` 拿不到）。缺任一個時，信件來源在 `run_sources` 記為 `failed`、`error` 是 `MailConfigError`，其他來源照跑。key 是完整權限（Resend 沒有唯讀），防護在程式：只送 GET、只打 `https://api.resend.com/emails/receiving` 底下的網址（`web/src/modules/sources/mail/receiving.ts`）；Resend 的讀取不改變信件狀態。

每封信只處理一次，記在 `mail_messages`：`processed`（`reason` 為 `content_changed` 表示同一筆職缺的內容和先前不同，另存成版本）或 `rejected`（`reason` 是哪一項檢查沒過，代碼列在 `web/src/modules/sources/mail/reasons.ts`）。被拒的信不會自動重讀；「重排」「消掉」的入口在計畫步驟 7b。這次執行讀的信超過一半被拒時整個來源記為失敗（通常是信的版型改了）。Resend 回 429 或 5xx 時照每日執行的規則重試，已記錄的信不會重讀。

### Migration 規則

SQL 在 `web/drizzle-pg/`，由 `migrate-pg`（`web/scripts/migrate-pg.ts`）套用；套過的記在 `drizzle.__drizzle_migrations`，重跑是 no-op。

- **每個 migration 都要讓前一版映像能在新結構上繼續跑。** 先加後刪：新增欄位要可為 null 或有預設值；改名或改型別拆成「加新欄、程式改用新欄」與「下一次部署再刪舊欄」兩次；刪欄、刪表、加 NOT NULL 只在已經沒有任何上線版本讀寫它之後的那次部署做。`deploy/check-migrations.mjs`（在 `pnpm check`）擋下 `0000` 之後的 migration 裡的刪表、刪欄、改名、改型別、`SET NOT NULL`、沒有預設值的 NOT NULL 新欄，以及新增或收緊的約束（`ADD CONSTRAINT`、`CREATE UNIQUE INDEX`）；刻意的刪除在檔內寫一行 `-- contract: <理由與從哪次部署起沒有版本用它>`。

### 從外部主機送入 Unstop 的頁面（`/sources/unstop/pages`）

Unstop 擋住 VM 機房 IP，所以目錄標為 `external`（VM 每日執行不讀它），改由允許讀取的主機抓完後經 HTTPS 送進網站。在 `web/` 執行：

```bash
set -o pipefail
pnpm exec tsx scripts/fetch-source-stdout.ts unstop \
  | curl --silent --show-error --fail-with-body --max-time 120 -H 'content-type: application/json' --data-binary @- https://<tailnet 主機>:10443/sources/unstop/pages
```

- 抓取計數寫到 stderr；網站以同一個 connector 重播頁面，回傳寫入計數，不連外部網路；結果記在最近一次每日執行的 `run_sources`，超過 26 小時沒有收到時 `/api/sources` 的 `overdue` 是 `true`。
- 不經 SSH：無人值守的主機過不了 Tailscale SSH 的重新驗證。也不要為它放寬 SSH 規則：在同一台 VM 上，只給固定指令的帳號仍可用 SFTP 與連接埠轉送。
- 網址只收 Unstop、只收 JSON、上限 16 MB，帶 `Origin` 或 `Sec-Fetch-Site` 的請求（瀏覽器送的）一律 403。能連到網站的裝置都能送。
- 失敗回應：400 內容不符、422 頁面讀不出來（`error` 是種類）、500 內部錯誤；都不寫入任何資料。

### 沒有備份（計畫 D1）

計畫 D1 決定不做備份。資料庫 volume（`pgdata`）遺失時：

| 資料 | 會不會回來 |
|---|---|
| 來源上仍然公開的職缺 | 會：下一次每日執行重新收進來，但 id 是新的，`first_seen_at` 從那天算 |
| 已經從來源下架的職缺、職缺的歷史版本 | 不會 |
| 回饋（儲存／略過）、設定 | 不會，要重新操作 |
| 每日執行與來源明細的紀錄 | 不會 |
| 信件來源的信 | 只有 Resend Receiving 還保有的那些會再收到（2026-11-20 實測第 28 天仍讀得到，上限未量） |


## 不要做的事

- 不要把寄信功能或任何寄送憑證加回正式環境，除非 Will 要求。
- 不要為了讓某一天重跑而刪 `daily_runs` 的列，除非 Will 決定。
- 只讀不用登入的公開頁面；遇到存取驗證照來源設定允許的層級處理（一般請求、模仿瀏覽器的請求、瀏覽器；[`docs/plans/2026-11-15-self-hosted-rebuild.md`](plans/2026-11-15-self-hosted-rebuild.md) 步驟 8），不登入、不解 CAPTCHA、不換 IP。
